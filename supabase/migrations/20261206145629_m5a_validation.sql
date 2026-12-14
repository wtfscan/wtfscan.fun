-- The gate stores a one-time token digest, operating cap and expiry. No gate is open by default.
create function public.m5a_reserve(p_digest text, p_id uuid, p_run integer, p_mint text)
returns text language plpgsql set search_path = '' as $$
declare
  cap integer;
  job_attempts integer;
  context_bucket text;
  outcome text;
begin
  if p_digest is null or p_digest !~ '^[0-9a-f]{64}$' then return 'validation_closed'; end if;
  perform pg_advisory_xact_lock(205005, 2);
  select amount into cap from public.api_budget_counters
    where bucket = 'm5a-gate:' || p_digest and expires_at > clock_timestamp();
  if cap is null or cap < 1 or cap > 150 then return 'validation_closed'; end if;
  if coalesce((select amount from public.api_budget_counters where bucket = 'm5a-validation'), 0) >= cap
    then return 'validation_budget_exhausted'; end if;

  if p_id is not null and p_run is not null and p_mint is null then
    select attempts into job_attempts from public.analysis_jobs where id = p_id and run_count = p_run
      and lease_until > clock_timestamp() and state in ('running', 'initial-ready') for update;
    if not found then return 'lease_lost'; end if;
    if job_attempts >= 24 then return 'analysis_budget_exhausted'; end if;
  elsif p_id is null and p_run is null and p_mint ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$' then
    context_bucket := 'm5a-context:' || p_mint;
    if exists (select 1 from public.api_budget_counters where bucket = context_bucket
        and expires_at > clock_timestamp()) then return 'context_already_reserved'; end if;
  else
    return 'budget_unavailable';
  end if;

  outcome := public.m3_budget('operational', 1000);
  if outcome <> 'ok' then return outcome; end if;
  insert into public.api_budget_counters as counter values ('m5a-validation', 1, 'infinity')
    on conflict (bucket) do update set amount = counter.amount + 1;
  if p_id is not null then
    update public.analysis_jobs set attempts = attempts + 1 where id = p_id;
  else
    insert into public.api_budget_counters as counter values (context_bucket, 1, clock_timestamp() + interval '60 seconds')
      on conflict (bucket) do update set expires_at = excluded.expires_at;
  end if;
  return 'ok';
end;
$$;

revoke execute on function public.m5a_reserve(text, uuid, integer, text) from public, anon, authenticated;
grant execute on function public.m5a_reserve(text, uuid, integer, text) to service_role;
