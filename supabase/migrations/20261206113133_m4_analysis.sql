alter table public.analysis_jobs drop constraint analysis_jobs_window_check;
alter table public.analysis_jobs add constraint analysis_jobs_window_check
  check ("window" in ('5M', '15M', '1H', '4H', '6H', '24H'));

-- The same lock and ledgers fence both preflight and detailed work.
create function public.m4_reserve_context(p_mint text, p_daily integer, p_validation integer)
returns boolean language plpgsql set search_path = '' as $$
declare
  context_bucket text := 'm4-context:' || p_mint;
  expires timestamptz;
begin
  if p_mint is null or p_mint !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
    or p_daily is null or p_daily <= 0 or p_daily > 6000
    or p_validation is null or p_validation < 0 or p_validation > 150 then return false; end if;
  perform pg_advisory_xact_lock(205005, 2);
  expires := clock_timestamp() + interval '60 seconds';
  if exists (select 1 from public.api_budget_counters where bucket = context_bucket
      and expires_at > clock_timestamp()) then return false; end if;
  if p_validation > 0 and coalesce((select amount from public.api_budget_counters
    where bucket = 'm2-validation'), 0) >= p_validation then return false; end if;
  if public.m3_budget('on-demand', p_daily, case when p_validation > 0 then 'm2-validation' end) <> 'ok'
    then return false; end if;
  insert into public.api_budget_counters as counter values (context_bucket, 1, expires)
    on conflict (bucket) do update set expires_at = excluded.expires_at;
  return true;
end;
$$;

revoke execute on function public.m4_reserve_context(text, integer, integer) from public, anon, authenticated;
grant execute on function public.m4_reserve_context(text, integer, integer) to service_role;
