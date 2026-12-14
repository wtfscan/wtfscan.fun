-- TASK-036: search-first CoinGecko allocation, hourly Explore, and user-first Early Buyers capacity.
-- Counters are never reset. A scanner ledger already above 300 today stays closed until the UTC reset.

-- All CoinGecko reservations already serialize on advisory lock (205005, 2) inside m3_budget.
-- A project-wide rolling minute ceiling covers Scanner, Analysis and verification dispatch.
-- Ten-second slots expire after two minutes and are removed by the existing counter cleanup.
create or replace function public.m3_budget(p_scope text, p_limit integer, p_validation text default null)
returns text language plpgsql set search_path = '' as $$
declare
  day_utc date;
  global_bucket text;
  scope_bucket text;
  scope_limit integer := case p_scope when 'scanner' then 300 when 'on-demand' then 6000
    when 'operational' then 1000 end;
  expires timestamptz;
  slot bigint;
  minute_used integer;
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
  slot := floor(extract(epoch from clock_timestamp()) / 10);
  select coalesce(sum(amount), 0) into minute_used from public.api_budget_counters
    where bucket = any(array(select 'coingecko-rpm:' || s from generate_series(slot - 5, slot) s));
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

-- Provider 429 responses observed by any project dispatch path.
create function public.m6_note_rate_limit(p_source text)
returns boolean language plpgsql set search_path = '' as $$
declare
  day_utc date := (clock_timestamp() at time zone 'UTC')::date;
begin
  if p_source is null or p_source not in ('scanner', 'analysis', 'verification') then return false; end if;
  insert into public.api_budget_counters as counter values
    ('coingecko-429:' || day_utc, 1, (day_utc + 7)::timestamp at time zone 'UTC'),
    ('coingecko-429-' || p_source || ':' || day_utc, 1, (day_utc + 7)::timestamp at time zone 'UTC')
    on conflict (bucket) do update set amount = counter.amount + 1;
  return true;
end;
$$;
revoke execute on function public.m6_note_rate_limit(text) from public, anon, authenticated;
grant execute on function public.m6_note_rate_limit(text) to service_role;

-- Hourly Explore: one compact pass per UTC hour, at most six market and six evidence attempts.
create or replace function public.m3_claim(p_validation boolean) returns jsonb
language plpgsql set search_path = '' as $$
declare
  state public.scanner_state;
  at_time timestamptz;
  tick bigint;
begin
  select * into strict state from public.scanner_state for update;
  at_time := clock_timestamp();
  tick := floor(extract(epoch from at_time) / 3600);
  if p_validation is null or (case when p_validation then
    state.enabled or state.validation_until is null or state.validation_until <= at_time else not state.enabled end)
    then return jsonb_build_object('status', 'disabled'); end if;
  if state.lease_until > at_time then return jsonb_build_object('status', 'busy'); end if;
  if not p_validation and state.last_tick = tick then return jsonb_build_object('status', 'cadence'); end if;
  update public.scanner_state set lease = gen_random_uuid(), lease_until = at_time + interval '90 seconds',
    is_validation = p_validation, rotation = (state.rotation + 1) % 8,
    last_tick = case when p_validation then last_tick else tick end,
    market_attempts = 0, evidence_attempts = 0
    where singleton returning * into state;
  return jsonb_build_object('status', 'claimed', 'lease', state.lease,
    'cutoff', floor(extract(epoch from at_time)), 'rotation', state.rotation);
end;
$$;

create or replace function public.m3_reserve(p_lease uuid, p_kind text) returns text
language plpgsql set search_path = '' as $$
declare
  state public.scanner_state;
  outcome text;
  evidence_bucket text;
  day_utc date;
  is_evidence boolean := p_kind <> 'market';
  ceiling integer := case p_kind when 'confirmation' then 48 when 'analysis' then 96 end;
begin
  perform pg_advisory_xact_lock(205005, 2);
  if p_kind is null or p_kind not in ('market', 'confirmation', 'analysis') then return 'budget_unavailable'; end if;
  if not public.m3_active(p_lease) then return 'lease_lost'; end if;
  select * into strict state from public.scanner_state;
  if (case when is_evidence then state.evidence_attempts else state.market_attempts end) >= 6
    then return 'tick_budget_exhausted'; end if;
  day_utc := (clock_timestamp() at time zone 'UTC')::date;
  evidence_bucket := 'coingecko-scanner-' || p_kind || ':' || day_utc;
  if is_evidence and coalesce((select amount from public.api_budget_counters where bucket = evidence_bucket), 0) >= ceiling
    then return 'evidence_budget_exhausted'; end if;
  outcome := public.m3_budget('scanner', 300, case when state.is_validation then 'm3-validation' end);
  if outcome <> 'ok' then return outcome; end if;
  if is_evidence then
    insert into public.api_budget_counters as counter values
      (evidence_bucket, 1, (day_utc + 7)::timestamp at time zone 'UTC')
      on conflict (bucket) do update set amount = counter.amount + 1;
  end if;
  update public.scanner_state set market_attempts = market_attempts + (not is_evidence)::integer,
    evidence_attempts = evidence_attempts + is_evidence::integer where singleton;
  return 'ok';
end;
$$;

-- User-first Early Buyers capacity. Scanner-only candidates may use at most 10% of each allowance.
alter table public.early_buyers_worker_state
  drop constraint early_buyers_worker_state_daily_starts_check,
  drop constraint early_buyers_worker_state_daily_coin_check,
  drop constraint early_buyers_worker_state_daily_rpc_check,
  drop constraint early_buyers_worker_state_daily_credits_check,
  add constraint early_buyers_worker_state_daily_starts_check check (daily_starts between 0 and 100),
  add constraint early_buyers_worker_state_daily_coin_check check (daily_coin between 0 and 500),
  add constraint early_buyers_worker_state_daily_rpc_check check (daily_rpc between 0 and 500),
  add constraint early_buyers_worker_state_daily_credits_check check (daily_credits between 0 and 5000);
alter table public.early_buyers_worker_state
  alter column daily_starts set default 100, alter column daily_coin set default 500,
  alter column daily_rpc set default 500, alter column daily_credits set default 5000;
update public.early_buyers_worker_state
  set daily_starts = 100, daily_coin = 500, daily_rpc = 500, daily_credits = 5000 where singleton;

create or replace function public.m5d1b_room(p_kind text, p_day date, p_limit integer, p_cost integer, p_on_demand boolean)
returns boolean language sql stable set search_path = '' as $$
  select coalesce((select amount from public.api_budget_counters where bucket = 'early-buyers-' || p_kind || ':' || p_day), 0)
      <= p_limit - p_cost
    and (p_on_demand or coalesce((select amount from public.api_budget_counters
      where bucket = 'early-buyers-' || p_kind || '-auto:' || p_day), 0)
      <= p_limit / 10 - p_cost);
$$;
