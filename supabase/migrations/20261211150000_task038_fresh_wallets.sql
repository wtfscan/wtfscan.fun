-- TASK-038: search-first Fresh Wallets (indexed age <= 7 days).
-- Additive. Existing CoinGecko, Early Buyers and Whale ledgers, limits and priorities are unchanged.

-- Private wallet-level evidence shared across tokens and timeframes. Membership is computed per cutoff.
create table public.fresh_wallet_evidence (
  wallet text not null check (wallet ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'),
  method text not null check (method = 'helius-indexed-age-v1'),
  evidence jsonb check (pg_column_size(evidence) <= 2048),
  checked_at timestamptz,
  expires_at timestamptz not null default '-infinity',
  lease uuid,
  lease_until timestamptz not null default '-infinity',
  lease_job uuid,
  rpc_attempts integer not null default 0 check (rpc_attempts between 0 and 2),
  primary key (wallet, method)
);
create index fresh_wallet_evidence_expiry on public.fresh_wallet_evidence (expires_at);
alter table public.fresh_wallet_evidence enable row level security;
revoke all on public.fresh_wallet_evidence from public, anon, authenticated, service_role;
grant select, delete on public.fresh_wallet_evidence to service_role;

-- Fail-closed activation gate and 429 suspension. Disabled until validation passes.
create table public.fresh_wallet_state (
  singleton boolean primary key default true check (singleton),
  enabled boolean not null default false,
  suspended_until timestamptz not null default '-infinity',
  last_rate_limit timestamptz
);
insert into public.fresh_wallet_state default values;
alter table public.fresh_wallet_state enable row level security;
revoke all on public.fresh_wallet_state from public, anon, authenticated, service_role;
grant select on public.fresh_wallet_state to service_role;

alter table public.helius_rpc_window add column fresh timestamptz[] not null default '{}';

-- Shared one-second Helius window. Whale (<= 5) and verification (<= 2) rules are unchanged, and
-- Fresh starts now count toward their seven-start total. Fresh is lowest priority: at most two
-- starts per second, and only while the window holds at most four starts of any lane, so two
-- slots always remain for the higher-priority lanes when Fresh is admitted.
create or replace function public.m5d1b_helius_permit(p_lane text)
returns boolean language plpgsql set search_path = '' as $$
declare
  moment timestamptz;
  whale_starts timestamptz[];
  verification_starts timestamptz[];
  fresh_starts timestamptz[];
  enabled boolean;
  total integer;
begin
  if p_lane is null or p_lane not in ('whales', 'verification', 'fresh') then return false; end if;
  perform pg_advisory_xact_lock(205007, 2);
  moment := clock_timestamp();
  select array(select started from unnest(whales) started where started > moment - interval '1 second'),
    array(select started from unnest(verification) started where started > moment - interval '1 second'),
    array(select started from unnest(fresh) started where started > moment - interval '1 second')
    into whale_starts, verification_starts, fresh_starts from public.helius_rpc_window where singleton;
  if not found then return false; end if;
  total := cardinality(whale_starts) + cardinality(verification_starts) + cardinality(fresh_starts);
  if p_lane = 'fresh' then
    if cardinality(fresh_starts) >= 2 or total >= 5 then return false; end if;
  else
    select state.enabled into enabled from public.early_buyers_worker_state state where singleton;
    if enabled and (total >= 7
      or (p_lane = 'whales' and cardinality(whale_starts) >= 5)
      or (p_lane = 'verification' and cardinality(verification_starts) >= 2)) then return false; end if;
  end if;
  update public.helius_rpc_window
    set whales = case when p_lane = 'whales' then array_append(whale_starts, moment) else whale_starts end,
      verification = case when p_lane = 'verification' then array_append(verification_starts, moment) else verification_starts end,
      fresh = case when p_lane = 'fresh' then array_append(fresh_starts, moment) else fresh_starts end
    where singleton;
  return found;
end;
$$;

create function public.m8_fresh_read(p_wallets text[])
returns setof jsonb language sql stable security definer set search_path = '' as $$
  select evidence from public.fresh_wallet_evidence
  where method = 'helius-indexed-age-v1' and wallet = any(p_wallets[1:500])
    and evidence is not null and expires_at > statement_timestamp();
$$;

-- One lookup per address at a time; at most six leases per public analysis job.
create function public.m8_fresh_lease(p_wallet text, p_job uuid)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  row public.fresh_wallet_evidence;
  job_bucket text := 'helius-fresh-job:' || p_job;
  new_lease uuid;
begin
  if p_wallet is null or p_wallet !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$' or p_job is null then return null; end if;
  perform 1 from public.fresh_wallet_state where singleton and enabled and suspended_until <= clock_timestamp();
  if not found then return null; end if;
  perform 1 from public.analysis_jobs where id = p_job and public_analysis
    and state = 'initial-ready' and lease_until > clock_timestamp();
  if not found then return null; end if;
  perform pg_advisory_xact_lock(205007, 3);
  if coalesce((select amount from public.api_budget_counters where bucket = job_bucket), 0) >= 6 then return null; end if;
  insert into public.fresh_wallet_evidence (wallet, method) values (p_wallet, 'helius-indexed-age-v1') on conflict do nothing;
  select * into row from public.fresh_wallet_evidence
    where wallet = p_wallet and method = 'helius-indexed-age-v1' for update;
  if (row.evidence is not null and row.expires_at > clock_timestamp()) or row.lease_until > clock_timestamp() then return null; end if;
  new_lease := gen_random_uuid();
  update public.fresh_wallet_evidence set lease = new_lease, lease_job = p_job,
    lease_until = clock_timestamp() + interval '20 seconds', rpc_attempts = 0
    where wallet = p_wallet and method = 'helius-indexed-age-v1';
  insert into public.api_budget_counters as counter values (job_bucket, 1, clock_timestamp() + interval '1 day')
    on conflict (bucket) do update set amount = counter.amount + 1;
  return new_lease;
end;
$$;

-- Every attempt, including retries and failed requests, is reserved before dispatch.
create function public.m8_fresh_reserve(p_wallet text, p_lease uuid, p_kind text)
returns text language plpgsql security definer set search_path = '' as $$
declare
  moment timestamptz;
  utc_day date;
  expires timestamptz;
begin
  if p_kind is null or p_kind not in ('getTransactionsForAddress', 'getSignaturesForAddress') then return 'budget_unavailable'; end if;
  perform pg_advisory_xact_lock(205007, 2);
  moment := clock_timestamp();
  perform 1 from public.fresh_wallet_state where singleton and enabled and suspended_until <= moment;
  if not found then return 'disabled'; end if;
  -- Early Buyers rate-limit suspension also pauses Fresh.
  perform 1 from public.early_buyers_worker_state where singleton and suspended_until > moment;
  if found then return 'disabled'; end if;
  perform 1 from public.fresh_wallet_evidence where wallet = p_wallet and method = 'helius-indexed-age-v1'
    and lease = p_lease and lease_until > moment and rpc_attempts < 2 for update;
  if not found then return 'lease_lost'; end if;
  utc_day := (moment at time zone 'UTC')::date;
  expires := (utc_day + 7)::timestamp at time zone 'UTC';
  if coalesce((select amount from public.api_budget_counters where bucket = 'helius-fresh:' || utc_day), 0) >= 1000
    or coalesce((select amount from public.api_budget_counters where bucket = 'helius-fresh-credits:' || utc_day), 0) > 10000 - 10
    then return 'daily_budget_exhausted'; end if;
  if not public.m5d1b_helius_permit('fresh') then return 'rate_limited'; end if;
  update public.fresh_wallet_evidence set rpc_attempts = rpc_attempts + 1
    where wallet = p_wallet and method = 'helius-indexed-age-v1';
  insert into public.api_budget_counters as counter values
    ('helius-fresh:' || utc_day, 1, expires), ('helius-fresh-credits:' || utc_day, 10, expires)
    on conflict (bucket) do update set amount = counter.amount + excluded.amount;
  return 'ok';
end;
$$;

-- Stores validated evidence and releases the lease. TTL: confirmed older activity one year;
-- corroborated recent indexed age one day; uncorroborated or unresolved results back off.
create function public.m8_fresh_finish(p_wallet text, p_lease uuid, p_evidence jsonb)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  moment timestamptz := clock_timestamp();
  at_epoch bigint := floor(extract(epoch from clock_timestamp()));
  ttl interval;
begin
  if p_evidence is not null then
    if jsonb_typeof(p_evidence) is distinct from 'object' or p_evidence->>'wallet' is distinct from p_wallet
      or p_evidence->>'method' is distinct from 'helius-indexed-age-v1'
      or coalesce(p_evidence->>'state', '') not in ('indexed', 'unresolved')
      or coalesce(p_evidence->>'checkedAt', '') !~ '^[0-9]{1,12}$'
      or (p_evidence->>'checkedAt')::bigint not between at_epoch - 60 and at_epoch + 2
      or jsonb_typeof(p_evidence->'corroborated') is distinct from 'boolean'
      or (p_evidence->>'state' = 'indexed' and (coalesce(p_evidence->>'time', '') !~ '^[0-9]{1,12}$'
        or coalesce(p_evidence->>'slot', '') !~ '^[0-9]{1,15}$'
        or coalesce(p_evidence->>'signature', '') !~ '^[1-9A-HJ-NP-Za-km-z]{64,88}$'
        or (p_evidence->>'time')::bigint > at_epoch))
      or (p_evidence->>'state' = 'unresolved' and (p_evidence->'corroborated')::boolean)
    then p_evidence := null; end if;
  end if;
  if p_evidence is not null then
    ttl := case
      when p_evidence->>'state' = 'indexed' and (p_evidence->>'time')::bigint < at_epoch - 604800 then interval '365 days'
      when p_evidence->>'state' = 'indexed' and (p_evidence->'corroborated')::boolean then interval '1 day'
      when p_evidence->>'reason' in ('provider_failure', 'corroboration_unavailable') then interval '1 hour'
      else interval '12 hours' end;
  end if;
  update public.fresh_wallet_evidence set lease = null, lease_until = '-infinity', lease_job = null,
    evidence = coalesce(p_evidence, evidence),
    checked_at = case when p_evidence is null then checked_at else moment end,
    expires_at = case when p_evidence is null then expires_at else moment + ttl end
    where wallet = p_wallet and method = 'helius-indexed-age-v1' and lease = p_lease;
  return found and p_evidence is not null;
end;
$$;

create function public.m8_fresh_suspend()
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  update public.fresh_wallet_state set last_rate_limit = clock_timestamp(),
    suspended_until = clock_timestamp() + interval '15 minutes' where singleton and enabled;
  return found;
end;
$$;

revoke execute on function public.m8_fresh_read(text[]), public.m8_fresh_lease(text, uuid),
  public.m8_fresh_reserve(text, uuid, text), public.m8_fresh_finish(text, uuid, jsonb), public.m8_fresh_suspend()
  from public, anon, authenticated;
grant execute on function public.m8_fresh_read(text[]), public.m8_fresh_lease(text, uuid),
  public.m8_fresh_reserve(text, uuid, text), public.m8_fresh_finish(text, uuid, jsonb), public.m8_fresh_suspend()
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
  delete from public.early_buyers_queue
    where started_at is null and status <> 'invalidated'
      and hint <= extract(epoch from statement_timestamp()) - public.m7_horizon(methodology, on_demand);
  delete from public.recent_analyses where analyzed_at <= statement_timestamp() - interval '7 days';
  delete from public.fresh_wallet_evidence
    where expires_at <= statement_timestamp() and lease_until <= statement_timestamp();
end;
$$;
