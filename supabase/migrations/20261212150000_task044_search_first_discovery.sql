-- TASK-044: every valid user search enters Early Buyers discovery, independently of launchpad metadata.
-- A search may queue a mint-only V2 candidate (no hint, no curve hint). The worker then discovers the
-- original Pump curve history itself. Scanner (automatic) candidates still need a valid hint. Budgets,
-- per-mint caps, the 60-day horizon, lease fencing and verified evidence are unchanged.

alter table public.early_buyers_queue
  alter column hint drop not null,
  alter column curve_hint drop not null,
  drop constraint early_buyers_queue_status_check,
  add constraint early_buyers_queue_status_check check (status in ('pending', 'verified', 'incomplete',
    'provider_failure', 'budget_failure', 'invalidated', 'unsupported_launch', 'outside_horizon')),
  add constraint early_buyers_queue_mint_only_check check (
    (hint is null) = (curve_hint is null) and (hint is not null or (methodology = 2 and on_demand)));

-- A row may be worked when its launch is within the horizon, or when it is an on-demand mint-only
-- candidate whose launch has not been discovered yet.
create function public.m7_eligible(p_hint bigint, p_method integer, p_on_demand boolean, p_moment timestamptz)
returns boolean language sql stable set search_path = '' as $$
  select case when p_hint is null then p_method = 2 and p_on_demand
    else p_hint > extract(epoch from p_moment) - public.m7_horizon(p_method, p_on_demand) end;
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

-- A discovered launch fills the missing hint and curve hint of a mint-only row. A hinted row keeps
-- its curve check. Evidence outside the horizon is never stored.
create or replace function public.m5d1b_save_proof(p_mint text, p_method integer, p_lease uuid, p_proof jsonb)
returns boolean language plpgsql set search_path = '' as $$
begin
  perform 1 from public.early_buyers_worker_state where singleton and enabled for share;
  if not found then return false; end if;
  update public.early_buyers_queue set proof = p_proof, proof_verified_at = clock_timestamp(),
      hint = coalesce(hint, (p_proof->>'trading_start')::bigint), curve_hint = coalesce(curve_hint, p_proof->>'curve')
    where mint = p_mint and methodology = p_method and lease = p_lease and lease_until > clock_timestamp()
      and proof is null and p_proof->'provenance'->>'commitment' = 'finalized'
      and (p_method = 2 or p_proof#>>'{provenance,createSignature}' is null)
      and coalesce(p_proof->>'curve', '') ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
      and p_proof->>'curve' = coalesce(curve_hint, p_proof->>'curve')
      and (p_proof->>'trading_start')::bigint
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
  elsif p_status not in ('unsupported_launch', 'outside_horizon')
    and p_retry and item.coin_attempts < coin_limit and (item.proof is not null or item.rpc_attempts < rpc_limit) then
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

create or replace function public.m5d1b_ready()
returns boolean language sql stable set search_path = '' as $$
  select exists (select 1 from public.early_buyers_worker_state state, public.early_buyers_queue q
    where state.singleton and state.enabled and state.suspended_until <= statement_timestamp()
      and q.methodology = 2 and q.next_at <= statement_timestamp()
      and public.m7_eligible(q.hint, q.methodology, q.on_demand, statement_timestamp())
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

-- Discovery state for a search: status keeps the published vocabulary, reason names the stage.
create function public.m7_early_state(p_mint text, p_method integer)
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
        when 'incomplete' then 'incomplete_evidence'
        else public.m5d1b_status(p_mint, p_method) end end)
  from public.early_buyers_queue q where q.mint = p_mint and q.methodology = p_method;
$$;

revoke execute on function public.m7_eligible(bigint, integer, boolean, timestamptz), public.m7_early_state(text, integer)
  from public, anon, authenticated;
grant execute on function public.m7_eligible(bigint, integer, boolean, timestamptz), public.m7_early_state(text, integer)
  to service_role;
