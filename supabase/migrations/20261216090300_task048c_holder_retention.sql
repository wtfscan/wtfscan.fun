-- Keep one completed aggregate while an active lease publishes its checkpoint.
alter table public.holder_intelligence
  add column retained_until timestamptz not null default '-infinity',
  add column retry_after timestamptz not null default '-infinity',
  add column checkpoint jsonb check (pg_column_size(checkpoint) <= 8192);

update public.holder_intelligence
  set retained_until = expires_at + interval '167 hours 30 minutes'
  where lease_until <= statement_timestamp() and result->>'status' = 'ready'
    and expires_at + interval '167 hours 30 minutes' > statement_timestamp();

create or replace function public.t48_read(p_mint text) returns jsonb
language sql stable set search_path = '' as $$
  select case
    when lease_until > statement_timestamp() and checkpoint->>'status' = 'ready'
      then checkpoint || jsonb_build_object('working', true)
    when retained_until > statement_timestamp() and result->>'status' = 'ready'
      then result
        || case when lease_until > statement_timestamp() or expires_at <= statement_timestamp()
             or retained_until - interval '167 hours 30 minutes' <= statement_timestamp()
             then '{"stale":true}'::jsonb else '{}'::jsonb end
        || case when lease_until > statement_timestamp()
             then '{"working":true}'::jsonb else '{}'::jsonb end
    when lease_until > statement_timestamp() then jsonb_build_object('status', 'loading')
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
  if held.retry_after > at_time or (held.result is not null and held.expires_at > at_time) then
    return public.t48_read(p_mint);
  end if;
  if p_validation and held.mint is not null then return jsonb_build_object('status', 'unavailable'); end if;
  if not p_validation then
    insert into public.api_budget_counters as counter (bucket, amount, expires_at)
      values (slot, 1, at_time + interval '2 minutes')
      on conflict (bucket) do update set amount = counter.amount + 1 where counter.amount < 12
      returning amount into used;
    if used is null then return jsonb_build_object('status', 'unavailable'); end if;
    delete from public.holder_intelligence
      where mint <> p_mint and expires_at <= at_time and retained_until <= at_time and lease_until <= at_time and retry_after <= at_time;
  end if;
  delete from public.holder_portfolios where expires_at <= at_time;
  insert into public.holder_intelligence (mint, lease, lease_until)
    values (p_mint, new_lease, at_time + interval '59 seconds')
    on conflict (mint) do update set lease = new_lease, lease_until = excluded.lease_until,
      coin_attempts = 0, helius_attempts = 0, retry_after = '-infinity', checkpoint = null, diagnostics = null,
      result = case when holder_intelligence.retained_until > at_time then holder_intelligence.result end;
  return jsonb_build_object('lease', new_lease);
end;
$$;

create or replace function public.t48_finish(p_mint text, p_lease uuid, p_result jsonb, p_diagnostics jsonb, p_final boolean) returns boolean
language plpgsql set search_path = '' as $$
declare
  at_time timestamptz := clock_timestamp();
  completed boolean := p_final and p_result->>'status' = 'ready';
begin
  update public.holder_intelligence set
    result = case when completed then p_result
      when p_final and retained_until <= at_time then p_result else result end,
    checkpoint = case when not p_final then p_result end,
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
