create table public.token_metadata_cache (
  mint text primary key,
  data jsonb not null check (pg_column_size(data) <= 4096),
  fetched_at timestamptz not null,
  expires_at timestamptz not null
);
create index token_metadata_expiry on public.token_metadata_cache (expires_at);

create table public.analysis_jobs (
  id uuid primary key default gen_random_uuid(),
  mint text not null,
  "window" text not null check ("window" in ('5M', '15M', '1H', '6H', '24H')),
  cutoff bigint not null,
  fresh_until timestamptz not null,
  created_at timestamptz not null,
  updated_at timestamptz not null,
  initial_at timestamptz,
  state text not null check (state in ('running', 'initial-ready', 'complete', 'partial', 'failed')),
  lease_until timestamptz not null,
  run_count integer not null default 1 check (run_count between 1 and 2),
  attempts integer not null default 0 check (attempts between 0 and 100),
  initial jsonb check (initial is null or pg_column_size(initial) <= 65536),
  enrichment jsonb check (enrichment is null or pg_column_size(enrichment) <= 8192),
  issue text
);
create unique index analysis_active_key on public.analysis_jobs (mint, "window")
  where state in ('running', 'initial-ready');
create index analysis_latest on public.analysis_jobs (mint, "window", created_at desc);
create index analysis_retention on public.analysis_jobs (created_at);
create index analysis_lease on public.analysis_jobs (lease_until) where state in ('running', 'initial-ready');

create table public.wallet_evidence_cache (
  wallet text not null,
  checked_through bigint not null,
  qualified boolean not null,
  earliest bigint,
  expires_at timestamptz not null,
  profile jsonb not null check (pg_column_size(profile) <= 2048),
  primary key (wallet, checked_through, qualified)
);
create index wallet_evidence_expiry on public.wallet_evidence_cache (expires_at);

create table public.api_budget_counters (
  bucket text primary key,
  amount integer not null check (amount >= 0),
  expires_at timestamptz not null
);
create index api_budget_expiry on public.api_budget_counters (expires_at);

alter table public.token_metadata_cache enable row level security;
alter table public.analysis_jobs enable row level security;
alter table public.wallet_evidence_cache enable row level security;
alter table public.api_budget_counters enable row level security;

revoke all on public.token_metadata_cache, public.analysis_jobs, public.wallet_evidence_cache,
  public.api_budget_counters from public, anon, authenticated, service_role;
grant select, insert, update, delete on public.token_metadata_cache, public.analysis_jobs,
  public.wallet_evidence_cache, public.api_budget_counters to service_role;

-- Fixed windows shared across instances. Start, poll and new-work allocations are independent.
create function public.m2_throttle(p_kind text) returns boolean
language plpgsql set search_path = '' as $$
declare
  seconds integer := case p_kind when 'poll' then 10 else 60 end;
  ceiling integer := case p_kind when 'start' then 30 when 'poll' then 120 when 'new' then 6 end;
  bucket_start bigint := floor(extract(epoch from clock_timestamp()) / seconds) * seconds;
  accepted integer;
begin
  if ceiling is null then return false; end if;
  delete from public.api_budget_counters
    where expires_at <= statement_timestamp() and bucket like p_kind || ':%';
  insert into public.api_budget_counters as counter values (
    p_kind || ':' || bucket_start, 1, to_timestamp(bucket_start + seconds + 60))
  on conflict (bucket) do update set amount = counter.amount + 1 where counter.amount < ceiling
  returning amount into accepted;
  return accepted is not null;
end;
$$;

create function public.m2_cleanup() returns void
language plpgsql set search_path = '' as $$
begin
  delete from public.analysis_jobs where created_at < statement_timestamp() - interval '2 hours';
  delete from public.token_metadata_cache where expires_at <= statement_timestamp();
  delete from public.wallet_evidence_cache where expires_at <= statement_timestamp();
  delete from public.api_budget_counters where expires_at <= statement_timestamp();
end;
$$;

-- Serialize scheduling only. Provider work never holds this lock.
create function public.m2_claim(p_mint text, p_window text, p_id uuid) returns jsonb
language plpgsql set search_path = '' as $$
declare
  job public.analysis_jobs;
  current_time_at_lock timestamptz;
  ttl integer;
begin
  if p_id is not null then
    select * into job from public.analysis_jobs where id = p_id
      and created_at >= clock_timestamp() - interval '2 hours';
    if not found then return jsonb_build_object('error', 'not_found'); end if;
    if job.state not in ('running', 'initial-ready') or job.lease_until > clock_timestamp() then
      return jsonb_build_object('job', to_jsonb(job), 'claimed', false);
    end if;
  end if;

  perform pg_advisory_xact_lock(205005, 1);
  current_time_at_lock := clock_timestamp();
  -- Expired jobs never count against concurrency. Give up after the second lease.
  update public.analysis_jobs set
    state = case when initial is null then 'failed' else 'partial' end,
    issue = 'worker_interrupted', updated_at = current_time_at_lock
    where state in ('running', 'initial-ready') and lease_until <= current_time_at_lock
      and (run_count = 2 or created_at < current_time_at_lock - interval '10 minutes');

  if p_id is not null then
    select * into job from public.analysis_jobs where id = p_id
      and created_at >= current_time_at_lock - interval '2 hours' for update;
    if not found then return jsonb_build_object('error', 'not_found'); end if;
  else
    select * into job from public.analysis_jobs where mint = p_mint and "window" = p_window
      and (state in ('running', 'initial-ready') or fresh_until > current_time_at_lock
        or (state in ('failed', 'partial') and issue = 'worker_interrupted'
          and updated_at > current_time_at_lock - interval '15 seconds'))
      order by (state in ('running', 'initial-ready')) desc, created_at desc limit 1 for update;
  end if;

  if job.id is not null and (job.state not in ('running', 'initial-ready') or job.lease_until > current_time_at_lock) then
    return jsonb_build_object('job', to_jsonb(job), 'claimed', false);
  end if;
  if (select count(*) from public.analysis_jobs
      where state in ('running', 'initial-ready') and lease_until > current_time_at_lock) >= 3 then
    if job.id is not null then return jsonb_build_object('job', to_jsonb(job), 'claimed', false); end if;
    return jsonb_build_object('error', 'busy');
  end if;

  if job.id is not null then
    update public.analysis_jobs set run_count = run_count + 1, updated_at = current_time_at_lock,
      lease_until = current_time_at_lock + interval '140 seconds'
      where id = job.id returning * into job;
  else
    if not public.m2_throttle('new') then return jsonb_build_object('error', 'rate_limited'); end if;
    perform public.m2_cleanup();
    ttl := case p_window when '5M' then 60 when '15M' then 60 when '1H' then 180 else 300 end;
    insert into public.analysis_jobs (mint, "window", cutoff, fresh_until, created_at, updated_at, state, lease_until)
    values (p_mint, p_window, floor(extract(epoch from current_time_at_lock)),
      date_trunc('second', current_time_at_lock) + make_interval(secs => ttl),
      current_time_at_lock, current_time_at_lock, 'running', current_time_at_lock + interval '140 seconds')
    returning * into job;
  end if;
  return jsonb_build_object('job', to_jsonb(job), 'claimed', true);
end;
$$;

create function public.m2_publish(p_id uuid, p_run integer, p_state text, p_snapshot jsonb, p_issue text)
returns boolean language plpgsql set search_path = '' as $$
begin
  update public.analysis_jobs set state = p_state, updated_at = clock_timestamp(),
    initial = case when p_state = 'initial-ready' then p_snapshot else initial end,
    initial_at = case when p_state = 'initial-ready' then clock_timestamp() else initial_at end,
    enrichment = case when p_state in ('complete', 'partial') then p_snapshot else enrichment end,
    issue = p_issue
  where id = p_id and run_count = p_run and lease_until > clock_timestamp()
    and ((state = 'running' and p_state in ('initial-ready', 'failed'))
      or (state = 'initial-ready' and p_state in ('complete', 'partial')));
  return found;
end;
$$;

-- Every attempted outbound fetch is reserved, including retries and a replacement worker.
create function public.m2_reserve(p_id uuid, p_run integer, p_daily integer, p_validation integer)
returns text language plpgsql set search_path = '' as $$
declare
  job public.analysis_jobs;
  utc_day timestamp;
  day_bucket text;
begin
  if p_daily is null or p_daily < 0 or p_daily > 6000 or p_validation is null
    or p_validation < 0 or p_validation > 150 then return 'budget_unavailable'; end if;
  perform pg_advisory_xact_lock(205005, 2);
  utc_day := date_trunc('day', clock_timestamp() at time zone 'UTC');
  day_bucket := 'coingecko:' || utc_day::date;
  select * into job from public.analysis_jobs where id = p_id and run_count = p_run
    and lease_until > clock_timestamp() and state in ('running', 'initial-ready') for update;
  if not found then return 'lease_lost'; end if;
  if job.attempts >= 100 then return 'analysis_budget_exhausted'; end if;
  if coalesce((select amount from public.api_budget_counters where bucket = day_bucket), 0) >= p_daily then
    return 'daily_budget_exhausted';
  end if;
  if p_validation > 0 then
    if coalesce((select amount from public.api_budget_counters where bucket = 'm2-validation'), 0) >= p_validation then
      return 'validation_budget_exhausted';
    end if;
    insert into public.api_budget_counters as counter values ('m2-validation', 1, 'infinity')
      on conflict (bucket) do update set amount = counter.amount + 1;
  end if;
  insert into public.api_budget_counters as counter values (day_bucket, 1, (utc_day + interval '7 days') at time zone 'UTC')
    on conflict (bucket) do update set amount = counter.amount + 1;
  update public.analysis_jobs set attempts = attempts + 1 where id = p_id;
  return 'ok';
end;
$$;

create function public.m2_wallets(p_wallets text[], p_cutoff bigint) returns setof jsonb
language sql stable set search_path = '' as $$
  select distinct on (wallet) profile
  from public.wallet_evidence_cache
  where wallet = any(p_wallets) and expires_at > statement_timestamp()
    and ((qualified and checked_through <= p_cutoff and earliest >= p_cutoff - 2592000)
      or (not qualified and checked_through = p_cutoff))
  order by wallet, qualified desc, checked_through desc;
$$;

revoke execute on function public.m2_throttle(text), public.m2_cleanup(),
  public.m2_claim(text, text, uuid), public.m2_publish(uuid, integer, text, jsonb, text),
  public.m2_reserve(uuid, integer, integer, integer), public.m2_wallets(text[], bigint)
  from public, anon, authenticated;
grant execute on function public.m2_throttle(text), public.m2_cleanup(),
  public.m2_claim(text, text, uuid), public.m2_publish(uuid, integer, text, jsonb, text),
  public.m2_reserve(uuid, integer, integer, integer), public.m2_wallets(text[], bigint) to service_role;
