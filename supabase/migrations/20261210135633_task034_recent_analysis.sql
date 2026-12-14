alter table public.analysis_jobs add column public_analysis boolean not null default false;

create table public.recent_analyses (
  mint text primary key check (mint ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'),
  "window" text not null check ("window" in ('5M', '15M', '1H', '4H', '24H')),
  analyzed_at timestamptz not null,
  name text check (char_length(name) <= 120),
  symbol text check (char_length(symbol) <= 50),
  image_url text check (char_length(image_url) <= 500),
  valuation_kind text check (valuation_kind in ('market_cap', 'fdv')),
  valuation_usd double precision check (valuation_usd > 0 and valuation_usd < 'Infinity'::double precision),
  change_percent double precision check (change_percent > '-Infinity'::double precision and change_percent < 'Infinity'::double precision)
);
create index recent_analyses_order on public.recent_analyses (analyzed_at desc, mint);
alter table public.recent_analyses enable row level security;
revoke all on public.recent_analyses from public, anon, authenticated, service_role;
grant select, insert, update, delete on public.recent_analyses to service_role;

-- Only a freshly created job claimed through the public start route can enter the index.
create function public.m6_claim_public(p_mint text, p_window text) returns jsonb
language plpgsql set search_path = '' as $$
declare
  result jsonb := public.m2_claim(p_mint, p_window, null);
begin
  if result->>'claimed' = 'true' and result#>>'{job,run_count}' = '1' then
    update public.analysis_jobs set public_analysis = true where id = (result#>>'{job,id}')::uuid;
  end if;
  return result;
end;
$$;

create function public.m6_index_recent() returns trigger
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

  insert into public.recent_analyses (mint, "window", analyzed_at, name, symbol, image_url, valuation_kind, valuation_usd, change_percent)
    values (new.mint, new."window", new.updated_at, left(token->>'name', 120), left(token->>'symbol', 50),
      left(token->>'imageUrl', 500),
      case when token#>>'{valuation,kind}' in ('market_cap', 'fdv') then token#>>'{valuation,kind}' end,
      case when jsonb_typeof(token#>'{valuation,usd}') = 'number' then (token#>>'{valuation,usd}')::double precision end,
      case when chart->>'coverage' = 'complete' and jsonb_typeof(chart->'changePercent') = 'number'
        then (chart->>'changePercent')::double precision end)
  on conflict (mint) do update set "window" = excluded."window", analyzed_at = excluded.analyzed_at,
    name = coalesce(excluded.name, recent_analyses.name), symbol = coalesce(excluded.symbol, recent_analyses.symbol),
    image_url = coalesce(excluded.image_url, recent_analyses.image_url),
    valuation_kind = excluded.valuation_kind, valuation_usd = excluded.valuation_usd, change_percent = excluded.change_percent
  where excluded.analyzed_at > recent_analyses.analyzed_at;
  return null;
end;
$$;

create trigger m6_index_recent after update of state on public.analysis_jobs
  for each row when (new.public_analysis and old.state is distinct from new.state)
  execute function public.m6_index_recent();

create function public.m6_recent(p_limit integer)
returns table (mint text, "window" text, analyzed_at timestamptz, name text, symbol text, image_url text,
  valuation_kind text, valuation_usd double precision, change_percent double precision)
language sql stable set search_path = '' as $$
  select mint, "window", analyzed_at, name, symbol, image_url, valuation_kind, valuation_usd, change_percent
    from public.recent_analyses
    where analyzed_at > statement_timestamp() - interval '7 days'
    order by analyzed_at desc, mint
    limit greatest(0, least(coalesce(p_limit, 0), 10));
$$;

-- The same cleanup already runs on public Analysis starts and scheduled Scanner completion.
create or replace function public.m2_cleanup() returns void
language plpgsql set search_path = '' as $$
begin
  delete from public.analysis_jobs where created_at < statement_timestamp() - interval '2 hours';
  delete from public.token_metadata_cache where expires_at <= statement_timestamp();
  delete from public.wallet_evidence_cache where expires_at <= statement_timestamp();
  delete from public.api_budget_counters where expires_at <= statement_timestamp();
  delete from public.whale_snapshot_cache
    where expires_at <= statement_timestamp() and lease_until <= statement_timestamp();
  delete from public.recent_analyses where analyzed_at <= statement_timestamp() - interval '7 days';
end;
$$;

create function public.m6_cached_images(p_mints text[])
returns table (mint text, image_url text)
language sql stable set search_path = '' as $$
  select cache.mint, cache.data->>'imageUrl' from public.token_metadata_cache cache
    where cardinality(p_mints) <= 50 and cache.mint = any(p_mints)
    and cache.data->>'imageUrl' is not null;
$$;

revoke execute on function public.m6_claim_public(text, text), public.m6_index_recent(),
  public.m6_recent(integer), public.m6_cached_images(text[]) from public, anon, authenticated, service_role;
grant execute on function public.m6_claim_public(text, text), public.m6_index_recent(),
  public.m6_recent(integer), public.m6_cached_images(text[]) to service_role;
