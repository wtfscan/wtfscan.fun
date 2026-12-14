-- Validate on access so a legacy Top 0 row cannot mask a cache miss.
create function public.t48e_usable(p_result jsonb) returns boolean
language sql immutable set search_path = '' as $$
  select case when p_result->>'status' = 'ready' and jsonb_typeof(p_result->'count') = 'number'
    then (p_result->>'count')::numeric between 1 and 30
      and trunc((p_result->>'count')::numeric) = (p_result->>'count')::numeric
    else false end
$$;
revoke execute on function public.t48e_usable(jsonb) from public, anon, authenticated;
grant execute on function public.t48e_usable(jsonb) to service_role;

create or replace function public.t48_read(p_mint text) returns jsonb
language sql stable set search_path = '' as $$
  select case
    when lease_until > statement_timestamp() and public.t48e_usable(checkpoint)
      then checkpoint || jsonb_build_object('working', true)
    when retained_until > statement_timestamp() and public.t48e_usable(result)
      then result
        || case when lease_until > statement_timestamp() or expires_at <= statement_timestamp()
             or retained_until - interval '167 hours 30 minutes' <= statement_timestamp()
             then '{"stale":true}'::jsonb else '{}'::jsonb end
        || case when lease_until > statement_timestamp()
             then '{"working":true}'::jsonb else '{}'::jsonb end
    when lease_until > statement_timestamp() then jsonb_build_object('status', 'loading')
    when retry_after > statement_timestamp()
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
  if held.retry_after > at_time or (public.t48e_usable(held.result) and held.expires_at > at_time) then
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
      coin_attempts = 0, helius_attempts = 0, retry_after = '-infinity', checkpoint = null, diagnostics = null,
      result = case when holder_intelligence.retained_until > at_time and public.t48e_usable(holder_intelligence.result)
        then holder_intelligence.result end,
      retained_until = case when public.t48e_usable(holder_intelligence.result) then holder_intelligence.retained_until
        else '-infinity'::timestamptz end;
  return jsonb_build_object('lease', new_lease);
end;
$$;

create or replace function public.t48_finish(p_mint text, p_lease uuid, p_result jsonb, p_diagnostics jsonb, p_final boolean) returns boolean
language plpgsql set search_path = '' as $$
declare
  at_time timestamptz := clock_timestamp();
  completed boolean := p_final and public.t48e_usable(p_result);
begin
  if p_result->>'status' = 'ready' and not public.t48e_usable(p_result) then
    p_result := '{"status":"unavailable","reason":"no_verified_eligible_holders"}'::jsonb;
  end if;
  update public.holder_intelligence set
    result = case when completed then p_result
      when p_final and retained_until <= at_time then p_result else result end,
    checkpoint = case when not p_final and public.t48e_usable(p_result) then p_result end,
    diagnostics = p_diagnostics,
    lease = case when p_final then null else lease end,
    lease_until = case when p_final then '-infinity' else lease_until end,
    expires_at = case when completed then at_time + interval '30 minutes'
      when p_final and retained_until <= at_time then at_time + interval '5 minutes' else expires_at end,
    retry_after = case when p_final and not completed then at_time + interval '5 minutes' else retry_after end,
    retained_until = case when completed then at_time + interval '168 hours' else retained_until end
    where mint = p_mint and lease = p_lease and lease_until > at_time;
  return found;
end;
$$;
