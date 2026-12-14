-- TASK-047. Latest Scans summaries keep Volume Maker facts but never the ranked wallet addresses. Same function
-- as TASK-042 otherwise; existing rows are untouched.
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
        #- '{earlyBuyers,wallets}' #- '{whales,wallets}' #- '{freshWallets,wallets}' #- '{volumeMakers,wallets}' end
  ) end
  from sides;
$$;
