-- TASK-046: high-coverage public analyses and a bounded persistent swap-history cache.

-- Explicitly requested public analyses may use up to 250 CoinGecko attempts; every other job keeps 100.
-- Daily (6,000), global (10,000) and per-minute (300) limits in m3_budget are unchanged.
alter table public.analysis_jobs drop constraint analysis_jobs_attempts_check;
alter table public.analysis_jobs add constraint analysis_jobs_attempts_check
  check (attempts >= 0 and attempts <= case when public_analysis then 250 else 100 end);

create or replace function public.m2_reserve(p_id uuid, p_run integer, p_daily integer, p_validation integer)
returns text language plpgsql set search_path = '' as $$
declare
  job public.analysis_jobs;
  reservation text;
begin
  if p_daily is null or p_daily < 0 or p_daily > 6000 or p_validation is null
    or p_validation < 0 or p_validation > 150 then return 'budget_unavailable'; end if;
  perform pg_advisory_xact_lock(205005, 2);
  select * into job from public.analysis_jobs where id = p_id and run_count = p_run
    and lease_until > clock_timestamp() and state in ('running', 'initial-ready') for update;
  if not found then return 'lease_lost'; end if;
  if job.attempts >= (case when job.public_analysis then 250 else 100 end) then return 'analysis_budget_exhausted'; end if;
  if p_validation > 0 and coalesce((select amount from public.api_budget_counters
    where bucket = 'm2-validation'), 0) >= p_validation then return 'validation_budget_exhausted'; end if;
  reservation := public.m3_budget('on-demand', p_daily, case when p_validation > 0 then 'm2-validation' end);
  if reservation <> 'ok' then return reservation; end if;
  update public.analysis_jobs set attempts = attempts + 1 where id = p_id;
  return 'ok';
end;
$$;

-- Segments: every indexed swap of at least min_usd inside [from_ts, to_ts] (inclusive whole seconds), as returned by
-- the provider. Private to the service role; never served to browsers.
create table public.swap_cache_segments (
  id bigint generated always as identity primary key,
  mint text not null check (mint ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'),
  min_usd numeric not null check (min_usd >= 0 and min_usd <= 1000000),
  from_ts bigint not null,
  to_ts bigint not null check (to_ts >= from_ts and to_ts - from_ts <= 604800),
  row_count integer not null check (row_count between 0 and 20000),
  bytes integer not null check (bytes between 0 and 4194304),
  payload jsonb not null,
  provenance jsonb not null check (pg_column_size(provenance) <= 1024),
  created_at timestamptz not null default clock_timestamp(),
  expires_at timestamptz not null
);
create index swap_cache_segments_lookup on public.swap_cache_segments (mint, to_ts, from_ts);
create index swap_cache_segments_age on public.swap_cache_segments (created_at);
alter table public.swap_cache_segments enable row level security;
revoke all on public.swap_cache_segments from public, anon, authenticated, service_role;

-- Capacity: total and per-mint byte ceilings (stored jsonb size). Changing them is a single update.
create table public.swap_cache_settings (
  singleton boolean primary key default true check (singleton),
  max_bytes bigint not null check (max_bytes between 0 and 134217728),
  max_mint_bytes bigint not null check (max_mint_bytes between 0 and 33554432),
  retention_seconds integer not null check (retention_seconds between 60 and 604800)
);
insert into public.swap_cache_settings values (true, 67108864, 16777216, 86400);
alter table public.swap_cache_settings enable row level security;
revoke all on public.swap_cache_settings from public, anon, authenticated, service_role;

create function public.t46_swap_read(p_mint text, p_from bigint, p_to bigint) returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object('minUsd', s.min_usd, 'from', s.from_ts, 'to', s.to_ts, 'payload', s.payload)
    order by s.from_ts), '[]'::jsonb)
  from public.swap_cache_segments s
  where s.mint = p_mint and s.expires_at > clock_timestamp() and s.to_ts >= p_from and s.from_ts <= p_to;
$$;

-- Appends one segment unless an existing one with an equal or lower threshold already covers its bounds, then evicts
-- expired rows and the oldest rows until the per-mint and total ceilings hold. One advisory lock serializes writers.
create function public.t46_swap_write(p_mint text, p_min numeric, p_from bigint, p_to bigint, p_rows integer,
  p_payload jsonb, p_provenance jsonb) returns text
language plpgsql security definer set search_path = '' as $$
declare
  settings public.swap_cache_settings;
  size integer := pg_column_size(p_payload);
  total bigint;
begin
  perform pg_advisory_xact_lock(205046, 1);
  select * into settings from public.swap_cache_settings where singleton;
  delete from public.swap_cache_segments where expires_at <= clock_timestamp();
  if size > settings.max_mint_bytes or size > 4194304 then return 'too_large'; end if;
  if exists (select 1 from public.swap_cache_segments s where s.mint = p_mint and s.min_usd <= p_min
    and s.from_ts <= p_from and s.to_ts >= p_to) then return 'covered'; end if;
  -- Segments this one supersedes (same bounds or narrower, equal or higher threshold) are removed.
  delete from public.swap_cache_segments s where s.mint = p_mint and s.min_usd >= p_min
    and s.from_ts >= p_from and s.to_ts <= p_to;
  insert into public.swap_cache_segments (mint, min_usd, from_ts, to_ts, row_count, bytes, payload, provenance, expires_at)
  values (p_mint, p_min, p_from, p_to, p_rows, size, p_payload, p_provenance,
    clock_timestamp() + make_interval(secs => settings.retention_seconds));
  loop
    select coalesce(sum(bytes), 0) into total from public.swap_cache_segments where mint = p_mint;
    exit when total <= settings.max_mint_bytes;
    delete from public.swap_cache_segments where id = (select id from public.swap_cache_segments where mint = p_mint
      order by created_at, id limit 1);
  end loop;
  loop
    select coalesce(sum(bytes), 0) into total from public.swap_cache_segments;
    exit when total <= settings.max_bytes;
    delete from public.swap_cache_segments where id = (select id from public.swap_cache_segments order by created_at, id limit 1);
  end loop;
  return 'ok';
end;
$$;

create function public.t46_swap_usage() returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('segments', count(*), 'bytes', coalesce(sum(bytes), 0), 'rows', coalesce(sum(row_count), 0),
    'mints', count(distinct mint), 'table_bytes', pg_total_relation_size('public.swap_cache_segments'))
  from public.swap_cache_segments;
$$;

revoke all on function public.t46_swap_read(text, bigint, bigint) from public, anon, authenticated;
revoke all on function public.t46_swap_write(text, numeric, bigint, bigint, integer, jsonb, jsonb) from public, anon, authenticated;
revoke all on function public.t46_swap_usage() from public, anon, authenticated;
grant execute on function public.t46_swap_read(text, bigint, bigint) to service_role;
grant execute on function public.t46_swap_write(text, numeric, bigint, bigint, integer, jsonb, jsonb) to service_role;
grant execute on function public.t46_swap_usage() to service_role;
