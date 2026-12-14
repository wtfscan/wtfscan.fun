-- TASK-045: final enrichment capacity and atomic snapshot capture. Additive; no data is rewritten.
--
-- The 8,192-byte enrichment limit predates timeline buckets. A dense 24H job (Minechy, 13,979 swaps) was rejected by
-- analysis_jobs_enrichment_check, so its final wallet results were never saved. Worst case, measured with
-- scripts/task045-fixtures.ts on PostgreSQL 17: 14,364 bytes (24 buckets x 5 stored groups x full-precision doubles,
-- every 15-wallet list full, every count at 99,999). That bound is not reachable (a wallet has one primary group).
-- 32,768 bytes leaves 2.28x headroom above it and stays a hard limit.

alter table public.analysis_jobs drop constraint analysis_jobs_enrichment_check;
alter table public.analysis_jobs add constraint analysis_jobs_enrichment_check
  check (enrichment is null or pg_column_size(enrichment) <= 32768);

-- A snapshot copies its job's columns, so every snapshot limit is at least its source's limit: a job row that is valid
-- can always be captured. Market comes from analysis_jobs.market (65,536); metadata wraps token_metadata_cache.data
-- (4,096) with two timestamps.
alter table public.analysis_snapshots drop constraint analysis_snapshots_enrichment_check;
alter table public.analysis_snapshots add constraint analysis_snapshots_enrichment_check
  check (enrichment is null or pg_column_size(enrichment) <= 32768);
alter table public.analysis_snapshots drop constraint analysis_snapshots_market_check;
alter table public.analysis_snapshots add constraint analysis_snapshots_market_check
  check (market is null or pg_column_size(market) <= 65536);
alter table public.analysis_snapshots drop constraint analysis_snapshots_metadata_check;
alter table public.analysis_snapshots add constraint analysis_snapshots_metadata_check
  check (metadata is null or pg_column_size(metadata) <= 8192);

-- TASK-041A indexing, unchanged except that a failed capture is no longer skipped silently: the final job state, its
-- snapshot and its Latest Scans row now commit together or not at all, and the caller receives the violated constraint.
create or replace function public.m6_index_recent() returns trigger
language plpgsql set search_path = '' as $$
declare
  token jsonb;
  chart jsonb := coalesce(nullif(new.market->'chart', 'null'::jsonb), new.initial->'chart');
  trade_coverage text := new.initial#>>'{result,coverage,trades}';
  saved uuid;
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
  saved := public.m8_capture(new);

  insert into public.recent_analyses (mint, "window", analyzed_at, name, symbol, image_url, valuation_kind, valuation_usd,
      change_percent, observed_volume_usd, summary, snapshot_id)
    values (new.mint, new."window", new.updated_at, left(token->>'name', 120), left(token->>'symbol', 50),
      left(token->>'imageUrl', 500),
      case when token#>>'{valuation,kind}' in ('market_cap', 'fdv') then token#>>'{valuation,kind}' end,
      case when jsonb_typeof(token#>'{valuation,usd}') = 'number' then (token#>>'{valuation,usd}')::double precision end,
      case when chart->>'coverage' = 'complete' and jsonb_typeof(chart->'changePercent') = 'number'
        then (chart->>'changePercent')::double precision end,
      public.m7_recent_volume(new), public.m7_recent_summary(new), saved)
  on conflict (mint) do update set "window" = excluded."window", analyzed_at = excluded.analyzed_at,
    name = coalesce(excluded.name, recent_analyses.name), symbol = coalesce(excluded.symbol, recent_analyses.symbol),
    image_url = coalesce(excluded.image_url, recent_analyses.image_url),
    valuation_kind = excluded.valuation_kind, valuation_usd = excluded.valuation_usd, change_percent = excluded.change_percent,
    observed_volume_usd = excluded.observed_volume_usd, summary = excluded.summary, snapshot_id = excluded.snapshot_id
  where excluded.analyzed_at > recent_analyses.analyzed_at;
  return null;
end;
$$;
