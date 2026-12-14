create table public.early_buyers_worker_state (
  singleton boolean primary key default true check (singleton),
  enabled boolean not null default false,
  daily_starts integer not null default 20 check (daily_starts between 0 and 20),
  daily_coin integer not null default 100 check (daily_coin between 0 and 100),
  daily_rpc integer not null default 100 check (daily_rpc between 0 and 100),
  daily_credits integer not null default 1000 check (daily_credits between 0 and 1000),
  mint_coin integer not null default 5 check (mint_coin between 1 and 5),
  mint_rpc integer not null default 5 check (mint_rpc between 1 and 5),
  rpc_per_second integer not null default 2 check (rpc_per_second between 1 and 2),
  suspended_until timestamptz not null default '-infinity',
  last_rate_limit timestamptz,
  rpc_owner uuid,
  rpc_after timestamptz not null default '-infinity'
);
insert into public.early_buyers_worker_state default values;

create table public.early_buyers_queue (
  mint text not null check (mint ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'),
  methodology integer not null check (methodology > 0),
  hint bigint not null check (hint > 0),
  curve_hint text not null check (curve_hint ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'),
  priority integer not null default 0 check (priority between 0 and 1000),
  on_demand boolean not null,
  queued_at timestamptz not null default clock_timestamp(),
  next_at timestamptz,
  started_at timestamptz,
  lease uuid,
  lease_until timestamptz,
  coin_attempts integer not null default 0 check (coin_attempts between 0 and 5),
  rpc_attempts integer not null default 0 check (rpc_attempts between 0 and 5),
  status text not null default 'pending'
    check (status in ('pending', 'verified', 'incomplete', 'provider_failure', 'budget_failure', 'invalidated')),
  reason text,
  proof jsonb check (pg_column_size(proof) <= 65536),
  proof_verified_at timestamptz,
  primary key (mint, methodology)
);
create index early_buyers_ready on public.early_buyers_queue (on_demand desc, priority desc, next_at)
  where next_at is not null;
create index early_buyers_unstarted on public.early_buyers_queue (queued_at) where started_at is null;
create index early_buyers_active on public.early_buyers_queue (lease_until) where lease is not null;

alter table public.early_buyers_evidence add column automatic_provenance jsonb;
alter table public.early_buyers_worker_state enable row level security;
alter table public.early_buyers_queue enable row level security;
revoke all on public.early_buyers_worker_state, public.early_buyers_queue from public, anon, authenticated, service_role;
grant select, update on public.early_buyers_worker_state to service_role;
grant select, insert, update, delete on public.early_buyers_queue to service_role;
grant insert on public.early_buyers_evidence to service_role;

-- An analysis may promote an existing discovery candidate without supplying a curve.
-- Candidates expire promptly; rows that spent attempts retain the methodology counters.
create function public.m5d1b_enqueue(p_method integer, p_on_demand boolean, p_items jsonb)
returns integer language plpgsql set search_path = '' as $$
declare
  changes integer;
  promoted integer := 0;
begin
  if p_method is distinct from 1 or p_on_demand is null
    or jsonb_typeof(p_items) is distinct from 'array' or jsonb_array_length(p_items) > 12 then return 0; end if;
  perform pg_advisory_xact_lock(205006, 35);
  perform 1 from public.early_buyers_worker_state
    where singleton and enabled and suspended_until <= clock_timestamp() for share;
  if not found then return 0; end if;
  if p_on_demand then
    update public.early_buyers_queue q set on_demand = true
      where q.methodology = p_method and q.next_at is not null and not q.on_demand
      and q.hint > extract(epoch from clock_timestamp()) - 86400
      and q.mint in (select value->>'mint' from jsonb_array_elements(p_items));
    get diagnostics promoted = row_count;
  end if;
  insert into public.early_buyers_queue as q (mint, methodology, hint, curve_hint, priority, on_demand, next_at)
    select item.mint, p_method, item.hint, item.curve_hint, item.priority, p_on_demand,
      greatest(clock_timestamp(), to_timestamp(item.hint + 420))
    from (
      select distinct on (candidate.mint) candidate.mint, candidate.hint, candidate.curve_hint,
        least(1000, greatest(0, candidate.priority)) as priority
      from jsonb_to_recordset(p_items) as candidate(mint text, hint bigint, curve_hint text, priority integer)
      where candidate.mint ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
        and candidate.hint between extract(epoch from clock_timestamp()) - 86400 and extract(epoch from clock_timestamp())
        and candidate.curve_hint ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
        and not exists (select 1 from public.early_buyers_evidence e where e.mint = candidate.mint and e.methodology = p_method)
      order by candidate.mint, candidate.priority desc nulls last
    ) item
    order by item.priority desc, item.mint
    limit greatest(0, (case when p_on_demand then 240 else 180 end) -
      (select count(*) from public.early_buyers_queue
        where next_at is not null and hint > extract(epoch from clock_timestamp()) - 86400))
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

-- All provider reservations share the accepted CoinGecko lock. UTC counter keys
-- are independent of scanner, public analysis, and the historical validation ledgers.
create function public.m5d1b_room(p_kind text, p_day date, p_limit integer, p_cost integer, p_on_demand boolean)
returns boolean language sql stable set search_path = '' as $$
  select coalesce((select amount from public.api_budget_counters where bucket = 'early-buyers-' || p_kind || ':' || p_day), 0)
      <= p_limit - p_cost
    and (p_on_demand or coalesce((select amount from public.api_budget_counters
      where bucket = 'early-buyers-' || p_kind || '-auto:' || p_day), 0)
      <= p_limit - (p_limit + 3) / 4 - p_cost);
$$;

create function public.m5d1b_claim(p_method integer)
returns jsonb language plpgsql set search_path = '' as $$
declare
  controls public.early_buyers_worker_state;
  item public.early_buyers_queue;
  moment timestamptz;
  utc_day date;
begin
  perform pg_advisory_xact_lock(205005, 2);
  if p_method is distinct from 1 then return null; end if;
  select * into controls from public.early_buyers_worker_state
    where singleton and enabled and suspended_until <= clock_timestamp() for share;
  if not found then return null; end if;
  moment := clock_timestamp();
  utc_day := (moment at time zone 'UTC')::date;
  if exists (select 1 from public.early_buyers_queue where lease is not null and lease_until > moment)
    then return null; end if;
  select q.* into item from public.early_buyers_queue q where q.methodology = p_method and q.next_at <= moment
    and (q.lease_until is null or q.lease_until <= moment) and q.hint > extract(epoch from moment) - 86400
    and (q.started_at is not null or public.m5d1b_room('starts', utc_day, controls.daily_starts, 1, q.on_demand))
    and q.coin_attempts < controls.mint_coin
    and (q.proof is not null or q.rpc_attempts < controls.mint_rpc)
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
  return to_jsonb(item) || jsonb_build_object('mint_coin', controls.mint_coin);
end;
$$;

create function public.m5d1b_reserve(p_mint text, p_method integer, p_lease uuid, p_kind text)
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
    if item.coin_attempts >= controls.mint_coin then return 'mint_budget_exhausted'; end if;
    if not public.m5d1b_room(kind, utc_day, controls.daily_coin, 1, item.on_demand) then return 'daily_budget_exhausted'; end if;
    operational := public.m3_budget('operational', 1000, null);
    if operational <> 'ok' then return operational; end if;
    update public.early_buyers_queue set coin_attempts = coin_attempts + 1 where mint = p_mint and methodology = p_method;
  else
    if item.rpc_attempts >= controls.mint_rpc then return 'mint_budget_exhausted'; end if;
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

create function public.m5d1b_release_rpc(p_lease uuid)
returns void language sql set search_path = '' as $$
  update public.early_buyers_worker_state set rpc_owner = null,
    rpc_after = clock_timestamp() + interval '1 second' / rpc_per_second
    where singleton and rpc_owner = p_lease;
$$;

create function public.m5d1b_save_proof(p_mint text, p_method integer, p_lease uuid, p_proof jsonb)
returns boolean language plpgsql set search_path = '' as $$
begin
  perform 1 from public.early_buyers_worker_state where singleton and enabled for share;
  if not found then return false; end if;
  update public.early_buyers_queue set proof = p_proof, proof_verified_at = clock_timestamp()
    where mint = p_mint and methodology = p_method and lease = p_lease and lease_until > clock_timestamp()
      and proof is null and p_proof->'provenance'->>'commitment' = 'finalized'
      and p_proof->>'curve' = curve_hint and (p_proof->>'trading_start')::bigint
        between extract(epoch from clock_timestamp()) - 86400 and extract(epoch from clock_timestamp());
  return found;
end;
$$;

create function public.m5d1b_finish(p_mint text, p_method integer, p_lease uuid, p_status text,
  p_reason text, p_retry boolean, p_proof jsonb, p_wallets text[], p_rows integer, p_pages integer, p_indexed_through bigint)
returns boolean language plpgsql set search_path = '' as $$
declare
  item public.early_buyers_queue;
  controls public.early_buyers_worker_state;
  inserted boolean := false;
  retry_at timestamptz;
begin
  if p_status is null or p_status not in ('pending', 'verified', 'incomplete', 'provider_failure', 'budget_failure')
    or length(p_reason) > 80 then return false; end if;
  perform pg_advisory_xact_lock(205005, 2);
  select * into controls from public.early_buyers_worker_state where singleton and enabled for share;
  if not found then return false; end if;
  select * into item from public.early_buyers_queue where mint = p_mint and methodology = p_method
    and lease = p_lease and lease_until > clock_timestamp() for update;
  if not found then return false; end if;
  if p_status = 'verified' then
    if item.proof is null or (p_proof - 'order_slot' - 'order_signatures' - 'provenance') is distinct from (item.proof - 'provenance')
      or ((p_proof->'provenance') - 'orderBlockhash' - 'indexedDigest') is distinct from (item.proof->'provenance')
      or coalesce(p_proof#>>'{provenance,indexedDigest}', '') !~ '^[0-9a-f]{64}$'
      or p_pages is null or p_pages not between 1 and controls.mint_coin or p_rows is null or p_rows not between 1 and 1500
      or p_indexed_through is null or p_indexed_through not in (
        (p_proof->>'trading_start')::bigint + 45, (p_proof->>'trading_start')::bigint + 300)
      or p_wallets is null or cardinality(p_wallets) not between 1 and 30
      or not coalesce((p_proof->>'launch_wallet') = any(p_wallets), false)
      or (p_indexed_through < (p_proof->>'trading_start')::bigint + 300 and cardinality(p_wallets) <> 30)
      or cardinality(p_wallets) <> (select count(distinct wallet) from unnest(p_wallets) wallet)
      or exists (select 1 from unnest(p_wallets) wallet where wallet !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$')
      or (p_proof->>'trading_start')::bigint + 420 > extract(epoch from clock_timestamp()) then return false; end if;
    insert into public.early_buyers_evidence (mint, methodology, curve, trading_start, launch_slot, launch_signature, launch_wallet,
      order_slot, order_signatures, start_verified_at, status, wallets, checked_at, coverage, attempts, automatic_provenance)
    values (p_mint, p_method, p_proof->>'curve', (p_proof->>'trading_start')::bigint, (p_proof->>'launch_slot')::bigint,
      p_proof->>'launch_signature', p_proof->>'launch_wallet', (p_proof->>'order_slot')::bigint,
      array(select jsonb_array_elements_text(coalesce(p_proof->'order_signatures', '[]'))), item.proof_verified_at,
      'verified', p_wallets, clock_timestamp(), 'complete_indexed', item.coin_attempts,
      p_proof->'provenance' || jsonb_build_object('poolTimeHint', item.hint,
        'indexedRows', p_rows, 'indexedPages', p_pages, 'indexedThrough', p_indexed_through, 'rpcAttempts', item.rpc_attempts))
    on conflict (mint, methodology) do nothing;
    inserted := found;
  elsif p_retry and item.coin_attempts < controls.mint_coin
    and (item.proof is not null or item.rpc_attempts < controls.mint_rpc) then
    retry_at := case when p_status = 'pending' and item.proof is not null
      then greatest(clock_timestamp() + interval '1 minute', to_timestamp((item.proof->>'trading_start')::bigint + 420))
      when p_status = 'budget_failure' then clock_timestamp() + interval '30 minutes'
      else clock_timestamp() + interval '5 minutes' end;
  end if;
  update public.early_buyers_queue set status = case when p_status = 'verified' and not inserted then 'incomplete' else p_status end,
    reason = p_reason, next_at = retry_at, lease = null, lease_until = null where mint = p_mint and methodology = p_method;
  return p_status <> 'verified' or inserted;
end;
$$;

create function public.m5d1b_status(p_mint text, p_method integer)
returns text language sql stable set search_path = '' as $$
  select case when status = 'invalidated' or hint <= extract(epoch from statement_timestamp()) - 86400 then 'incomplete'
    when (next_at is not null or status = 'pending')
      and (coin_attempts >= state.mint_coin or (proof is null and rpc_attempts >= state.mint_rpc))
      and (lease_until is null or lease_until <= statement_timestamp()) then 'budget_failure'
    when next_at is not null and not state.enabled then 'incomplete'
    when status = 'verified' then 'pending' else status end
    from public.early_buyers_queue cross join public.early_buyers_worker_state state
    where mint = p_mint and methodology = p_method and state.singleton;
$$;

create or replace function public.m5d1_invalidate(p_mint text, p_method integer)
returns boolean language plpgsql set search_path = '' as $$
declare
  queued boolean;
begin
  perform pg_advisory_xact_lock(205005, 2);
  perform pg_advisory_xact_lock(205006, 35);
  update public.early_buyers_queue set status = 'invalidated', proof = null, proof_verified_at = null,
    next_at = null, lease = null, lease_until = null where mint = p_mint and methodology = p_method;
  queued := found;
  update public.early_buyers_evidence set status = 'invalidated', wallets = '{}', coverage = null,
    lease = null, lease_until = null, retry_after = null where mint = p_mint and methodology = p_method;
  if not found then return queued; end if;
  update public.analysis_jobs set enrichment = null
    where mint = p_mint and enrichment->'earlyBuyers'->>'status' = 'verified'
      and enrichment->'earlyBuyers'->>'methodology' = p_method::text;
  return true;
end;
$$;

revoke execute on function public.m5d1b_enqueue(integer, boolean, jsonb),
  public.m5d1b_room(text, date, integer, integer, boolean), public.m5d1b_claim(integer),
  public.m5d1b_reserve(text, integer, uuid, text), public.m5d1b_release_rpc(uuid),
  public.m5d1b_save_proof(text, integer, uuid, jsonb),
  public.m5d1b_finish(text, integer, uuid, text, text, boolean, jsonb, text[], integer, integer, bigint),
  public.m5d1b_status(text, integer) from public, anon, authenticated;
grant execute on function public.m5d1b_enqueue(integer, boolean, jsonb),
  public.m5d1b_room(text, date, integer, integer, boolean), public.m5d1b_claim(integer),
  public.m5d1b_reserve(text, integer, uuid, text), public.m5d1b_release_rpc(uuid),
  public.m5d1b_save_proof(text, integer, uuid, jsonb),
  public.m5d1b_finish(text, integer, uuid, text, text, boolean, jsonb, text[], integer, integer, bigint),
  public.m5d1b_status(text, integer) to service_role;


-- Both workloads share a sliding one-second reservation window. The Whale
-- daily/second limits still apply and verification can take at most two slots.
create table public.helius_rpc_window (
  singleton boolean primary key default true check (singleton),
  whales timestamptz[] not null default '{}',
  verification timestamptz[] not null default '{}'
);
insert into public.helius_rpc_window default values;
alter table public.helius_rpc_window enable row level security;
revoke all on public.helius_rpc_window from public, anon, authenticated, service_role;
grant select, update on public.helius_rpc_window to service_role;

create function public.m5d1b_helius_permit(p_lane text)
returns boolean language plpgsql set search_path = '' as $$
declare
  moment timestamptz;
  whale_starts timestamptz[];
  verification_starts timestamptz[];
  enabled boolean;
begin
  if p_lane is null or p_lane not in ('whales', 'verification') then return false; end if;
  perform pg_advisory_xact_lock(205007, 2);
  moment := clock_timestamp();
  select array(select started from unnest(whales) started where started > moment - interval '1 second'),
    array(select started from unnest(verification) started where started > moment - interval '1 second')
    into whale_starts, verification_starts from public.helius_rpc_window where singleton;
  if not found then return false; end if;
  select state.enabled into enabled from public.early_buyers_worker_state state where singleton;
  if enabled and (cardinality(whale_starts) + cardinality(verification_starts) >= 7
    or (p_lane = 'whales' and cardinality(whale_starts) >= 5)
    or (p_lane = 'verification' and cardinality(verification_starts) >= 2)) then return false; end if;
  update public.helius_rpc_window
    set whales = case when p_lane = 'whales' then array_append(whale_starts, moment) else whale_starts end,
      verification = case when p_lane = 'verification' then array_append(verification_starts, moment) else verification_starts end
    where singleton;
  return found;
end;
$$;

create function public.m5d1b_suspend(p_lease uuid)
returns boolean language plpgsql set search_path = '' as $$
declare
  moment timestamptz := clock_timestamp();
begin
  perform pg_advisory_xact_lock(205005, 2);
  if not exists (select 1 from public.early_buyers_queue where lease = p_lease and lease_until > moment)
    then return false; end if;
  update public.early_buyers_worker_state set
    enabled = enabled and (last_rate_limit is null or last_rate_limit < moment - interval '1 hour'),
    last_rate_limit = moment, suspended_until = moment + interval '15 minutes'
    where singleton and enabled;
  return found;
end;
$$;

-- Include the ready-row predicate in the schedule so it stays idle when gated.
create function public.m5d1b_ready()
returns boolean language sql stable set search_path = '' as $$
  select exists (select 1 from public.early_buyers_worker_state state, public.early_buyers_queue q
    where state.singleton and state.enabled and state.suspended_until <= statement_timestamp()
      and q.methodology = 1 and q.next_at <= statement_timestamp()
      and q.hint > extract(epoch from statement_timestamp()) - 86400
      and q.coin_attempts < state.mint_coin and (q.proof is not null or q.rpc_attempts < state.mint_rpc)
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

revoke execute on function public.m5d1b_helius_permit(text), public.m5d1b_suspend(uuid),
  public.m5d1b_ready() from public, anon, authenticated, service_role;
grant execute on function public.m5d1b_helius_permit(text), public.m5d1b_suspend(uuid),
  public.m5d1b_ready() to service_role;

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
  if coalesce((select amount from public.api_budget_counters where bucket = day_bucket), 0) >= 1000
    or coalesce((select amount from public.api_budget_counters where bucket = second_bucket), 0) >= 5 then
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
      and hint <= extract(epoch from statement_timestamp()) - 86400;
  delete from public.recent_analyses where analyzed_at <= statement_timestamp() - interval '7 days';
end;
$$;


-- One fresh explicit start can pick up newly verified automatic evidence.
-- A terminal job stays readable by ID and retains its original timed snapshot.
create or replace function public.m6_claim_public(p_mint text, p_window text) returns jsonb
language plpgsql set search_path = '' as $$
declare
  result jsonb;
begin
  perform pg_advisory_xact_lock(205005, 1);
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
