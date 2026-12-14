-- TASK-036 correction: the six-slot window could admit up to 600 attempts within about 50 seconds
-- across a slot boundary. Counting the current slot plus the six before it means every grant at
-- time t sees all grants in [t - 60 s, t], so no 60-second interval can hold more than 300 grants.
-- Only m3_budget changes; ledgers and counters are untouched.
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
