-- The original reservation RPC retains its 100-attempt ceiling for rollback.
alter table public.holder_intelligence
  drop constraint holder_intelligence_coin_attempts_check,
  add constraint holder_intelligence_coin_attempts_check check (coin_attempts between 0 and 150);

create function public.t48b_reserve(p_mint text, p_lease uuid, p_provider text, p_daily integer,
  p_missing_evidence boolean) returns boolean
language plpgsql set search_path = '' as $$
declare
  held public.holder_intelligence;
  at_time timestamptz;
  day_utc date;
  slot bigint;
  bucket_name text;
  second_name text;
  minute_used integer;
begin
  if p_provider = 'coin' then perform pg_advisory_xact_lock(205005, 2);
  elsif p_provider = 'helius' then perform pg_advisory_xact_lock(205007, 2);
  else return false; end if;
  select * into held from public.holder_intelligence where mint = p_mint for update;
  at_time := clock_timestamp();
  if p_lease is null or held.lease is distinct from p_lease or held.lease_until <= at_time then return false; end if;
  day_utc := (at_time at time zone 'UTC')::date;
  if p_provider = 'coin' then
    slot := floor(extract(epoch from at_time) / 10);
    bucket_name := 'coingecko-holders:' || day_utc;
    select coalesce(sum(amount), 0) into minute_used from public.api_budget_counters
      where bucket = any(array(select 'coingecko-rpm:' || s from generate_series(slot - 6, slot) s));
    if held.coin_attempts >= (case when p_missing_evidence then 150 else 100 end) or minute_used >= 200
      or coalesce((select amount from public.api_budget_counters where bucket = bucket_name), 0) >= 1500 then return false; end if;
    if public.m3_budget('on-demand', p_daily) <> 'ok' then return false; end if;
    update public.holder_intelligence set coin_attempts = coin_attempts + 1 where mint = p_mint;
  else
    bucket_name := 'helius-holders:' || day_utc;
    second_name := 'helius-whales-rps:' || floor(extract(epoch from at_time));
    if held.helius_attempts >= 2
      or coalesce((select amount from public.api_budget_counters where bucket = bucket_name), 0) >= 100
      or coalesce((select amount from public.api_budget_counters where bucket = 'helius-whales:' || day_utc), 0) >= 1000
      or coalesce((select amount from public.api_budget_counters where bucket = second_name), 0) >= 4 then return false; end if;
    insert into public.api_budget_counters as counter (bucket, amount, expires_at) values
      ('helius-whales:' || day_utc, 1, (day_utc + 7)::timestamp at time zone 'UTC'),
      (second_name, 1, at_time + interval '2 seconds')
      on conflict (bucket) do update set amount = counter.amount + 1;
    update public.holder_intelligence set helius_attempts = helius_attempts + 1 where mint = p_mint;
  end if;
  insert into public.api_budget_counters as counter (bucket, amount, expires_at)
    values (bucket_name, 1, (day_utc + 7)::timestamp at time zone 'UTC')
    on conflict (bucket) do update set amount = counter.amount + 1;
  return true;
end;
$$;

revoke execute on function public.t48b_reserve(text, uuid, text, integer, boolean) from public, anon, authenticated;
grant execute on function public.t48b_reserve(text, uuid, text, integer, boolean) to service_role;

create or replace function public.t48_reserve(p_mint text, p_lease uuid, p_provider text, p_daily integer) returns boolean
language sql set search_path = '' as $$
  select public.t48b_reserve(p_mint, p_lease, p_provider, p_daily, false)
$$;
