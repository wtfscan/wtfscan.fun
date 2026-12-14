-- PostgREST enforces a WHERE clause on updates and deletes. Target the singleton and removed mints.
create or replace function public.m3_claim(p_validation boolean) returns jsonb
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
    evidence_attempts = evidence_attempts + is_evidence::integer where singleton;
  return 'ok';
end;
$$;

create or replace function public.m3_save_watch(p_lease uuid, p_watch jsonb) returns boolean
language plpgsql set search_path = '' as $$
begin
  if not public.m3_active(p_lease) then return false; end if;
  if p_watch is null or jsonb_array_length(p_watch) > 100 then raise exception 'watch_limit'; end if;
  delete from public.scanner_watch as stored where not exists (
    select 1 from jsonb_to_recordset(p_watch) as incoming(mint text) where incoming.mint = stored.mint
  );
  insert into public.scanner_watch (mint, discovered_at, pool)
    select mint, discovered_at, pool from jsonb_to_recordset(p_watch) as rows(mint text, discovered_at bigint, pool jsonb)
    on conflict (mint) do update set discovered_at = excluded.discovered_at, pool = excluded.pool;
  return true;
end;
$$;

grant update on public.scanner_watch to service_role;
