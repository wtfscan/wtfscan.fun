-- TASK-040: compact Latest Scans summaries and a 24-hour, recency-first Trending read.
-- Additive only: existing columns, functions (m6_recent, m3_feed), retention and eligibility stay as they were.

alter table public.recent_analyses
  add column observed_volume_usd double precision
    check (observed_volume_usd >= 0 and observed_volume_usd < 'Infinity'::double precision),
  add column summary jsonb check (summary is null or pg_column_size(summary) <= 6144);

-- Structured insight facts only: totals, coverage, per-side activity aggregates, price direction and cohort
-- flows. No timed swaps, wallet addresses or rankings are retained.
create function public.m7_recent_summary(p_job public.analysis_jobs) returns jsonb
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
      'unattributedBuyUsd', result#>'{coverage,unattributedBuyUsd}', 'unattributedSellUsd', result#>'{coverage,unattributedSellUsd}'),
    'activity', activity || jsonb_build_object('imbalance', result#>'{activity,imbalance}'),
    'insight', jsonb_build_object('kind', result#>'{insight,kind}', 'side', result#>'{insight,side}', 'text', result#>'{insight,text}'),
    'enrichment', case when p_job.enrichment is null then null else
      p_job.enrichment - 'timelineGroups' - 'experiencedWallets'
        #- '{earlyBuyers,wallets}' #- '{whales,wallets}' #- '{freshWallets,wallets}' end
  ) end
  from sides;
$$;

create function public.m7_recent_volume(p_job public.analysis_jobs) returns double precision
language sql immutable set search_path = '' as $$
  select case when jsonb_typeof(p_job.initial#>'{result,totals,buyUsd}') = 'number'
      and jsonb_typeof(p_job.initial#>'{result,totals,sellUsd}') = 'number'
    then (p_job.initial#>>'{result,totals,buyUsd}')::double precision + (p_job.initial#>>'{result,totals,sellUsd}')::double precision end;
$$;

-- Same eligibility and deduplication as TASK-034; it also records the summary and observed volume.
create or replace function public.m6_index_recent() returns trigger
language plpgsql set search_path = '' as $$
declare
  token jsonb;
  chart jsonb := coalesce(nullif(new.market->'chart', 'null'::jsonb), new.initial->'chart');
  trade_coverage text := new.initial#>>'{result,coverage,trades}';
begin
  if not new.public_analysis or new."window" not in ('5M', '15M', '1H', '4H', '24H')
    or new.state not in ('complete', 'partial') or old.state = new.state
    or trade_coverage is null or trade_coverage not in ('complete_indexed', 'partial')
    or (new.state = 'partial'
      and coalesce((new.initial#>>'{result,totals,measurableTrades}')::integer, 0) = 0
      and (chart->>'coverage' is distinct from 'complete' or chart->'changePercent' is null or chart->'changePercent' = 'null'::jsonb)) then
    return null;
  end if;
  select data into token from public.token_metadata_cache where mint = new.mint;

  insert into public.recent_analyses (mint, "window", analyzed_at, name, symbol, image_url, valuation_kind, valuation_usd,
      change_percent, observed_volume_usd, summary)
    values (new.mint, new."window", new.updated_at, left(token->>'name', 120), left(token->>'symbol', 50),
      left(token->>'imageUrl', 500),
      case when token#>>'{valuation,kind}' in ('market_cap', 'fdv') then token#>>'{valuation,kind}' end,
      case when jsonb_typeof(token#>'{valuation,usd}') = 'number' then (token#>>'{valuation,usd}')::double precision end,
      case when chart->>'coverage' = 'complete' and jsonb_typeof(chart->'changePercent') = 'number'
        then (chart->>'changePercent')::double precision end,
      public.m7_recent_volume(new), public.m7_recent_summary(new))
  on conflict (mint) do update set "window" = excluded."window", analyzed_at = excluded.analyzed_at,
    name = coalesce(excluded.name, recent_analyses.name), symbol = coalesce(excluded.symbol, recent_analyses.symbol),
    image_url = coalesce(excluded.image_url, recent_analyses.image_url),
    valuation_kind = excluded.valuation_kind, valuation_usd = excluded.valuation_usd, change_percent = excluded.change_percent,
    observed_volume_usd = excluded.observed_volume_usd, summary = excluded.summary
  where excluded.analyzed_at > recent_analyses.analyzed_at;
  return null;
end;
$$;

-- Backfill from retained jobs only: the exact job that produced each row. No provider calls.
update public.recent_analyses recent
  set observed_volume_usd = public.m7_recent_volume(job), summary = public.m7_recent_summary(job)
  from public.analysis_jobs job
  where job.mint = recent.mint and job."window" = recent."window" and job.updated_at = recent.analyzed_at
    and job.public_analysis and job.state in ('complete', 'partial') and recent.summary is null;

create function public.m7_recent(p_limit integer, p_before_at timestamptz, p_before_mint text)
returns table (mint text, "window" text, analyzed_at timestamptz, name text, symbol text, image_url text,
  valuation_kind text, valuation_usd double precision, change_percent double precision,
  observed_volume_usd double precision, summary jsonb)
language sql stable set search_path = '' as $$
  select mint, "window", analyzed_at, name, symbol, image_url, valuation_kind, valuation_usd, change_percent,
      observed_volume_usd, summary
    from public.recent_analyses
    where analyzed_at > statement_timestamp() - interval '7 days'
      and (p_before_at is null or (analyzed_at, mint) < (p_before_at, p_before_mint))
    order by analyzed_at desc, mint desc
    limit greatest(0, least(coalesce(p_limit, 0), 21));
$$;

-- Trending: events published in the last 24 hours, newest scanner hour first, then the existing score.
create function public.m7_feed(p_direction text, p_high bigint, p_hour bigint, p_score integer, p_id bigint, p_limit integer)
returns jsonb language sql stable set search_path = '' as $$
  with boundary as (
    select coalesce(p_high, (select max(id) from public.discovery_events), 0) as high
  ), ranked as (
    select id, score, event, floor(extract(epoch from published_at) / 3600)::bigint as hour
      from public.discovery_events, boundary
      where id <= high and (p_direction is null or direction = p_direction)
        and published_at >= statement_timestamp() - interval '24 hours'
  ), page as (
    select id, score, event, hour from ranked
      where p_id is null or (hour, score, id) < (p_hour, p_score, p_id)
      order by hour desc, score desc, id desc limit greatest(1, least(coalesce(p_limit, 21), 51))
  )
  select jsonb_build_object('high', boundary.high,
    'rows', coalesce((select jsonb_agg(to_jsonb(page) order by hour desc, score desc, id desc) from page), '[]'::jsonb))
  from boundary;
$$;

revoke execute on function public.m7_recent_summary(public.analysis_jobs), public.m7_recent_volume(public.analysis_jobs),
  public.m7_recent(integer, timestamptz, text), public.m7_feed(text, bigint, bigint, integer, bigint, integer)
  from public, anon, authenticated, service_role;
grant execute on function public.m7_recent_summary(public.analysis_jobs), public.m7_recent_volume(public.analysis_jobs),
  public.m7_recent(integer, timestamptz, text), public.m7_feed(text, bigint, bigint, integer, bigint, integer) to service_role;
