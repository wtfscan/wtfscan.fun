-- TASK-041A: immutable, versioned presentation snapshots of completed public analyses and Trending events.
-- Additive: existing tables, functions and retention are unchanged except where replaced below.

create table public.analysis_snapshots (
  id uuid primary key default gen_random_uuid(),
  version smallint not null default 1,
  source text not null check (source in ('analysis', 'discovery')),
  mint text not null check (mint ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'),
  "window" text not null check ("window" in ('5M', '15M', '1H', '4H', '24H')),
  cutoff bigint not null,
  state text not null check (state in ('complete', 'partial')),
  issue text check (char_length(issue) <= 80),
  created_at timestamptz not null default statement_timestamp(),
  expires_at timestamptz not null default statement_timestamp() + interval '7 days',
  -- The analysis job's own presentation data: final chart candles, timeline buckets, aggregates and Top Wallets.
  initial jsonb not null check (pg_column_size(initial) <= 65536),
  market jsonb check (market is null or pg_column_size(market) <= 16384),
  enrichment jsonb check (enrichment is null or pg_column_size(enrichment) <= 8192),
  metadata jsonb check (metadata is null or pg_column_size(metadata) <= 4096),
  event_id bigint
);
create index analysis_snapshots_expiry on public.analysis_snapshots (expires_at);
create index analysis_snapshots_created on public.analysis_snapshots (created_at desc);
alter table public.analysis_snapshots enable row level security;
revoke all on public.analysis_snapshots from public, anon, authenticated, service_role;
grant select, insert, delete on public.analysis_snapshots to service_role;

-- Snapshots never change once written.
create function public.m8_snapshot_immutable() returns trigger
language plpgsql set search_path = '' as $$
begin
  raise exception 'analysis snapshots are immutable';
end;
$$;
create trigger m8_snapshot_immutable before update on public.analysis_snapshots
  for each row execute function public.m8_snapshot_immutable();

alter table public.recent_analyses add column snapshot_id uuid;
alter table public.discovery_events add column snapshot_id uuid;
-- The scanner links each new event to its snapshot once; no other event column becomes writable.
grant update (snapshot_id) on public.discovery_events to service_role;

-- Market metadata as it was at the snapshot, without provider-internal fields.
create function public.m8_snapshot_metadata(p_mint text) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object('data', data - 'rolling' - 'marketChanges' - 'launchHint',
      'fetched_at', fetched_at, 'expires_at', expires_at)
    from public.token_metadata_cache where mint = p_mint;
$$;

create function public.m8_capture(p_job public.analysis_jobs) returns uuid
language sql set search_path = '' as $$
  insert into public.analysis_snapshots (source, mint, "window", cutoff, state, issue, initial, market, enrichment, metadata)
    select 'analysis', p_job.mint, p_job."window", p_job.cutoff, p_job.state, left(p_job.issue, 80),
      p_job.initial, p_job.market, p_job.enrichment, public.m8_snapshot_metadata(p_job.mint)
    where p_job.initial is not null and p_job.state in ('complete', 'partial')
  returning id;
$$;

-- TASK-040 indexing, plus an immutable snapshot whose id the Latest Scans row links to.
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
  begin
    saved := public.m8_capture(new);
  exception when check_violation then
    saved := null; -- An oversized snapshot is skipped; the Latest Scans row is still recorded.
  end;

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

-- Scanner evidence already collected for a published event: the swap sample's aggregates and buckets and the
-- confirmation candles. No wallet classification was run, so enrichment stays null.
create function public.m8_publish_event_snapshot(p_lease uuid, p_event bigint, p_initial jsonb, p_metadata jsonb)
returns uuid language plpgsql set search_path = '' as $$
declare
  saved uuid;
  target public.discovery_events;
begin
  select * into target from public.discovery_events where id = p_event and snapshot_id is null;
  if target.id is null or not public.m3_active(p_lease)
    or p_initial is null or jsonb_typeof(p_initial->'result') <> 'object' then
    return null;
  end if;
  insert into public.analysis_snapshots (source, mint, "window", cutoff, state, issue, initial, metadata, event_id)
    values ('discovery', target.mint, target.event->>'window', target.window_end, 'partial', 'wallet_groups_not_classified',
      p_initial, p_metadata, target.id)
    returning id into saved;
  update public.discovery_events set snapshot_id = saved where id = target.id;
  return saved;
end;
$$;

create function public.m8_snapshot(p_id uuid) returns jsonb
language sql stable set search_path = '' as $$
  select to_jsonb(snapshot) from public.analysis_snapshots snapshot
    where id = p_id and expires_at > statement_timestamp();
$$;

-- Latest Scans with the snapshot link (m7_recent stays for rollback).
create function public.m8_recent(p_limit integer, p_before_at timestamptz, p_before_mint text)
returns table (mint text, "window" text, analyzed_at timestamptz, name text, symbol text, image_url text,
  valuation_kind text, valuation_usd double precision, change_percent double precision,
  observed_volume_usd double precision, summary jsonb, snapshot_id uuid)
language sql stable set search_path = '' as $$
  select recent.mint, recent."window", recent.analyzed_at, recent.name, recent.symbol, recent.image_url, recent.valuation_kind,
      recent.valuation_usd, recent.change_percent, recent.observed_volume_usd, recent.summary,
      case when exists (select 1 from public.analysis_snapshots s where s.id = recent.snapshot_id and s.expires_at > statement_timestamp())
        then recent.snapshot_id end
    from public.recent_analyses recent
    where recent.analyzed_at > statement_timestamp() - interval '7 days'
      and (p_before_at is null or (recent.analyzed_at, recent.mint) < (p_before_at, p_before_mint))
    order by recent.analyzed_at desc, recent.mint desc
    limit greatest(0, least(coalesce(p_limit, 0), 21));
$$;

-- Same Trending read as TASK-040, with each event's snapshot link.
create or replace function public.m7_feed(p_direction text, p_high bigint, p_hour bigint, p_score integer, p_id bigint, p_limit integer)
returns jsonb language sql stable set search_path = '' as $$
  with boundary as (
    select coalesce(p_high, (select max(id) from public.discovery_events), 0) as high
  ), ranked as (
    select id, score, event, snapshot_id, floor(extract(epoch from published_at) / 3600)::bigint as hour
      from public.discovery_events, boundary
      where id <= high and (p_direction is null or direction = p_direction)
        and published_at >= statement_timestamp() - interval '24 hours'
  ), page as (
    select id, score, event, hour, snapshot_id from ranked
      where p_id is null or (hour, score, id) < (p_hour, p_score, p_id)
      order by hour desc, score desc, id desc limit greatest(1, least(coalesce(p_limit, 21), 51))
  )
  select jsonb_build_object('high', boundary.high,
    'rows', coalesce((select jsonb_agg(to_jsonb(page) order by hour desc, score desc, id desc) from page), '[]'::jsonb))
  from boundary;
$$;

-- Bounded storage: seven days, and at most 5,000 snapshots (oldest removed first).
create or replace function public.m2_cleanup() returns void
language plpgsql set search_path = '' as $$
begin
  delete from public.analysis_jobs where created_at < statement_timestamp() - interval '2 hours';
  delete from public.token_metadata_cache where expires_at <= statement_timestamp();
  delete from public.wallet_evidence_cache where expires_at <= statement_timestamp();
  delete from public.api_budget_counters where expires_at <= statement_timestamp();
  delete from public.whale_snapshot_cache
    where expires_at <= statement_timestamp() and lease_until <= statement_timestamp();
  delete from public.early_buyers_queue
    where started_at is null and status <> 'invalidated'
      and hint <= extract(epoch from statement_timestamp()) - public.m7_horizon(methodology, on_demand);
  delete from public.recent_analyses where analyzed_at <= statement_timestamp() - interval '7 days';
  delete from public.fresh_wallet_evidence
    where expires_at <= statement_timestamp() and lease_until <= statement_timestamp();
  delete from public.analysis_snapshots where expires_at <= statement_timestamp();
  delete from public.analysis_snapshots where id in (
    select id from public.analysis_snapshots order by created_at desc, id offset 5000);
end;
$$;

-- Backfill from jobs still retained, without provider requests: the exact job behind each Latest Scans row, and
-- any public job at an event's exact mint, window and cutoff.
do $$
declare
  job public.analysis_jobs;
  target bigint;
  saved uuid;
begin
  for job in select j.* from public.recent_analyses recent
      join public.analysis_jobs j on j.mint = recent.mint and j."window" = recent."window"
        and j.updated_at = recent.analyzed_at and j.public_analysis and j.state in ('complete', 'partial')
      where recent.snapshot_id is null loop
    saved := public.m8_capture(job);
    update public.recent_analyses set snapshot_id = saved where mint = job.mint and snapshot_id is null;
  end loop;
  for target in select event.id from public.discovery_events event where event.snapshot_id is null loop
    select j.* into job from public.discovery_events event join public.analysis_jobs j on j.mint = event.mint
      and j."window" = event.event->>'window' and j.cutoff = event.window_end and j.state in ('complete', 'partial')
      and j.initial is not null
      where event.id = target order by j.updated_at desc limit 1;
    continue when not found;
    saved := public.m8_capture(job);
    update public.discovery_events set snapshot_id = saved where id = target;
  end loop;
end;
$$;

revoke execute on function public.m8_snapshot_metadata(text), public.m8_capture(public.analysis_jobs),
  public.m8_publish_event_snapshot(uuid, bigint, jsonb, jsonb), public.m8_snapshot(uuid),
  public.m8_recent(integer, timestamptz, text), public.m8_snapshot_immutable() from public, anon, authenticated, service_role;
grant execute on function public.m8_snapshot_metadata(text), public.m8_capture(public.analysis_jobs),
  public.m8_publish_event_snapshot(uuid, bigint, jsonb, jsonb), public.m8_snapshot(uuid),
  public.m8_recent(integer, timestamptz, text) to service_role;
