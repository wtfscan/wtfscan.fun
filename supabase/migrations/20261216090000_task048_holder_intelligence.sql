create table public.holder_intelligence (
  mint text primary key,
  lease uuid,
  lease_until timestamptz not null default '-infinity',
  expires_at timestamptz not null default '-infinity',
  coin_attempts integer not null default 0 check (coin_attempts between 0 and 100),
  helius_attempts integer not null default 0 check (helius_attempts between 0 and 2),
  result jsonb check (pg_column_size(result) <= 8192),
  diagnostics jsonb check (pg_column_size(diagnostics) <= 8192)
);

create table public.holder_portfolios (
  wallet text primary key,
  expires_at timestamptz not null,
  portfolio jsonb not null check (pg_column_size(portfolio) <= 65536)
);

create index holder_intelligence_expiry on public.holder_intelligence (expires_at);
create index holder_portfolios_expiry on public.holder_portfolios (expires_at);
alter table public.holder_intelligence enable row level security;
alter table public.holder_portfolios enable row level security;
revoke all on public.holder_intelligence, public.holder_portfolios from public, anon, authenticated;
grant select, insert, update, delete on public.holder_intelligence, public.holder_portfolios to service_role;

create function public.t48_read(p_mint text) returns jsonb
language sql stable set search_path = '' as $$
  select case when lease_until > statement_timestamp() then coalesce(result || jsonb_build_object('working', true), jsonb_build_object('status', 'loading'))
    when result is not null and expires_at > statement_timestamp() then result
    else jsonb_build_object('status', 'unavailable') end
  from public.holder_intelligence where mint = p_mint
$$;

create function public.t48_claim(p_mint text, p_validation boolean) returns jsonb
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
    return coalesce(held.result || jsonb_build_object('working', true), jsonb_build_object('status', 'loading'));
  end if;
  if held.result is not null and held.expires_at > at_time then return held.result; end if;
  if p_validation and held.mint is not null then return jsonb_build_object('status', 'unavailable'); end if;
  if not p_validation then
    insert into public.api_budget_counters as counter (bucket, amount, expires_at)
      values (slot, 1, at_time + interval '2 minutes')
      on conflict (bucket) do update set amount = counter.amount + 1 where counter.amount < 12
      returning amount into used;
    if used is null then return jsonb_build_object('status', 'unavailable'); end if;
    delete from public.holder_intelligence
      where mint <> p_mint and expires_at <= at_time and lease_until <= at_time;
  end if;
  delete from public.holder_portfolios where expires_at <= at_time;
  insert into public.holder_intelligence (mint, lease, lease_until)
    values (p_mint, new_lease, at_time + interval '59 seconds')
    on conflict (mint) do update set lease = new_lease, lease_until = excluded.lease_until,
      coin_attempts = 0, helius_attempts = 0, result = null, diagnostics = null;
  return jsonb_build_object('lease', new_lease);
end;
$$;

create function public.t48_reserve(p_mint text, p_lease uuid, p_provider text, p_daily integer) returns boolean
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
    if held.coin_attempts >= 100 or minute_used >= 200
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

create function public.t48_finish(p_mint text, p_lease uuid, p_result jsonb, p_diagnostics jsonb, p_final boolean) returns boolean
language plpgsql set search_path = '' as $$
begin
  update public.holder_intelligence set result = p_result, diagnostics = p_diagnostics,
    lease = case when p_final then null else lease end,
    lease_until = case when p_final then '-infinity' else lease_until end,
    expires_at = clock_timestamp() + case when p_result->>'status' = 'unavailable' then interval '5 minutes'
      else interval '30 minutes' end
    where mint = p_mint and lease = p_lease and lease_until > clock_timestamp();
  return found;
end;
$$;

revoke execute on function public.t48_read(text), public.t48_claim(text, boolean),
  public.t48_reserve(text, uuid, text, integer), public.t48_finish(text, uuid, jsonb, jsonb, boolean)
  from public, anon, authenticated;
grant execute on function public.t48_read(text), public.t48_claim(text, boolean),
  public.t48_reserve(text, uuid, text, integer), public.t48_finish(text, uuid, jsonb, jsonb, boolean) to service_role;

-- Use the verified launch proof even when Early Buyers membership is still incomplete.
create function public.t48_launch(p_mint text) returns bigint
language sql stable set search_path = '' as $$
  select coalesce(
    (select trading_start from public.early_buyers_evidence where mint = p_mint and methodology = 2),
    (select (proof->>'trading_start')::bigint from public.early_buyers_queue
      where mint = p_mint and methodology = 2 and proof_verified_at is not null
        and proof#>>'{provenance,commitment}' = 'finalized')
  )
$$;
revoke execute on function public.t48_launch(text) from public, anon, authenticated;
grant execute on function public.t48_launch(text) to service_role;

-- Bound the swap-cache read before parsing it in the worker. This view of the private cache never grants public access.
create function public.t48_swaps(p_mint text, p_from bigint, p_to bigint) returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object('minUsd', s.min_usd, 'from', s.from_ts,
    'to', s.to_ts, 'payload', s.payload) order by s.from_ts), '[]'::jsonb)
  from (select min_usd, from_ts, to_ts, payload from public.swap_cache_segments
    where mint = p_mint and expires_at > statement_timestamp() and to_ts >= p_from and from_ts <= p_to
      and min_usd <= 10 and row_count <= 1500 and bytes <= 192000
    order by from_ts, to_ts desc limit 4) s
$$;
revoke execute on function public.t48_swaps(text, bigint, bigint) from public, anon, authenticated;
grant execute on function public.t48_swaps(text, bigint, bigint) to service_role;

create function public.t48_portfolio_write(p_rows jsonb) returns void
language sql set search_path = '' as $$
  insert into public.holder_portfolios as cache (wallet, expires_at, portfolio)
  select wallet, expires_at, portfolio
  from jsonb_to_recordset(p_rows) as row(wallet text, expires_at timestamptz, portfolio jsonb)
  where expires_at > statement_timestamp() and expires_at <= statement_timestamp() + interval '60 minutes'
    and portfolio->>'complete' = 'true' and pg_column_size(portfolio) <= 65536
  order by wallet limit 30
  on conflict (wallet) do update set expires_at = excluded.expires_at, portfolio = excluded.portfolio
    where cache.expires_at < excluded.expires_at;
$$;
revoke execute on function public.t48_portfolio_write(jsonb) from public, anon, authenticated;
grant execute on function public.t48_portfolio_write(jsonb) to service_role;
