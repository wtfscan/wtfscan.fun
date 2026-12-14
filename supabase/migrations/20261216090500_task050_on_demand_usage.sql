-- Public research records usage under the existing locks without a consumption quota.
-- Legacy numeric reservation arguments remain available for maintenance and function rollback.
alter table public.analysis_jobs drop constraint analysis_jobs_attempts_check,
  add constraint analysis_jobs_attempts_check check (attempts >= 0);
alter table public.holder_intelligence drop constraint holder_intelligence_coin_attempts_check,
  drop constraint holder_intelligence_helius_attempts_check,
  add constraint holder_intelligence_coin_attempts_check check (coin_attempts >= 0),
  add constraint holder_intelligence_helius_attempts_check check (helius_attempts >= 0);
alter table public.early_buyers_queue drop constraint early_buyers_queue_coin_attempts_check,
  drop constraint early_buyers_queue_rpc_attempts_check,
  add constraint early_buyers_queue_coin_attempts_check check (coin_attempts >= 0),
  add constraint early_buyers_queue_rpc_attempts_check check (rpc_attempts >= 0),
  add column research_retries integer not null default 0 check (research_retries >= 0),
  add column quota_recovered_at timestamptz;
alter table public.early_buyers_evidence drop constraint early_buyers_evidence_attempts_check,
  drop constraint early_buyers_evidence_wallets_check,
  add constraint early_buyers_evidence_attempts_check check (attempts >= 0),
  add constraint early_buyers_evidence_wallets_check check (
    array_position(wallets, null) is null and (methodology <> 1 or cardinality(wallets) <= 30));

create or replace function public.m3_budget(p_scope text, p_limit integer, p_validation text default null)
returns text language plpgsql set search_path = '' as $$
declare
  day_utc date;
  global_bucket text;
  scope_bucket text;
  scope_limit integer := case p_scope when 'scanner' then 300 when 'on-demand' then 6000
    when 'operational' then 1000 end;
  uncapped boolean := p_limit is null and p_scope = 'on-demand';
  expires timestamptz;
  slot bigint;
  minute_used integer;
begin
  if scope_limit is null or (not uncapped and (p_limit is null or p_limit < 0 or p_limit > scope_limit))
    or (p_validation is not null and p_validation not in ('m2-validation', 'm3-validation'))
    or (p_validation = 'm2-validation' and p_scope <> 'on-demand')
    or (p_validation = 'm3-validation' and p_scope <> 'scanner')
  then return 'budget_unavailable'; end if;
  perform pg_advisory_xact_lock(205005, 2);
  day_utc := (clock_timestamp() at time zone 'UTC')::date;
  global_bucket := 'coingecko:' || day_utc;
  scope_bucket := 'coingecko-' || p_scope || ':' || day_utc;
  expires := (day_utc + 7)::timestamp at time zone 'UTC';
  if not uncapped and coalesce((select amount from public.api_budget_counters where bucket = scope_bucket), 0) >= p_limit
    then return 'daily_budget_exhausted'; end if;
  if not uncapped and coalesce((select amount from public.api_budget_counters where bucket = global_bucket), 0) >= 10000
    then return 'global_budget_exhausted'; end if;
  slot := floor(extract(epoch from clock_timestamp()) / 10);
  select coalesce(sum(amount), 0) into minute_used from public.api_budget_counters
    where bucket = any(array(select 'coingecko-rpm:' || s from generate_series(slot - 6, slot) s));
  if minute_used >= 300 then return 'rate_limited'; end if;
  if p_validation is not null then
    if coalesce((select amount from public.api_budget_counters where bucket = p_validation), 0) >= 150
      then return 'validation_budget_exhausted'; end if;
    insert into public.api_budget_counters as counter values (p_validation, 1, 'infinity')
      on conflict (bucket) do update set amount = counter.amount + 1;
  end if;
  insert into public.api_budget_counters as counter values
    (global_bucket, 1, expires), (scope_bucket, 1, expires),
    ('coingecko-rpm:' || slot, 1, clock_timestamp() + interval '2 minutes')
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
  if p_daily < 0 or p_daily > 6000 or p_validation is null
    or p_validation < 0 or p_validation > 150 then return 'budget_unavailable'; end if;
  perform pg_advisory_xact_lock(205005, 2);
  select * into job from public.analysis_jobs where id = p_id and run_count = p_run
    and lease_until > clock_timestamp() and state in ('running', 'initial-ready') for update;
  if not found then return 'lease_lost'; end if;
  if p_daily is null and not job.public_analysis then return 'lease_lost'; end if;
  if p_daily is not null and job.attempts >= (case when job.public_analysis then 250 else 100 end) then return 'analysis_budget_exhausted'; end if;
  if p_validation > 0 and coalesce((select amount from public.api_budget_counters
    where bucket = 'm2-validation'), 0) >= p_validation then return 'validation_budget_exhausted'; end if;
  reservation := public.m3_budget('on-demand', p_daily, case when p_validation > 0 then 'm2-validation' end);
  if reservation <> 'ok' then return reservation; end if;
  update public.analysis_jobs set attempts = attempts + 1 where id = p_id;
  return 'ok';
end;
$$;

create or replace function public.m4_reserve_context(p_mint text, p_daily integer, p_validation integer)
returns boolean language plpgsql set search_path = '' as $$
declare
  context_bucket text := 'm4-context:' || p_mint;
  expires timestamptz;
begin
  if p_mint is null or p_mint !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
    or p_daily <= 0 or p_daily > 6000
    or p_validation is null or p_validation < 0 or p_validation > 150 then return false; end if;
  perform pg_advisory_xact_lock(205005, 2);
  expires := clock_timestamp() + interval '60 seconds';
  if exists (select 1 from public.api_budget_counters where bucket = context_bucket
      and expires_at > clock_timestamp()) then return false; end if;
  if p_validation > 0 and coalesce((select amount from public.api_budget_counters
    where bucket = 'm2-validation'), 0) >= p_validation then return false; end if;
  if public.m3_budget('on-demand', p_daily, case when p_validation > 0 then 'm2-validation' end) <> 'ok'
    then return false; end if;
  insert into public.api_budget_counters as counter values (context_bucket, 1, expires)
    on conflict (bucket) do update set expires_at = excluded.expires_at;
  return true;
end;
$$;

create or replace function public.m6_claim_public(p_mint text, p_window text) returns jsonb
language plpgsql set search_path = '' as $$
declare
  result jsonb;
begin
  perform pg_advisory_xact_lock(205005, 1);
  update public.analysis_jobs as job set fresh_until = least(job.fresh_until, clock_timestamp())
    where job.mint = p_mint and job."window" = p_window and job.fresh_until > clock_timestamp()
      and job.state in ('complete', 'partial') and job.initial is not null
      and (job.enrichment#>>'{earlyBuyers,status}' is distinct from 'verified'
        or job.enrichment#>>'{earlyBuyers,methodology}' is distinct from '2')
      and exists (select 1 from public.early_buyers_evidence e
        where e.mint = job.mint and e.methodology = 2 and e.status = 'verified'
          and e.automatic_provenance is not null and e.window_end <= job.cutoff
          and e.checked_at >= job.initial_at);
  update public.analysis_jobs as job set fresh_until = least(job.fresh_until, clock_timestamp())
    where job.mint = p_mint and job."window" = p_window and job.fresh_until > clock_timestamp()
      and job.state in ('complete', 'partial') and job.initial is not null
      and job.enrichment#>>'{earlyBuyers,status}' is distinct from 'verified'
      and exists (select 1 from public.early_buyers_evidence e
        where e.mint = job.mint and e.methodology = 1 and e.status = 'verified'
          and e.automatic_provenance is not null and e.window_end <= job.cutoff
          and e.checked_at >= job.initial_at);
  -- Recover on the next explicit search. Polling and immutable saved snapshots are unaffected.
  update public.analysis_jobs set fresh_until = clock_timestamp()
    where mint = p_mint and "window" = p_window and fresh_until > clock_timestamp()
      and state in ('complete', 'partial', 'failed')
      and (issue in ('daily_budget_exhausted', 'global_budget_exhausted', 'analysis_budget_exhausted',
          'analysis_budget_unavailable', 'shared_attempt_budget_exhausted', 'launch_attempt_budget_exhausted')
        or (initial#>>'{result,coverage,termination}' = 'page_cap'
          and initial#>>'{result,coverage,monetary,stop}' in ('pages', 'ceiling', 'unmeasured'))
        or (enrichment->>'researchPolicy' is distinct from 'task050' and (
          enrichment#>>'{earlyBuyers,status}' = 'budget_failure'
          or exists (select 1 from public.early_buyers_queue q where q.mint = analysis_jobs.mint
            and q.methodology = 2 and q.quota_recovered_at is null
            and (q.status = 'budget_failure' or (q.status = 'incomplete' and q.reason = 'page_cap')))
          or exists (select 1 from public.api_budget_counters c where
            (enrichment#>>'{whales,status}' = 'unavailable' and c.amount >= 1000
              and c.bucket = 'helius-whales:' || (updated_at at time zone 'UTC')::date)
            or (enrichment#>>'{freshWallets,status}' in ('incomplete', 'unavailable') and (
                (c.amount >= 1000 and c.bucket = 'helius-fresh:' || (updated_at at time zone 'UTC')::date)
                or (c.amount >= 10000 and c.bucket = 'helius-fresh-credits:' || (updated_at at time zone 'UTC')::date)))))));
  result := public.m2_claim(p_mint, p_window, null);
  if result->>'claimed' = 'true' and result#>>'{job,run_count}' = '1' then
    update public.analysis_jobs set public_analysis = true where id = (result#>>'{job,id}')::uuid;
    result := jsonb_set(result, '{job,public_analysis}', 'true');
  end if;
  return result;
end;
$$;

create or replace function public.m8_fresh_reserve(p_wallet text, p_lease uuid, p_kind text)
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
  if not public.m5d1b_helius_permit('fresh') then return 'rate_limited'; end if;
  update public.fresh_wallet_evidence set rpc_attempts = rpc_attempts + 1
    where wallet = p_wallet and method = 'helius-indexed-age-v1';
  insert into public.api_budget_counters as counter values
    ('helius-fresh:' || utc_day, 1, expires), ('helius-fresh-credits:' || utc_day, 10, expires)
    on conflict (bucket) do update set amount = counter.amount + excluded.amount;
  return 'ok';
end;
$$;

create or replace function public.m5d2_reserve_rpc(p_lease uuid, p_mint text, p_method text)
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
  if coalesce((select amount from public.api_budget_counters where bucket = second_bucket), 0) >= 5 then
    return false;
  end if;
  perform 1 from public.whale_snapshot_cache
    where mint = p_mint and method = p_method and lease = p_lease
    and lease_until > clock_timestamp() and rpc_attempts < 3 for update;
  if not found then return false; end if;
  if not public.m5d1b_helius_permit('whales') then return false; end if;
  update public.whale_snapshot_cache set rpc_attempts = rpc_attempts + 1
    where mint = p_mint and method = p_method;
  insert into public.api_budget_counters as counter (bucket, amount, expires_at) values
    (day_bucket, 1, (current_time_utc::date + 7)::timestamp at time zone 'UTC'),
    (second_bucket, 1, clock_timestamp() + interval '2 seconds')
    on conflict (bucket) do update set amount = counter.amount + 1;
  return true;
end;
$$;

create or replace function public.m5d2_claim(p_mint text, p_method text, p_cutoff bigint, p_capture boolean, p_job uuid default null)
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
      and cutoff = p_cutoff and run_count = 1 and (state = 'initial-ready' or (public_analysis and state = 'running')) and lease_until > clock_timestamp());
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

-- Holder and Whale reads share the same Helius one-second lane.
create function public.t50_holder_reserve(p_mint text, p_lease uuid, p_provider text) returns text
language plpgsql set search_path = '' as $$
declare
  held public.holder_intelligence;
  moment timestamptz;
  utc_day date;
  expires timestamptz;
  grant_status text;
  second_name text;
begin
  if p_provider = 'coin' then perform pg_advisory_xact_lock(205005, 2);
  elsif p_provider = 'helius' then perform pg_advisory_xact_lock(205007, 2);
  else return 'reservation_unavailable'; end if;
  select * into held from public.holder_intelligence where mint = p_mint for update;
  moment := clock_timestamp();
  if not found or p_lease is null or held.lease is distinct from p_lease or held.lease_until <= moment
    then return 'lease_lost'; end if;
  utc_day := (moment at time zone 'UTC')::date;
  expires := (utc_day + 7)::timestamp at time zone 'UTC';
  if p_provider = 'coin' then
    grant_status := public.m3_budget('on-demand', null);
    if grant_status <> 'ok' then return grant_status; end if;
    update public.holder_intelligence set coin_attempts = coin_attempts + 1 where mint = p_mint;
    insert into public.api_budget_counters as c values ('coingecko-holders:' || utc_day, 1, expires)
      on conflict (bucket) do update set amount = c.amount + 1;
  else
    second_name := 'helius-whales-rps:' || floor(extract(epoch from moment));
    if coalesce((select amount from public.api_budget_counters where bucket = second_name), 0) >= 4
      or not public.m5d1b_helius_permit('whales') then return 'rate_limited'; end if;
    update public.holder_intelligence set helius_attempts = helius_attempts + 1 where mint = p_mint;
    insert into public.api_budget_counters as c values
      ('helius-holders:' || utc_day, 1, expires), ('helius-whales:' || utc_day, 1, expires),
      (second_name, 1, moment + interval '2 seconds')
      on conflict (bucket) do update set amount = c.amount + 1;
  end if;
  return 'ok';
end;
$$;
revoke execute on function public.t50_holder_reserve(text, uuid, text) from public, anon, authenticated;
grant execute on function public.t50_holder_reserve(text, uuid, text) to service_role;

-- Preserve the retained aggregate while reopening legacy budget failures or capped partial samples on access.
create function public.t50_holder_quota_blocked(p_result jsonb, p_diagnostics jsonb) returns boolean
language sql immutable set search_path = '' as $$
  select coalesce(p_diagnostics->>'policy' is distinct from 'task050' and (
    p_result->>'reason' = 'budget_exhausted'
    or p_diagnostics#>>'{coin,stop}' in ('attempt_budget_exhausted', 'shared_attempt_budget_exhausted')
    or (p_diagnostics#>>'{coin,attempted}') in ('100', '150')
    or case when jsonb_typeof(p_diagnostics#>'{probes,eligible}') = 'number'
      and jsonb_typeof(p_diagnostics#>'{probes,investigated}') = 'number'
      then (p_diagnostics#>>'{probes,eligible}')::numeric > (p_diagnostics#>>'{probes,investigated}')::numeric
      else false end
      and p_diagnostics#>>'{probes,failure}' is null
  ), false)
$$;
revoke execute on function public.t50_holder_quota_blocked(jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.t50_holder_quota_blocked(jsonb, jsonb) to service_role;

create or replace function public.t48_read(p_mint text) returns jsonb
language sql stable set search_path = '' as $$
  select case
    when lease_until > statement_timestamp() and public.t48e_usable(checkpoint)
      then checkpoint || jsonb_build_object('working', true)
    when retained_until > statement_timestamp() and public.t48e_usable(result)
      then result
        || case when lease_until > statement_timestamp() or expires_at <= statement_timestamp()
             or public.t50_holder_quota_blocked(result, diagnostics)
             or retained_until - interval '167 hours 30 minutes' <= statement_timestamp()
             then '{"stale":true}'::jsonb else '{}'::jsonb end
        || case when lease_until > statement_timestamp()
             then '{"working":true}'::jsonb else '{}'::jsonb end
    when lease_until > statement_timestamp() then jsonb_build_object('status', 'loading')
    when retry_after > statement_timestamp() and not public.t50_holder_quota_blocked(result, diagnostics)
      then (case when result->>'status' = 'unavailable' then result else '{"status":"unavailable"}'::jsonb end)
        || jsonb_build_object('retryAfter', retry_after)
    else jsonb_build_object('status', 'unavailable') end
  from public.holder_intelligence where mint = p_mint
$$;

create or replace function public.t48_claim(p_mint text, p_validation boolean) returns jsonb
language plpgsql set search_path = '' as $$
declare
  held public.holder_intelligence;
  new_lease uuid := gen_random_uuid();
  at_time timestamptz := clock_timestamp();
  slot text := 'holder-start:' || floor(extract(epoch from at_time) / 60);
  used integer;
begin
  if p_mint is null or p_mint !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$' then return null; end if;
  perform pg_advisory_xact_lock(205048, 1);
  select * into held from public.holder_intelligence where mint = p_mint for update;
  if held.lease_until > at_time then
    return public.t48_read(p_mint);
  end if;
  if not public.t50_holder_quota_blocked(held.result, held.diagnostics)
    and (held.retry_after > at_time or (public.t48e_usable(held.result) and held.expires_at > at_time)) then
    return public.t48_read(p_mint);
  end if;
  if p_validation and held.mint is not null then return jsonb_build_object('status', 'unavailable'); end if;
  if not p_validation then
    insert into public.api_budget_counters as counter (bucket, amount, expires_at)
      values (slot, 1, at_time + interval '2 minutes')
      on conflict (bucket) do update set amount = counter.amount + 1 where counter.amount < 12
      returning amount into used;
    if used is null then return jsonb_build_object('status', 'unavailable', 'reason', 'budget_exhausted'); end if;
    delete from public.holder_intelligence
      where mint <> p_mint and expires_at <= at_time and retained_until <= at_time and lease_until <= at_time and retry_after <= at_time;
  end if;
  delete from public.holder_portfolios where expires_at <= at_time;
  insert into public.holder_intelligence (mint, lease, lease_until)
    values (p_mint, new_lease, at_time + interval '59 seconds')
    on conflict (mint) do update set lease = new_lease, lease_until = excluded.lease_until,
      expires_at = case when public.t50_holder_quota_blocked(holder_intelligence.result, holder_intelligence.diagnostics)
        then least(holder_intelligence.expires_at, at_time) else holder_intelligence.expires_at end,
      coin_attempts = 0, helius_attempts = 0, retry_after = '-infinity', checkpoint = null, diagnostics = null,
      result = case when holder_intelligence.retained_until > at_time and public.t48e_usable(holder_intelligence.result)
        then holder_intelligence.result end,
      retained_until = case when public.t48e_usable(holder_intelligence.result) then holder_intelligence.retained_until
        else '-infinity'::timestamptz end;
  return jsonb_build_object('lease', new_lease);
end;
$$;

create or replace function public.m5d1b_room(p_kind text, p_day date, p_limit integer, p_cost integer, p_on_demand boolean)
returns boolean language sql stable set search_path = '' as $$
  select p_on_demand or coalesce((select amount from public.api_budget_counters
    where bucket = 'early-buyers-' || p_kind || '-auto:' || p_day), 0) <= p_limit / 10 - p_cost;
$$;

create or replace function public.m5d1b_enqueue(p_method integer, p_on_demand boolean, p_items jsonb)
returns integer language plpgsql set search_path = '' as $$
declare
  changes integer;
  promoted integer := 0;
begin
  if p_method is null or p_method not in (1, 2) or p_on_demand is null
    or jsonb_typeof(p_items) is distinct from 'array' or jsonb_array_length(p_items) > 12 then return 0; end if;
  perform pg_advisory_xact_lock(205006, 35);
  perform 1 from public.early_buyers_worker_state
    where singleton and enabled and suspended_until <= clock_timestamp() for share;
  if not found then return 0; end if;
  -- Bounded queue: a mint-only candidate that never started within a day leaves the queue.
  delete from public.early_buyers_queue where hint is null and started_at is null
    and queued_at < clock_timestamp() - interval '1 day';
  if p_on_demand then
    update public.early_buyers_queue q set on_demand = true,
      next_at = case when q.next_at is null then clock_timestamp() else q.next_at end
      where q.methodology = p_method and not q.on_demand
      and (q.next_at is not null or (p_method = 2 and q.status not in ('verified', 'invalidated')))
      and q.hint > extract(epoch from clock_timestamp()) - public.m7_horizon(p_method, true)
      and q.mint in (select value->>'mint' from jsonb_array_elements(p_items))
      and not exists (select 1 from public.early_buyers_evidence e where e.mint = q.mint and e.methodology = q.methodology);
    get diagnostics promoted = row_count;
    if p_method = 2 then
      -- Reopen budget-denied searches once, retaining previously verified proof and counters.
      update public.early_buyers_queue q set status = 'pending', reason = 'quota_recovery',
          next_at = clock_timestamp(), quota_recovered_at = clock_timestamp(), lease = null, lease_until = null
        where q.methodology = 2 and q.on_demand and q.quota_recovered_at is null
          and (q.lease_until is null or q.lease_until <= clock_timestamp())
          and public.m7_eligible(q.hint, q.methodology, true, clock_timestamp())
          and (q.status = 'budget_failure' or (q.status = 'incomplete' and q.reason = 'page_cap'))
          and q.mint in (select value->>'mint' from jsonb_array_elements(p_items))
          and not exists (select 1 from public.early_buyers_evidence e where e.mint = q.mint and e.methodology = q.methodology);
      get diagnostics changes = row_count;
      promoted := promoted + changes;
      -- TASK-045 also reconsiders the two newly supported launch routes once.
      update public.early_buyers_queue q set status = 'pending', reason = 'reconsidered_task045',
          next_at = clock_timestamp(), reconsidered_at = clock_timestamp(), lease = null, lease_until = null
        where q.methodology = 2 and q.on_demand and q.status = 'unsupported_launch' and q.next_at is null
          and q.proof is null and q.reconsidered_at is null
          and q.reason ~ '^unsupported_launch:(raydium-launchlab:[0-9]{1,12}|pump_via_cpi:[1-9A-HJ-NP-Za-km-z]{32,44})$'
          and q.mint in (select value->>'mint' from jsonb_array_elements(p_items))
          and not exists (select 1 from public.early_buyers_evidence e where e.mint = q.mint and e.methodology = q.methodology);
      get diagnostics changes = row_count;
      promoted := promoted + changes;
    end if;
  end if;
  insert into public.early_buyers_queue as q (mint, methodology, hint, curve_hint, priority, on_demand, next_at)
    select item.mint, p_method, item.hint, item.curve_hint, item.priority, p_on_demand,
      case when item.hint is null then clock_timestamp()
        else greatest(clock_timestamp(), to_timestamp(item.hint + case when p_method = 1 then 420 else 720 end)) end
    from (
      select distinct on (candidate.mint) candidate.mint,
        case when hinted then candidate.hint end as hint, case when hinted then candidate.curve_hint end as curve_hint,
        least(1000, greatest(0, coalesce(candidate.priority, case when hinted then 0 else 500 end))) as priority
      from jsonb_to_recordset(p_items) as candidate(mint text, hint bigint, curve_hint text, priority integer)
      cross join lateral (select candidate.hint is not null or candidate.curve_hint is not null as hinted) shape
      where candidate.mint ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
        and (case when hinted then
          candidate.hint between extract(epoch from clock_timestamp()) - public.m7_horizon(p_method, p_on_demand)
            and extract(epoch from clock_timestamp())
          and candidate.curve_hint ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
          -- A mint-only candidate is accepted only from a user search under V2.
          else p_on_demand and p_method = 2 end)
        and not exists (select 1 from public.early_buyers_evidence e where e.mint = candidate.mint and e.methodology = p_method)
      order by candidate.mint, hinted desc, candidate.priority desc nulls last
    ) item
    order by item.priority desc, item.mint
    limit greatest(0, (case when p_on_demand then 240 else 180 end) -
      (select count(*) from public.early_buyers_queue
        where next_at is not null and public.m7_eligible(hint, methodology, on_demand, clock_timestamp())))
    on conflict (mint, methodology) do update set
      on_demand = q.on_demand or excluded.on_demand,
      priority = greatest(q.priority, excluded.priority),
      hint = coalesce(q.hint, excluded.hint),
      curve_hint = coalesce(q.curve_hint, excluded.curve_hint)
    -- Finished rows are a negative cache: a duplicate search never reopens them.
    where q.next_at is not null and (excluded.on_demand and not q.on_demand
      or excluded.priority > q.priority or (q.hint is null and excluded.hint is not null));
  get diagnostics changes = row_count;
  return changes + promoted;
end;
$$;

create or replace function public.m5d1b_claim(p_method integer)
returns jsonb language plpgsql set search_path = '' as $$
declare
  controls public.early_buyers_worker_state;
  item public.early_buyers_queue;
  moment timestamptz;
  utc_day date;
begin
  perform pg_advisory_xact_lock(205005, 2);
  if p_method is null or p_method not in (1, 2) then return null; end if;
  select * into controls from public.early_buyers_worker_state
    where singleton and enabled and suspended_until <= clock_timestamp() for share;
  if not found then return null; end if;
  moment := clock_timestamp();
  utc_day := (moment at time zone 'UTC')::date;
  if exists (select 1 from public.early_buyers_queue where lease is not null and lease_until > moment)
    then return null; end if;
  select q.* into item from public.early_buyers_queue q where q.methodology = p_method and q.next_at <= moment
    and (q.lease_until is null or q.lease_until <= moment)
    and public.m7_eligible(q.hint, q.methodology, q.on_demand, moment)
    and (q.started_at is not null or public.m5d1b_room('starts', utc_day, controls.daily_starts, 1, q.on_demand))
    and (q.on_demand or q.coin_attempts < public.m7_mint_limit('coin', q.methodology, false))
    and (q.on_demand or q.proof is not null or q.rpc_attempts < public.m7_mint_limit('rpc', q.methodology, false))
    and public.m5d1b_room('coin', utc_day, controls.daily_coin, 1, q.on_demand)
    and (q.on_demand or coalesce((select amount from public.api_budget_counters where bucket = 'coingecko:' || utc_day), 0) < 10000)
    and (q.on_demand or coalesce((select amount from public.api_budget_counters where bucket = 'coingecko-operational:' || utc_day), 0) < 1000)
    and (q.proof is not null or (
      public.m5d1b_room('rpc', utc_day, controls.daily_rpc, 1, q.on_demand)
      and public.m5d1b_room('credits', utc_day, controls.daily_credits, 10, q.on_demand)))
    and not exists (select 1 from public.early_buyers_evidence e where e.mint = q.mint and e.methodology = q.methodology)
    order by q.on_demand desc, q.priority desc, q.next_at, q.mint limit 1 for update of q skip locked;
  if not found then return null; end if;
  if item.started_at is null then
    insert into public.api_budget_counters as c values ('early-buyers-starts:' || utc_day, 1, (utc_day + 7)::timestamp at time zone 'UTC')
      on conflict (bucket) do update set amount = c.amount + 1;
    if not item.on_demand then
      insert into public.api_budget_counters as c values ('early-buyers-starts-auto:' || utc_day, 1, (utc_day + 7)::timestamp at time zone 'UTC')
        on conflict (bucket) do update set amount = c.amount + 1;
    end if;
  end if;
  update public.early_buyers_queue set lease = gen_random_uuid(), lease_until = moment + interval '65 seconds',
    started_at = coalesce(started_at, moment), status = 'pending'
    where mint = item.mint and methodology = p_method returning * into item;
  return to_jsonb(item) || jsonb_build_object(
    'usage_only', item.on_demand,
    'mint_coin', public.m7_mint_limit('coin', item.methodology, item.on_demand),
    'mint_rpc', public.m7_mint_limit('rpc', item.methodology, item.on_demand));
end;
$$;

create or replace function public.m5d1b_ready()
returns boolean language sql stable set search_path = '' as $$
  select exists (select 1 from public.early_buyers_worker_state state, public.early_buyers_queue q
    where state.singleton and state.enabled and state.suspended_until <= statement_timestamp()
      and q.methodology = 2 and q.next_at <= statement_timestamp()
      and public.m7_eligible(q.hint, q.methodology, q.on_demand, statement_timestamp())
      and (q.on_demand or q.coin_attempts < public.m7_mint_limit('coin', q.methodology, false))
      and (q.on_demand or q.proof is not null or q.rpc_attempts < public.m7_mint_limit('rpc', q.methodology, false))
      and (q.started_at is not null or public.m5d1b_room('starts', (statement_timestamp() at time zone 'UTC')::date,
        state.daily_starts, 1, q.on_demand))
      and public.m5d1b_room('coin', (statement_timestamp() at time zone 'UTC')::date, state.daily_coin, 1, q.on_demand)
      and (q.proof is not null or (public.m5d1b_room('rpc', (statement_timestamp() at time zone 'UTC')::date,
        state.daily_rpc, 1, q.on_demand) and public.m5d1b_room('credits', (statement_timestamp() at time zone 'UTC')::date,
        state.daily_credits, 10, q.on_demand)))
      and (q.on_demand or coalesce((select amount from public.api_budget_counters where bucket =
        'coingecko-operational:' || (statement_timestamp() at time zone 'UTC')::date), 0) < 1000)
      and (q.on_demand or coalesce((select amount from public.api_budget_counters where bucket =
        'coingecko:' || (statement_timestamp() at time zone 'UTC')::date), 0) < 10000)
      and not exists (select 1 from public.early_buyers_evidence e where e.mint = q.mint and e.methodology = q.methodology)
      and not exists (select 1 from public.early_buyers_queue active
        where active.lease is not null and active.lease_until > statement_timestamp()));
$$;

create or replace function public.m5d1b_reserve(p_mint text, p_method integer, p_lease uuid, p_kind text)
returns text language plpgsql set search_path = '' as $$
declare
  controls public.early_buyers_worker_state;
  item public.early_buyers_queue;
  moment timestamptz;
  utc_day date;
  expires timestamptz;
  kind text;
  operational text;
  credits integer := case p_kind
    when 'getTransaction' then 10 when 'getBlock' then 10 when 'getSignaturesForAddress' then 10
    when 'getTransactionsForAddress' then 10 end;  -- The full-history fallback requests at most eight rows.
begin
  if p_kind = 'coin' then kind := 'coin';
  elsif credits is not null then kind := 'rpc';
  else return 'budget_unavailable'; end if;
  perform pg_advisory_xact_lock(205005, 2);
  select * into controls from public.early_buyers_worker_state
    where singleton and enabled and suspended_until <= clock_timestamp() for update;
  if not found then return 'disabled'; end if;
  select * into item from public.early_buyers_queue where mint = p_mint and methodology = p_method and lease = p_lease for update;
  moment := clock_timestamp();
  if not found or item.lease_until <= moment then return 'lease_lost'; end if;
  utc_day := (moment at time zone 'UTC')::date;
  expires := (utc_day + 7)::timestamp at time zone 'UTC';

  if kind = 'coin' then
    if not item.on_demand and item.coin_attempts >= public.m7_mint_limit('coin', item.methodology, item.on_demand) then return 'mint_budget_exhausted'; end if;
    if not public.m5d1b_room(kind, utc_day, controls.daily_coin, 1, item.on_demand) then return 'daily_budget_exhausted'; end if;
    operational := case when item.on_demand then public.m3_budget('on-demand', null)
      else public.m3_budget('operational', 1000) end;
    if operational <> 'ok' then return operational; end if;
    update public.early_buyers_queue set coin_attempts = coin_attempts + 1 where mint = p_mint and methodology = p_method;
  else
    if not item.on_demand and item.rpc_attempts >= public.m7_mint_limit('rpc', item.methodology, item.on_demand) then return 'mint_budget_exhausted'; end if;
    if not public.m5d1b_room(kind, utc_day, controls.daily_rpc, 1, item.on_demand)
      or not public.m5d1b_room('credits', utc_day, controls.daily_credits, credits, item.on_demand)
      then return 'daily_budget_exhausted'; end if;
    if controls.rpc_after > moment or not public.m5d1b_helius_permit('verification') then
      return 'rate_limited'; end if;
    update public.early_buyers_worker_state set rpc_owner = p_lease, rpc_after = moment + interval '15 seconds' where singleton;
    insert into public.api_budget_counters as c values ('early-buyers-credits:' || utc_day, credits, expires)
      on conflict (bucket) do update set amount = c.amount + excluded.amount;
    if not item.on_demand then
      insert into public.api_budget_counters as c values ('early-buyers-credits-auto:' || utc_day, credits, expires)
        on conflict (bucket) do update set amount = c.amount + excluded.amount;
    end if;
    update public.early_buyers_queue set rpc_attempts = rpc_attempts + 1 where mint = p_mint and methodology = p_method;
  end if;
  insert into public.api_budget_counters as c values ('early-buyers-' || kind || ':' || utc_day, 1, expires)
    on conflict (bucket) do update set amount = c.amount + 1;
  if not item.on_demand then
    insert into public.api_budget_counters as c values ('early-buyers-' || kind || '-auto:' || utc_day, 1, expires)
      on conflict (bucket) do update set amount = c.amount + 1;
  end if;
  return 'ok';
end;
$$;

create or replace function public.m5d1b_finish(p_mint text, p_method integer, p_lease uuid, p_status text,
  p_reason text, p_retry boolean, p_proof jsonb, p_wallets text[], p_rows integer, p_pages integer, p_indexed_through bigint)
returns boolean language plpgsql set search_path = '' as $$
declare
  item public.early_buyers_queue;
  inserted boolean := false;
  retry_at timestamptz;
  coin_limit integer;
  rpc_limit integer;
  span integer := case when p_method = 1 then 300 else 600 end;
  member_cap integer := case when p_method = 1 then 30 else 5000 end;
  start bigint := (p_proof->>'trading_start')::bigint;
begin
  if p_status is null or p_status not in ('pending', 'verified', 'incomplete', 'provider_failure', 'budget_failure',
      'unsupported_launch', 'outside_horizon')
    or length(p_reason) > 80 or p_method is null or p_method not in (1, 2) then return false; end if;
  perform pg_advisory_xact_lock(205005, 2);
  perform 1 from public.early_buyers_worker_state where singleton and enabled for share;
  if not found then return false; end if;
  select * into item from public.early_buyers_queue where mint = p_mint and methodology = p_method
    and lease = p_lease and lease_until > clock_timestamp() for update;
  if not found then return false; end if;
  -- Terminal discovery outcomes: only before a launch proof exists. They never retry (negative cache).
  if p_status in ('unsupported_launch', 'outside_horizon') and item.proof is not null then return false; end if;
  coin_limit := public.m7_mint_limit('coin', item.methodology, item.on_demand);
  rpc_limit := public.m7_mint_limit('rpc', item.methodology, item.on_demand);
  if p_status = 'verified' then
    if item.proof is null or (p_proof - 'order_slot' - 'order_signatures' - 'provenance') is distinct from (item.proof - 'provenance')
      or ((p_proof->'provenance') - 'orderBlockhash' - 'indexedDigest') is distinct from (item.proof->'provenance')
      or coalesce(p_proof#>>'{provenance,indexedDigest}', '') !~ '^[0-9a-f]{64}$'
      or p_pages is null or p_pages not between 1 and (case when item.on_demand then item.coin_attempts else coin_limit end)
      or p_rows is null or p_rows < 1 or p_rows::bigint > 300::bigint * p_pages
      or p_indexed_through is null
      or (p_method = 1 and p_indexed_through not in (start + 45, start + 300))
      or (p_method = 2 and p_indexed_through <> start + 600)
      or p_wallets is null or cardinality(p_wallets) < 1 or cardinality(p_wallets) > p_rows
      or ((not item.on_demand or p_method = 1) and cardinality(p_wallets) > member_cap)
      or not coalesce((p_proof->>'launch_wallet') = any(p_wallets), false)
      or (p_method = 1 and p_indexed_through < start + 300 and cardinality(p_wallets) <> 30)
      or cardinality(p_wallets) <> (select count(distinct wallet) from unnest(p_wallets) wallet)
      or exists (select 1 from unnest(p_wallets) wallet where wallet !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$')
      or start + span + 120 > extract(epoch from clock_timestamp()) then return false; end if;
    insert into public.early_buyers_evidence (mint, methodology, curve, trading_start, launch_slot, launch_signature, launch_wallet,
      order_slot, order_signatures, start_source, start_verified_at, status, wallets, checked_at, coverage, attempts, automatic_provenance)
    values (p_mint, p_method, p_proof->>'curve', start, (p_proof->>'launch_slot')::bigint,
      p_proof->>'launch_signature', p_proof->>'launch_wallet', (p_proof->>'order_slot')::bigint,
      array(select jsonb_array_elements_text(coalesce(p_proof->'order_signatures', '[]'))),
      case when p_proof#>>'{provenance,createSignature}' is null then 'solana_finalized_create_and_buy'
        else 'solana_finalized_create_then_first_buy' end, item.proof_verified_at,
      'verified', p_wallets, clock_timestamp(), 'complete_indexed', item.coin_attempts,
      p_proof->'provenance' || jsonb_build_object('poolTimeHint', item.hint, 'onDemand', item.on_demand,
        'indexedRows', p_rows, 'indexedPages', p_pages, 'indexedThrough', p_indexed_through, 'rpcAttempts', item.rpc_attempts))
    on conflict (mint, methodology) do nothing;
    inserted := found;
  elsif p_status not in ('unsupported_launch', 'outside_horizon')
    and p_retry and (case when item.on_demand then item.research_retries < 1 or p_status = 'pending'
      else item.coin_attempts < coin_limit and (item.proof is not null or item.rpc_attempts < rpc_limit) end) then
    retry_at := case when p_status = 'pending' and item.proof is not null
      then greatest(clock_timestamp() + interval '1 minute', to_timestamp((item.proof->>'trading_start')::bigint + span + 120))
      when p_status = 'budget_failure' then clock_timestamp() + interval '30 minutes'
      else clock_timestamp() + interval '5 minutes' end;
  end if;
  update public.early_buyers_queue set status = case when p_status = 'verified' and not inserted then 'incomplete' else p_status end,
    reason = p_reason, next_at = retry_at,
    research_retries = research_retries + case when item.on_demand and retry_at is not null and p_status <> 'pending' then 1 else 0 end, lease = null, lease_until = null where mint = p_mint and methodology = p_method;
  return p_status <> 'verified' or inserted;
end;
$$;

create or replace function public.m5d1_reserve(p_mint text, p_method integer, p_lease uuid,
  p_job uuid, p_run integer, p_daily integer, p_validation integer)
returns text language plpgsql set search_path = '' as $$
declare
  used integer;
  outcome text;
begin
  perform pg_advisory_xact_lock(205005, 2);
  select attempts into used from public.early_buyers_evidence
    where mint = p_mint and methodology = p_method and lease = p_lease
      and lease_until > clock_timestamp() and status = 'pending' for update;
  if not found then return 'lease_lost'; end if;
  if p_daily is not null and used >= 5 then return 'launch_attempt_budget_exhausted'; end if;
  if not exists (select 1 from public.analysis_jobs where id = p_job and mint = p_mint) then return 'lease_lost'; end if;
  outcome := public.m2_reserve(p_job, p_run, p_daily, p_validation);
  if outcome <> 'ok' then return outcome; end if;
  update public.early_buyers_evidence set attempts = attempts + 1 where mint = p_mint and methodology = p_method;
  return 'ok';
end;
$$;

create function public.t50_early_claim(p_mint text, p_method integer, p_cutoff bigint, p_start_work boolean)
returns jsonb language plpgsql set search_path = '' as $$
declare
  proof public.early_buyers_evidence;
  claimed boolean := false;
begin
  select * into proof from public.early_buyers_evidence
    where mint = p_mint and methodology = p_method for update;
  if not found then return null; end if;
  if proof.window_end > p_cutoff then return jsonb_build_object('status', 'pending'); end if;
  if proof.status = 'invalidated' then return jsonb_build_object('status', 'incomplete'); end if;
  if proof.status = 'verified' then
    return jsonb_build_object('status', 'verified', 'wallets', proof.wallets, 'trading_start', proof.trading_start,
      'start_verified_at', proof.start_verified_at);
  end if;
  if p_start_work and proof.status in ('pending', 'provider_failure', 'budget_failure')
    and ((proof.status = 'budget_failure' and proof.attempts = 5)
      or coalesce(proof.retry_after, '-infinity') <= clock_timestamp())
    and coalesce(proof.lease_until, '-infinity') <= clock_timestamp() then
    update public.early_buyers_evidence set status = 'pending', lease = gen_random_uuid(),
      lease_until = clock_timestamp() + interval '65 seconds'
      where mint = p_mint and methodology = p_method returning * into proof;
    claimed := true;
  end if;
  return jsonb_build_object('status', proof.status, 'lease', case when claimed then proof.lease end,
    'trading_start', proof.trading_start, 'curve', proof.curve, 'launch_slot', proof.launch_slot,
    'launch_signature', proof.launch_signature, 'launch_wallet', proof.launch_wallet, 'attempts', proof.attempts,
    'order_slot', proof.order_slot, 'order_signatures', proof.order_signatures, 'start_verified_at', proof.start_verified_at);
end;
$$;
revoke execute on function public.t50_early_claim(text, integer, bigint, boolean) from public, anon, authenticated;
grant execute on function public.t50_early_claim(text, integer, bigint, boolean) to service_role;

create or replace function public.m5d1b_status(p_mint text, p_method integer)
returns text language sql stable set search_path = '' as $$
  select case when status = 'invalidated'
      or hint <= extract(epoch from statement_timestamp()) - public.m7_horizon(methodology, on_demand) then 'incomplete'
    when not on_demand and (next_at is not null or status = 'pending')
      and (coin_attempts >= public.m7_mint_limit('coin', methodology, on_demand)
        or (proof is null and rpc_attempts >= public.m7_mint_limit('rpc', methodology, on_demand)))
      and (lease_until is null or lease_until <= statement_timestamp()) then 'budget_failure'
    when next_at is not null and not state.enabled then 'incomplete'
    when status = 'verified' then 'pending' else status end
    from public.early_buyers_queue cross join public.early_buyers_worker_state state
    where mint = p_mint and methodology = p_method and state.singleton;
$$;

create or replace function public.m7_early_state(p_mint text, p_method integer)
returns jsonb language sql stable set search_path = '' as $$
  select jsonb_build_object('status', case
      when q.status in ('unsupported_launch', 'outside_horizon') then 'unverified_launch'
      else public.m5d1b_status(p_mint, p_method) end,
    'reason', case
      when q.status in ('unsupported_launch', 'outside_horizon') then q.status
      when q.hint is not null and q.hint <= extract(epoch from statement_timestamp()) - public.m7_horizon(q.methodology, q.on_demand)
        then 'outside_horizon'
      else case public.m5d1b_status(p_mint, p_method)
        when 'pending' then case when q.proof is null then 'discovery_pending' else 'launch_identified' end
        when 'incomplete' then case when q.reason in ('row_limit', 'worker_time_limit') then q.reason else 'incomplete_evidence' end
        else public.m5d1b_status(p_mint, p_method) end end)
  from public.early_buyers_queue q where q.mint = p_mint and q.methodology = p_method;
$$;
