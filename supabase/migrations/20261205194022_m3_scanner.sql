create table public.scanner_state (
  singleton boolean primary key default true check (singleton),
  enabled boolean not null default false,
  validation_until timestamptz,
  lease uuid,
  lease_until timestamptz not null default '-infinity',
  is_validation boolean not null default false,
  rotation integer not null default 0 check (rotation between 0 and 7),
  last_tick bigint,
  market_attempts integer not null default 0,
  evidence_attempts integer not null default 0,
  last_finished_at timestamptz,
  last_status text
);
insert into public.scanner_state default values;

create table public.scanner_watch (
  mint text primary key,
  discovered_at bigint not null,
  pool jsonb not null check (pg_column_size(pool) <= 4096)
);

create table public.discovery_events (
  id bigint generated always as identity primary key,
  mint text not null,
  direction text not null check (direction in ('pumping', 'dumping', 'neutral')),
  window_end bigint not null,
  published_at timestamptz not null default statement_timestamp(),
  score integer not null check (score >= 0),
  event jsonb not null check (pg_column_size(event) <= 8192),
  unique (mint, direction, window_end)
);
create index discovery_feed_order on public.discovery_events (score desc, id desc);
create index discovery_event_retention on public.discovery_events (published_at);

alter table public.scanner_state enable row level security;
alter table public.scanner_watch enable row level security;
alter table public.discovery_events enable row level security;
revoke all on public.scanner_state, public.scanner_watch, public.discovery_events
  from public, anon, authenticated, service_role;
grant select, update on public.scanner_state to service_role;
grant select, insert, delete on public.scanner_watch to service_role;
grant select, insert, delete on public.discovery_events to service_role;

-- Keep pre-M3 usage in the shared UTC ledger and attribute it to its original worker.
do $$
begin
  perform pg_advisory_xact_lock(205005, 2);
  insert into public.api_budget_counters (bucket, amount, expires_at)
  select replace(bucket, 'coingecko:', 'coingecko-on-demand:'), amount, expires_at
  from public.api_budget_counters where bucket ~ '^coingecko:[0-9]{4}-[0-9]{2}-[0-9]{2}$';
end;
$$;

-- Every caller holds the same transaction lock through its scoped and global reservation.
create function public.m3_budget(p_scope text, p_limit integer, p_validation text default null)
returns text language plpgsql set search_path = '' as $$
declare
  day_utc date;
  global_bucket text;
  scope_bucket text;
  scope_limit integer := case p_scope when 'scanner' then 3000 when 'on-demand' then 6000
    when 'operational' then 1000 end;
  expires timestamptz;
begin
  if scope_limit is null or p_limit is null or p_limit < 0 or p_limit > scope_limit
    or (p_validation is not null and p_validation not in ('m2-validation', 'm3-validation'))
    or (p_validation = 'm2-validation' and p_scope <> 'on-demand')
    or (p_validation = 'm3-validation' and p_scope <> 'scanner')
  then return 'budget_unavailable'; end if;
  perform pg_advisory_xact_lock(205005, 2);
  day_utc := (clock_timestamp() at time zone 'UTC')::date;
  global_bucket := 'coingecko:' || day_utc;
  scope_bucket := 'coingecko-' || p_scope || ':' || day_utc;
  expires := (day_utc + 7)::timestamp at time zone 'UTC';
  if coalesce((select amount from public.api_budget_counters where bucket = scope_bucket), 0) >= p_limit
    then return 'daily_budget_exhausted'; end if;
  if coalesce((select amount from public.api_budget_counters where bucket = global_bucket), 0) >= 10000
    then return 'global_budget_exhausted'; end if;
  if p_validation is not null then
    -- M2's lower configurable cap is checked by its wrapper under this same lock.
    if coalesce((select amount from public.api_budget_counters where bucket = p_validation), 0) >= 150
      then return 'validation_budget_exhausted'; end if;
    insert into public.api_budget_counters as counter values (p_validation, 1, 'infinity')
      on conflict (bucket) do update set amount = counter.amount + 1;
  end if;
  insert into public.api_budget_counters as counter values
    (global_bucket, 1, expires), (scope_bucket, 1, expires)
    on conflict (bucket) do update set amount = counter.amount + 1;
  return 'ok';
end;
$$;

create or replace function public.m2_reserve(p_id uuid, p_run integer, p_daily integer, p_validation integer)
returns text language plpgsql set search_path = '' as $$
declare
  job public.analysis_jobs;
  reservation text;
begin
  if p_daily is null or p_daily < 0 or p_daily > 6000 or p_validation is null
    or p_validation < 0 or p_validation > 150 then return 'budget_unavailable'; end if;
  perform pg_advisory_xact_lock(205005, 2);
  select * into job from public.analysis_jobs where id = p_id and run_count = p_run
    and lease_until > clock_timestamp() and state in ('running', 'initial-ready') for update;
  if not found then return 'lease_lost'; end if;
  if job.attempts >= 100 then return 'analysis_budget_exhausted'; end if;
  if p_validation > 0 and coalesce((select amount from public.api_budget_counters
    where bucket = 'm2-validation'), 0) >= p_validation then return 'validation_budget_exhausted'; end if;
  reservation := public.m3_budget('on-demand', p_daily, case when p_validation > 0 then 'm2-validation' end);
  if reservation <> 'ok' then return reservation; end if;
  update public.analysis_jobs set attempts = attempts + 1 where id = p_id;
  return 'ok';
end;
$$;

create function public.m3_claim(p_validation boolean) returns jsonb
language plpgsql set search_path = '' as $$
declare
  state public.scanner_state;
  at_time timestamptz;
  tick bigint;
begin
  select * into strict state from public.scanner_state for update;
  at_time := clock_timestamp();
  tick := floor(extract(epoch from at_time) / 120);
  if p_validation is null or (case when p_validation then
    state.enabled or state.validation_until is null or state.validation_until <= at_time else not state.enabled end)
    then return jsonb_build_object('status', 'disabled'); end if;
  if state.lease_until > at_time then return jsonb_build_object('status', 'busy'); end if;
  if not p_validation and state.last_tick = tick then return jsonb_build_object('status', 'cadence'); end if;
  update public.scanner_state set lease = gen_random_uuid(), lease_until = at_time + interval '90 seconds',
    is_validation = p_validation, rotation = (state.rotation + 1) % 8,
    last_tick = case when p_validation then last_tick else tick end,
    market_attempts = 0, evidence_attempts = 0
    returning * into state;
  return jsonb_build_object('status', 'claimed', 'lease', state.lease,
    'cutoff', floor(extract(epoch from at_time)), 'rotation', state.rotation);
end;
$$;

create function public.m3_active(p_lease uuid) returns boolean
language sql volatile set search_path = '' as $$
  select exists(select 1 from public.scanner_state where lease = p_lease and lease_until > clock_timestamp()
    and (case when is_validation then not enabled and validation_until > clock_timestamp() else enabled end)
    for update);
$$;

create function public.m3_reserve(p_lease uuid, p_kind text) returns text
language plpgsql set search_path = '' as $$
declare
  state public.scanner_state;
  outcome text;
  evidence_bucket text;
  day_utc date;
  is_evidence boolean := p_kind <> 'market';
  ceiling integer := case p_kind when 'confirmation' then 600 when 'analysis' then 240 end;
begin
  perform pg_advisory_xact_lock(205005, 2);
  if p_kind is null or p_kind not in ('market', 'confirmation', 'analysis') then return 'budget_unavailable'; end if;
  if not public.m3_active(p_lease) then return 'lease_lost'; end if;
  select * into strict state from public.scanner_state;
  if (case when is_evidence then state.evidence_attempts else state.market_attempts end) >= 3
    then return 'tick_budget_exhausted'; end if;
  day_utc := (clock_timestamp() at time zone 'UTC')::date;
  evidence_bucket := 'coingecko-scanner-' || p_kind || ':' || day_utc;
  if is_evidence and coalesce((select amount from public.api_budget_counters where bucket = evidence_bucket), 0) >= ceiling
    then return 'evidence_budget_exhausted'; end if;
  outcome := public.m3_budget('scanner', 3000, case when state.is_validation then 'm3-validation' end);
  if outcome <> 'ok' then return outcome; end if;
  if is_evidence then
    insert into public.api_budget_counters as counter values
      (evidence_bucket, 1, (day_utc + 7)::timestamp at time zone 'UTC')
      on conflict (bucket) do update set amount = counter.amount + 1;
  end if;
  update public.scanner_state set market_attempts = market_attempts + (not is_evidence)::integer,
    evidence_attempts = evidence_attempts + is_evidence::integer;
  return 'ok';
end;
$$;

create function public.m3_save_watch(p_lease uuid, p_watch jsonb) returns boolean
language plpgsql set search_path = '' as $$
begin
  if not public.m3_active(p_lease) then return false; end if;
  if jsonb_array_length(p_watch) > 100 then raise exception 'watch_limit'; end if;
  delete from public.scanner_watch;
  insert into public.scanner_watch (mint, discovered_at, pool)
    select mint, discovered_at, pool from jsonb_to_recordset(p_watch) as rows(mint text, discovered_at bigint, pool jsonb);
  return true;
end;
$$;

create function public.m3_recent() returns table (mint text, direction text, window_end bigint)
language sql stable set search_path = '' as $$
  select mint, direction, window_end from public.discovery_events
  where published_at > statement_timestamp() - interval '70 minutes';
$$;

create function public.m3_publish(p_lease uuid, p_mint text, p_direction text, p_end bigint,
  p_cooldown integer, p_score integer, p_event jsonb) returns bigint
language plpgsql set search_path = '' as $$
declare
  event_id bigint;
begin
  if not public.m3_active(p_lease) then raise exception 'lease_lost'; end if;
  if p_cooldown is null or p_cooldown not between 60 and 3600 then raise exception 'invalid_cooldown'; end if;
  if exists(select 1 from public.discovery_events where mint = p_mint and direction = p_direction
    and window_end > p_end - p_cooldown) then return null; end if;
  insert into public.discovery_events (mint, direction, window_end, score, event)
    values (p_mint, p_direction, p_end, p_score, p_event)
    on conflict (mint, direction, window_end) do nothing returning id into event_id;
  return event_id;
end;
$$;

create function public.m3_finish(p_lease uuid, p_status text) returns boolean
language plpgsql set search_path = '' as $$
begin
  update public.scanner_state set lease = null, lease_until = '-infinity',
    last_finished_at = clock_timestamp(), last_status = left(p_status, 80)
    where lease = p_lease and lease_until > clock_timestamp();
  if not found then return false; end if;
  delete from public.scanner_watch where discovered_at < extract(epoch from statement_timestamp() - interval '4 hours');
  delete from public.discovery_events where published_at < statement_timestamp() - interval '7 days';
  perform public.m2_cleanup();
  return true;
end;
$$;

create function public.m3_feed(p_direction text, p_high bigint, p_score integer, p_id bigint, p_limit integer)
returns jsonb language sql stable set search_path = '' as $$
  with boundary as (
    select coalesce(p_high, (select max(id) from public.discovery_events), 0) as high
  ), page as (
    select id, score, event from public.discovery_events, boundary
    where id <= high and (p_direction is null or direction = p_direction)
      and published_at >= statement_timestamp() - interval '7 days'
      and (p_id is null or (score, id) < (p_score, p_id))
    order by score desc, id desc limit greatest(1, least(coalesce(p_limit, 21), 51))
  )
  select jsonb_build_object('high', boundary.high,
    'rows', coalesce((select jsonb_agg(to_jsonb(page) order by score desc, id desc) from page), '[]'::jsonb))
  from boundary;
$$;

revoke execute on function public.m3_budget(text, integer, text), public.m3_claim(boolean),
  public.m3_active(uuid), public.m3_reserve(uuid, text), public.m3_save_watch(uuid, jsonb),
  public.m3_recent(), public.m3_publish(uuid, text, text, bigint, integer, integer, jsonb),
  public.m3_finish(uuid, text), public.m3_feed(text, bigint, integer, bigint, integer)
  from public, anon, authenticated;
grant execute on function public.m3_budget(text, integer, text), public.m3_claim(boolean),
  public.m3_active(uuid), public.m3_reserve(uuid, text), public.m3_save_watch(uuid, jsonb),
  public.m3_recent(), public.m3_publish(uuid, text, text, bigint, integer, integer, jsonb),
  public.m3_finish(uuid, text), public.m3_feed(text, bigint, integer, bigint, integer) to service_role;
