-- TASK-042 closeout. Additive: a fenced preliminary swap preview for running jobs, and dataset scope in Latest Scans.

-- The newest-pages preview of a running long-window job. It is never the final dataset: it is only written while the
-- job is running with no initial snapshot under the caller's lease, carries its run number, and is not captured by
-- saved snapshots or Latest Scans.
alter table public.analysis_jobs add column preliminary jsonb
  check (preliminary is null or pg_column_size(preliminary) <= 65536);

create function public.t42_publish_preliminary(p_id uuid, p_run integer, p_snapshot jsonb)
returns boolean language plpgsql set search_path = '' as $$
begin
  update public.analysis_jobs set preliminary = jsonb_build_object('run', p_run, 'snapshot', p_snapshot),
    updated_at = clock_timestamp()
  where id = p_id and run_count = p_run and lease_until > clock_timestamp() and state = 'running' and initial is null;
  return found;
end;
$$;
revoke all on function public.t42_publish_preliminary(uuid, integer, jsonb) from public, anon, authenticated;
grant execute on function public.t42_publish_preliminary(uuid, integer, jsonb) to service_role;

-- Latest Scans keep the exact covered share and collection mode so sampled long windows stay scoped there too.
create or replace function public.m7_recent_summary(p_job public.analysis_jobs) returns jsonb
language sql immutable set search_path = '' as $$
  with source as (
    select p_job.initial->'result' as result,
      coalesce(nullif(p_job.market->'chart', 'null'::jsonb), p_job.initial->'chart') as chart
  ), sides as (
    select result, chart, (select jsonb_object_agg(side, jsonb_build_object(
        'trades', result#>array['activity', side, 'trades'],
        'volumeUsd', result#>array['activity', side, 'volumeUsd'],
        'uniqueWallets', result#>array['activity', side, 'uniqueWallets'],
        'unattributedUsd', result#>array['activity', side, 'unattributedUsd'],
        'concentration', result#>array['activity', side, 'concentration']))
      from unnest(array['buy', 'sell']) side) as activity
    from source
  )
  select case when result is null or jsonb_typeof(result->'totals') <> 'object' then null else jsonb_build_object(
    'version', 1,
    'state', p_job.state,
    'cutoff', to_jsonb(to_timestamp(p_job.cutoff)),
    'price', case when chart is null or chart = 'null'::jsonb then null
      else jsonb_build_object('changePercent', chart->'changePercent', 'coverage', chart->'coverage') end,
    'totals', jsonb_build_object('buyUsd', result#>'{totals,buyUsd}', 'sellUsd', result#>'{totals,sellUsd}',
      'measurableTrades', result#>'{totals,measurableTrades}'),
    'coverage', jsonb_build_object('trades', result#>'{coverage,trades}', 'observedTrades', result#>'{coverage,observedTrades}',
      'missingUsd', result#>'{coverage,missingUsd}', 'missingDirection', result#>'{coverage,missingDirection}',
      'excludedIdentityOrTime', result#>'{coverage,excludedIdentityOrTime}',
      'unattributedBuyUsd', result#>'{coverage,unattributedBuyUsd}', 'unattributedSellUsd', result#>'{coverage,unattributedSellUsd}')
      || jsonb_strip_nulls(jsonb_build_object('coveredShare', result#>'{coverage,coveredShare}', 'collection', result#>'{coverage,collection}')),
    'activity', activity || jsonb_build_object('imbalance', result#>'{activity,imbalance}'),
    'insight', jsonb_build_object('kind', result#>'{insight,kind}', 'side', result#>'{insight,side}', 'text', result#>'{insight,text}'),
    'enrichment', case when p_job.enrichment is null then null else
      p_job.enrichment - 'timelineGroups' - 'experiencedWallets'
        #- '{earlyBuyers,wallets}' #- '{whales,wallets}' #- '{freshWallets,wallets}' end
  ) end
  from sides;
$$;
