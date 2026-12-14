alter table public.analysis_jobs add column market jsonb
  check (market is null or (jsonb_typeof(market) = 'object' and pg_column_size(market) <= 65536));
alter table public.scanner_state add column candidates jsonb not null default '[]'
  check (jsonb_typeof(candidates) = 'array' and jsonb_array_length(candidates) <= 240);

-- Market data belongs to the immutable cutoff of this job. Replacement workers
-- may fill a missing snapshot while holding the current lease.
create function public.m5c_publish_market(p_id uuid, p_run integer, p_market jsonb)
returns boolean language plpgsql set search_path = '' as $$
begin
  update public.analysis_jobs set market = p_market, updated_at = clock_timestamp()
  where id = p_id and run_count = p_run and lease_until > clock_timestamp()
    and state in ('running', 'initial-ready') and market is null;
  return found;
end;
$$;

-- Reuse the existing watch replacement and gate checks in the same transaction.
create function public.m5c_save_watch(p_lease uuid, p_watch jsonb, p_candidates jsonb)
returns boolean language plpgsql set search_path = '' as $$
begin
  if not public.m3_save_watch(p_lease, p_watch) then return false; end if;
  update public.scanner_state set candidates = p_candidates where singleton;
  return true;
end;
$$;

revoke all on function public.m5c_publish_market(uuid, integer, jsonb),
  public.m5c_save_watch(uuid, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.m5c_publish_market(uuid, integer, jsonb),
  public.m5c_save_watch(uuid, jsonb, jsonb) to service_role;
