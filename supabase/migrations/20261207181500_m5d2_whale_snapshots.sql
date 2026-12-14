create table public.whale_snapshot_cache (
  mint text not null check (mint ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'),
  method text not null,
  snapshot jsonb check (pg_column_size(snapshot) <= 8192),
  captured_at bigint,
  expires_at timestamptz not null default '-infinity',
  lease uuid,
  lease_until timestamptz not null default '-infinity',
  rpc_attempts integer not null default 0 check (rpc_attempts between 0 and 3),
  primary key (mint, method)
);
create index whale_snapshot_expiry on public.whale_snapshot_cache (expires_at);
alter table public.whale_snapshot_cache enable row level security;
revoke all on public.whale_snapshot_cache from public, anon, authenticated;
grant select, delete on public.whale_snapshot_cache to service_role;

create function public.m5d2_claim(p_mint text, p_method text, p_cutoff bigint, p_capture boolean, p_job uuid default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  captured public.whale_snapshot_cache%rowtype;
  current_epoch bigint := floor(extract(epoch from clock_timestamp()));
  live boolean;
  latest_capture bigint;
  new_lease uuid;
begin
  if p_method is distinct from 'large-token-account-authorities-v1' or p_cutoff is null
    or p_cutoff <= current_epoch - 300 or p_cutoff > current_epoch
    or p_mint is null or p_mint !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$' then return null; end if;

  -- Only an active first-run analysis can use samples acquired after its immutable cutoff.
  live := p_job is not null and clock_timestamp() < to_timestamp(p_cutoff + 30)
    and exists (select 1 from public.analysis_jobs where id = p_job and mint = p_mint
      and cutoff = p_cutoff and run_count = 1 and state = 'initial-ready' and lease_until > clock_timestamp());
  latest_capture := case when live then least(p_cutoff + 30, current_epoch + 1) else p_cutoff end;

  if p_capture is true and live then
    insert into public.whale_snapshot_cache (mint, method) values (p_mint, p_method) on conflict do nothing;
    select * into captured from public.whale_snapshot_cache
      where mint = p_mint and method = p_method for update;
  else
    select * into captured from public.whale_snapshot_cache
      where mint = p_mint and method = p_method;
  end if;
  if captured.expires_at > clock_timestamp() then
    if captured.captured_at <= latest_capture and captured.snapshot is not null then
      return jsonb_build_object('snapshot', captured.snapshot);
    end if;
    return null;
  end if;
  if live and captured.lease_until > clock_timestamp() then return jsonb_build_object('pending', true); end if;
  if p_capture is not true or not live or clock_timestamp() >= to_timestamp(p_cutoff + 30) then return null; end if;
  new_lease := gen_random_uuid();
  update public.whale_snapshot_cache set lease = new_lease,
    lease_until = clock_timestamp() + interval '20 seconds', rpc_attempts = 0
    where mint = p_mint and method = p_method;
  return jsonb_build_object('lease', new_lease);
end;
$$;

create function public.m5d2_reserve_rpc(p_lease uuid, p_mint text, p_method text)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  current_time_utc timestamp;
  day_bucket text;
  second_bucket text;
begin
  perform pg_advisory_xact_lock(205007, 2);
  current_time_utc := clock_timestamp() at time zone 'UTC';
  day_bucket := 'helius-whales:' || current_time_utc::date;
  second_bucket := 'helius-whales-rps:' || floor(extract(epoch from current_time_utc))::text;
  if coalesce((select amount from public.api_budget_counters where bucket = day_bucket), 0) >= 1000
    or coalesce((select amount from public.api_budget_counters where bucket = second_bucket), 0) >= 5 then
    return false;
  end if;
  update public.whale_snapshot_cache set rpc_attempts = rpc_attempts + 1
    where mint = p_mint and method = p_method and lease = p_lease
    and lease_until > clock_timestamp() and rpc_attempts < 3;
  if not found then return false; end if;
  insert into public.api_budget_counters as counter (bucket, amount, expires_at) values
    (day_bucket, 1, (current_time_utc::date + 7)::timestamp at time zone 'UTC'),
    (second_bucket, 1, clock_timestamp() + interval '2 seconds')
    on conflict (bucket) do update set amount = counter.amount + 1;
  return true;
end;
$$;

create function public.m5d2_finish(p_lease uuid, p_mint text, p_method text, p_snapshot jsonb)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  observed bigint;
  current_epoch bigint := floor(extract(epoch from clock_timestamp()));
begin
  if p_snapshot is not null then
    if jsonb_typeof(p_snapshot) is distinct from 'object'
      or coalesce(p_snapshot->>'capturedAt', '') !~ '^[0-9]{1,12}$'
      or jsonb_typeof(p_snapshot->'members') is distinct from 'array' then return false; end if;
    observed := (p_snapshot->>'capturedAt')::bigint;
    if observed < current_epoch - 19 or observed > current_epoch + 2
      or jsonb_array_length(p_snapshot->'members') not between 5 and 20 then return false; end if;
  end if;
  update public.whale_snapshot_cache set lease = null, lease_until = '-infinity',
    snapshot = p_snapshot, captured_at = observed,
    expires_at = case when observed is null then clock_timestamp() + interval '30 seconds'
      else to_timestamp(observed + 300) end
    where mint = p_mint and method = p_method and lease = p_lease and lease_until > clock_timestamp();
  return found;
end;
$$;

revoke execute on function public.m5d2_claim(text, text, bigint, boolean, uuid),
  public.m5d2_reserve_rpc(uuid, text, text), public.m5d2_finish(uuid, text, text, jsonb)
  from public, anon, authenticated;
grant execute on function public.m5d2_claim(text, text, bigint, boolean, uuid),
  public.m5d2_reserve_rpc(uuid, text, text), public.m5d2_finish(uuid, text, text, jsonb)
  to service_role;

create or replace function public.m2_cleanup() returns void
language plpgsql set search_path = '' as $$
begin
  delete from public.analysis_jobs where created_at < statement_timestamp() - interval '2 hours';
  delete from public.token_metadata_cache where expires_at <= statement_timestamp();
  delete from public.wallet_evidence_cache where expires_at <= statement_timestamp();
  delete from public.api_budget_counters where expires_at <= statement_timestamp();
  delete from public.whale_snapshot_cache
    where expires_at <= statement_timestamp() and lease_until <= statement_timestamp();
end;
$$;
