-- TASK-037: Historical Early Buyers V2 (methodology 2).
-- V2 = every distinct attributable buyer in the first ten minutes of verified canonical trading.
-- V1 rows, proofs and semantics (first 30 buyers in five minutes, one-day eligibility) are unchanged.
-- User-requested (on-demand) V2 work may verify launches up to 60 days old with up to 10 CoinGecko and
-- 8 Helius attempts per mint. Scanner (automatic) work keeps the one-day horizon and 5/5 per-mint caps.
-- Daily verification limits, the 10% Scanner share, the operational/global ledgers and the rolling
-- minute limiter are reused unchanged.

alter table public.early_buyers_evidence
  alter column window_end set expression as (trading_start + case when methodology = 1 then 300 else 600 end),
  drop constraint early_buyers_evidence_wallets_check,
  add constraint early_buyers_evidence_wallets_check check (
    cardinality(wallets) <= case when methodology = 1 then 30 else 5000 end and array_position(wallets, null) is null),
  drop constraint early_buyers_evidence_attempts_check,
  add constraint early_buyers_evidence_attempts_check check (attempts between 0 and 10),
  drop constraint early_buyers_evidence_start_source_check,
  add constraint early_buyers_evidence_start_source_check check (start_source in
    ('solana_finalized_create_and_buy', 'solana_finalized_create_then_first_buy'));

alter table public.early_buyers_queue
  drop constraint early_buyers_queue_coin_attempts_check,
  add constraint early_buyers_queue_coin_attempts_check check (coin_attempts between 0 and 10),
  drop constraint early_buyers_queue_rpc_attempts_check,
  add constraint early_buyers_queue_rpc_attempts_check check (rpc_attempts between 0 and 8);

alter table public.early_buyers_worker_state
  add column demand_coin integer not null default 10 check (demand_coin between 1 and 10),
  add column demand_rpc integer not null default 8 check (demand_rpc between 1 and 8);

create function public.m7_horizon(p_method integer, p_on_demand boolean)
returns bigint language sql immutable set search_path = '' as $$
  select case when p_method = 2 and p_on_demand then 5184000 else 86400 end::bigint;
$$;

create function public.m7_mint_limit(p_kind text, p_method integer, p_on_demand boolean)
returns integer language sql stable set search_path = '' as $$
  select case when p_method = 2 and p_on_demand
    then case when p_kind = 'coin' then demand_coin else demand_rpc end
    else case when p_kind = 'coin' then mint_coin else mint_rpc end end
  from public.early_buyers_worker_state where singleton;
$$;

-- A user search promotes a candidate once. That first promotion may reopen a finished, unverified
-- automatic attempt under the larger on-demand per-mint caps; it cannot loop.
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
  if p_on_demand then
    update public.early_buyers_queue q set on_demand = true,
      next_at = case when q.next_at is null then clock_timestamp() else q.next_at end
      where q.methodology = p_method and not q.on_demand
      and (q.next_at is not null or (p_method = 2 and q.status not in ('verified', 'invalidated')))
      and q.hint > extract(epoch from clock_timestamp()) - public.m7_horizon(p_method, true)
      and q.mint in (select value->>'mint' from jsonb_array_elements(p_items))
      and not exists (select 1 from public.early_buyers_evidence e where e.mint = q.mint and e.methodology = q.methodology);
    get diagnostics promoted = row_count;
  end if;
  insert into public.early_buyers_queue as q (mint, methodology, hint, curve_hint, priority, on_demand, next_at)
    select item.mint, p_method, item.hint, item.curve_hint, item.priority, p_on_demand,
      greatest(clock_timestamp(), to_timestamp(item.hint + case when p_method = 1 then 420 else 720 end))
    from (
      select distinct on (candidate.mint) candidate.mint, candidate.hint, candidate.curve_hint,
        least(1000, greatest(0, candidate.priority)) as priority
      from jsonb_to_recordset(p_items) as candidate(mint text, hint bigint, curve_hint text, priority integer)
      where candidate.mint ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
        and candidate.hint between extract(epoch from clock_timestamp()) - public.m7_horizon(p_method, p_on_demand)
          and extract(epoch from clock_timestamp())
        and candidate.curve_hint ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
        and not exists (select 1 from public.early_buyers_evidence e where e.mint = candidate.mint and e.methodology = p_method)
      order by candidate.mint, candidate.priority desc nulls last
    ) item
    order by item.priority desc, item.mint
    limit greatest(0, (case when p_on_demand then 240 else 180 end) -
      (select count(*) from public.early_buyers_queue
        where next_at is not null and hint > extract(epoch from clock_timestamp()) - public.m7_horizon(methodology, on_demand)))
    on conflict (mint, methodology) do update set
      on_demand = q.on_demand or excluded.on_demand,
      priority = greatest(q.priority, excluded.priority),
      hint = coalesce(q.hint, excluded.hint),
      curve_hint = coalesce(q.curve_hint, excluded.curve_hint)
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
    and q.hint > extract(epoch from moment) - public.m7_horizon(q.methodology, q.on_demand)
    and (q.started_at is not null or public.m5d1b_room('starts', utc_day, controls.daily_starts, 1, q.on_demand))
    and q.coin_attempts < public.m7_mint_limit('coin', q.methodology, q.on_demand)
    and (q.proof is not null or q.rpc_attempts < public.m7_mint_limit('rpc', q.methodology, q.on_demand))
    and public.m5d1b_room('coin', utc_day, controls.daily_coin, 1, q.on_demand)
    and coalesce((select amount from public.api_budget_counters where bucket = 'coingecko:' || utc_day), 0) < 10000
    and coalesce((select amount from public.api_budget_counters where bucket = 'coingecko-operational:' || utc_day), 0) < 1000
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
    'mint_coin', public.m7_mint_limit('coin', item.methodology, item.on_demand),
    'mint_rpc', public.m7_mint_limit('rpc', item.methodology, item.on_demand));
end;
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
    if item.coin_attempts >= public.m7_mint_limit('coin', item.methodology, item.on_demand) then return 'mint_budget_exhausted'; end if;
    if not public.m5d1b_room(kind, utc_day, controls.daily_coin, 1, item.on_demand) then return 'daily_budget_exhausted'; end if;
    operational := public.m3_budget('operational', 1000, null);
    if operational <> 'ok' then return operational; end if;
    update public.early_buyers_queue set coin_attempts = coin_attempts + 1 where mint = p_mint and methodology = p_method;
  else
    if item.rpc_attempts >= public.m7_mint_limit('rpc', item.methodology, item.on_demand) then return 'mint_budget_exhausted'; end if;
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

create or replace function public.m5d1b_save_proof(p_mint text, p_method integer, p_lease uuid, p_proof jsonb)
returns boolean language plpgsql set search_path = '' as $$
begin
  perform 1 from public.early_buyers_worker_state where singleton and enabled for share;
  if not found then return false; end if;
  update public.early_buyers_queue set proof = p_proof, proof_verified_at = clock_timestamp()
    where mint = p_mint and methodology = p_method and lease = p_lease and lease_until > clock_timestamp()
      and proof is null and p_proof->'provenance'->>'commitment' = 'finalized'
      and (p_method = 2 or p_proof#>>'{provenance,createSignature}' is null)
      and p_proof->>'curve' = curve_hint and (p_proof->>'trading_start')::bigint
        between extract(epoch from clock_timestamp()) - public.m7_horizon(methodology, on_demand)
          and extract(epoch from clock_timestamp());
  return found;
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
  if p_status is null or p_status not in ('pending', 'verified', 'incomplete', 'provider_failure', 'budget_failure')
    or length(p_reason) > 80 or p_method is null or p_method not in (1, 2) then return false; end if;
  perform pg_advisory_xact_lock(205005, 2);
  perform 1 from public.early_buyers_worker_state where singleton and enabled for share;
  if not found then return false; end if;
  select * into item from public.early_buyers_queue where mint = p_mint and methodology = p_method
    and lease = p_lease and lease_until > clock_timestamp() for update;
  if not found then return false; end if;
  coin_limit := public.m7_mint_limit('coin', item.methodology, item.on_demand);
  rpc_limit := public.m7_mint_limit('rpc', item.methodology, item.on_demand);
  if p_status = 'verified' then
    if item.proof is null or (p_proof - 'order_slot' - 'order_signatures' - 'provenance') is distinct from (item.proof - 'provenance')
      or ((p_proof->'provenance') - 'orderBlockhash' - 'indexedDigest') is distinct from (item.proof->'provenance')
      or coalesce(p_proof#>>'{provenance,indexedDigest}', '') !~ '^[0-9a-f]{64}$'
      or p_pages is null or p_pages not between 1 and coin_limit or p_rows is null or p_rows not between 1 and 300 * coin_limit
      or p_indexed_through is null
      or (p_method = 1 and p_indexed_through not in (start + 45, start + 300))
      or (p_method = 2 and p_indexed_through <> start + 600)
      or p_wallets is null or cardinality(p_wallets) not between 1 and member_cap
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
  elsif p_retry and item.coin_attempts < coin_limit and (item.proof is not null or item.rpc_attempts < rpc_limit) then
    retry_at := case when p_status = 'pending' and item.proof is not null
      then greatest(clock_timestamp() + interval '1 minute', to_timestamp((item.proof->>'trading_start')::bigint + span + 120))
      when p_status = 'budget_failure' then clock_timestamp() + interval '30 minutes'
      else clock_timestamp() + interval '5 minutes' end;
  end if;
  update public.early_buyers_queue set status = case when p_status = 'verified' and not inserted then 'incomplete' else p_status end,
    reason = p_reason, next_at = retry_at, lease = null, lease_until = null where mint = p_mint and methodology = p_method;
  return p_status <> 'verified' or inserted;
end;
$$;

create or replace function public.m5d1b_status(p_mint text, p_method integer)
returns text language sql stable set search_path = '' as $$
  select case when status = 'invalidated'
      or hint <= extract(epoch from statement_timestamp()) - public.m7_horizon(methodology, on_demand) then 'incomplete'
    when (next_at is not null or status = 'pending')
      and (coin_attempts >= public.m7_mint_limit('coin', methodology, on_demand)
        or (proof is null and rpc_attempts >= public.m7_mint_limit('rpc', methodology, on_demand)))
      and (lease_until is null or lease_until <= statement_timestamp()) then 'budget_failure'
    when next_at is not null and not state.enabled then 'incomplete'
    when status = 'verified' then 'pending' else status end
    from public.early_buyers_queue cross join public.early_buyers_worker_state state
    where mint = p_mint and methodology = p_method and state.singleton;
$$;

create or replace function public.m5d1b_ready()
returns boolean language sql stable set search_path = '' as $$
  select exists (select 1 from public.early_buyers_worker_state state, public.early_buyers_queue q
    where state.singleton and state.enabled and state.suspended_until <= statement_timestamp()
      and q.methodology = 2 and q.next_at <= statement_timestamp()
      and q.hint > extract(epoch from statement_timestamp()) - public.m7_horizon(q.methodology, q.on_demand)
      and q.coin_attempts < public.m7_mint_limit('coin', q.methodology, q.on_demand)
      and (q.proof is not null or q.rpc_attempts < public.m7_mint_limit('rpc', q.methodology, q.on_demand))
      and (q.started_at is not null or public.m5d1b_room('starts', (statement_timestamp() at time zone 'UTC')::date,
        state.daily_starts, 1, q.on_demand))
      and public.m5d1b_room('coin', (statement_timestamp() at time zone 'UTC')::date, state.daily_coin, 1, q.on_demand)
      and (q.proof is not null or (public.m5d1b_room('rpc', (statement_timestamp() at time zone 'UTC')::date,
        state.daily_rpc, 1, q.on_demand) and public.m5d1b_room('credits', (statement_timestamp() at time zone 'UTC')::date,
        state.daily_credits, 10, q.on_demand)))
      and coalesce((select amount from public.api_budget_counters where bucket =
        'coingecko-operational:' || (statement_timestamp() at time zone 'UTC')::date), 0) < 1000
      and coalesce((select amount from public.api_budget_counters where bucket =
        'coingecko:' || (statement_timestamp() at time zone 'UTC')::date), 0) < 10000
      and not exists (select 1 from public.early_buyers_evidence e where e.mint = q.mint and e.methodology = q.methodology)
      and not exists (select 1 from public.early_buyers_queue active
        where active.lease is not null and active.lease_until > statement_timestamp()));
$$;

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
end;
$$;

-- One fresh explicit start can pick up newly verified automatic evidence of either methodology.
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
  result := public.m2_claim(p_mint, p_window, null);
  if result->>'claimed' = 'true' and result#>>'{job,run_count}' = '1' then
    update public.analysis_jobs set public_analysis = true where id = (result#>>'{job,id}')::uuid;
  end if;
  return result;
end;
$$;

revoke execute on function public.m7_horizon(integer, boolean), public.m7_mint_limit(text, integer, boolean)
  from public, anon, authenticated;
grant execute on function public.m7_horizon(integer, boolean), public.m7_mint_limit(text, integer, boolean) to service_role;
