import { activityDefaults, explainActivity, withCoverageWarning } from '../_shared/activity.ts';
import { createFlowEngine } from '../_shared/capital-flow.ts';
import { client, type Get } from '../_shared/coingecko.ts';
import { launchHint, methodology, type LaunchHint } from '../_shared/early-buyers-candidates.ts';
import { network } from '../_shared/discovery.ts';
import { iso, windows } from '../_shared/trades.ts';
import { bucketSeconds } from '../_shared/timeline.ts';
import { present } from '../_shared/present.ts';
import { chartFromCandles } from '../analysis/market.ts';
import type { scannerDatabase } from '../_shared/scanner-db.ts';
import type { InitialSnapshot } from '../analysis/service.ts';
import {
  composition, confirmedEvents, defaults, discoverAll, marketRows, refreshAddresses,
  recordSightings, rotateWatch, shortlist, stage, watchMetrics, type CandidateSightings, type Direction, type Recent, type Rules, type Watch, type Window,
} from './market.ts';

type DB = ReturnType<typeof scannerDatabase>;
type Claim = { status: 'disabled' | 'busy' | 'cadence' }
  | { status: 'claimed'; lease: string; cutoff: number; rotation: number };
type Analysis = InitialSnapshot['result'];
type Cached = { initial: InitialSnapshot; initial_at: string; fresh_until: string };
type Anomaly = ReturnType<typeof confirmedEvents>[number];
type RequestKind = 'market' | 'confirmation' | 'analysis';

export function scannerSettings(env: (key: string) => string | undefined) {
  const rules = { ...defaults };
  for (const [key, name, min, max] of [
    ['change5', 'CHANGE_5M', 1, 1000], ['change15', 'CHANGE_15M', 1, 1000], ['multiple', 'VOLUME_MULTIPLE', 1.1, 50],
    ['liquidity', 'MIN_LIQUIDITY', defaults.liquidity, 1e9], ['trades', 'MIN_TRADES', defaults.trades, 10_000], ['cooldown', 'COOLDOWN_SECONDS', 60, 3600],
  ] as const) {
    const raw = env('WTFSCAN_SCANNER_' + name);
    if (raw === undefined) continue;
    const value = Number(raw);
    if (!Number.isFinite(value) || value < min || value > max ||
      ((key === 'cooldown' || key === 'trades') && !Number.isSafeInteger(value))) throw new Error('invalid_scanner_configuration');
    rules[key] = value;
  }
  return { key: env('COINGECKO_API_KEY') ?? '', secret: env('WTFSCAN_SCANNER_TOKEN') ?? '', rules,
    automaticEarlyBuyers: env('WTFSCAN_AUTOMATIC_EARLY_BUYERS') === 'true' };
}
type Config = ReturnType<typeof scannerSettings>;

async function cachedResult(db: DB, mint: string, window: Window, cutoff: number) {
  const rows = await db.read<Cached[]>('analysis_jobs', new URLSearchParams({
    mint: 'eq.' + mint, window: 'eq.' + window, cutoff: 'eq.' + cutoff,
    fresh_until: 'gt.' + new Date().toISOString(), 'initial->result->coverage->>trades': 'eq.complete_indexed',
    select: 'initial:initial,initial_at,fresh_until', order: 'created_at.desc', limit: '1',
  }));
  return rows[0];
}

export function evidence(result: Pick<Analysis, 'activity' | 'coverage' | 'totals'> | null, direction: Direction,
  checkedAt: string, freshUntil: string, cached = false) {
  if (!result || result.coverage.trades === 'unavailable') {
    return { status: 'unavailable', insight: null, coverage: 'unavailable', checkedAt, freshUntil: null, latestTradeAt: null } as const;
  }
  const coverage = result.coverage.trades;
  const side = direction === 'pumping' ? 'buy' : direction === 'dumping' ? 'sell' : undefined;
  const insight = explainActivity(result.activity, activityDefaults, coverage, side);
  return {
    status: coverage === 'partial' ? 'partial' : 'ready', insight: withCoverageWarning(insight.text, coverage),
    coverage, checkedAt, freshUntil, latestTradeAt: result.coverage.latest, cached,
    observedTrades: result.coverage.observedTrades, measurableTrades: result.totals.measurableTrades,
    requested: result.coverage.requested, termination: result.coverage.termination,
  } as const;
}

const unixNow = () => Math.floor(Date.now() / 1000);

function authorized(secret: string, supplied: string | null) {
  if (!/^[a-f0-9]{64}$/.test(secret) || supplied?.length !== secret.length) return false;
  let difference = 0;
  for (let i = 0; i < secret.length; i++) difference |= secret.charCodeAt(i) ^ supplied.charCodeAt(i);
  return difference === 0;
}

async function tick(config: Config, db: DB, lease: Extract<Claim, { status: 'claimed' }>, request: typeof fetch,
  background?: (task: Promise<unknown>) => void) {
  const started = performance.now();
  const deadline = lease.cutoff * 1000 + 38_000;
  let issue: string | null = null;
  let attempts = 0;
  const attemptsByKind = { market: 0, confirmation: 0, analysis: 0 };
  let confirmed = 0;
  let eventId: number | null = null;
  let screening = 0;
  let source: { name: string; page: number; found: number }[] | null = null;
  let watch: Watch[] | undefined;
  let capture: { rows: Watch[]; watched: Watch[]; observedAt: number } | undefined;
  let metrics: ReturnType<typeof watchMetrics> | null = null;

  const timedRequest: typeof fetch = async (input, init) => {
    const reply = await request(input, {
      ...init, signal: AbortSignal.any([init?.signal ?? AbortSignal.timeout(7_000),
        AbortSignal.timeout(Math.max(1, Math.min(7_000, deadline - Date.now())))]),
    });
    if (reply.status === 429) await db.rpc('m6_note_rate_limit', { p_source: 'scanner' }).catch(() => {});
    const ageHeader = reply.headers.get('age');
    if (ageHeader && Number(ageHeader) > 90) {
      await reply.body?.cancel();
      return new Response(null, { status: 503 });
    }
    return reply;
  };

  async function reserve(kind: RequestKind) {
    if (issue?.endsWith('budget_exhausted') || issue === 'budget_unavailable' || issue === 'lease_lost') return false;
    if (Date.now() + 250 >= deadline) { issue = 'runtime_limit'; return false; }
    try {
      const outcome = await db.rpc<string>('m3_reserve', { p_lease: lease.lease, p_kind: kind });
      if (outcome !== 'ok') { issue = outcome; return false; }
      attempts++;
      attemptsByKind[kind]++;
      return true;
    } catch {
      issue = 'budget_unavailable';
      return false;
    }
  }

  function one(kind: RequestKind): Get {
    return async (...args) => {
      const api = client(config.key, 0, () => reserve(kind), timedRequest,
        { maxAttempts: 1, spacingMs: 0, maxRetryDelayMs: 0 });
      const body = await api.get(...args);
      if (!body && !issue) {
        const { attempts: performed, stop } = api.report();
        issue = stop === 'authentication' ? 'provider_authentication'
          : performed[0]?.status === 429 ? 'provider_rate_limited'
          : performed[0]?.status === null ? 'provider_timeout' : 'provider_unavailable';
      }
      return body;
    };
  }

  // Returns the event's evidence summary and, when a swap sample exists, the presentation snapshot built only from
  // data this run already holds: the sample's aggregates and buckets and the confirmation candles. No wallet
  // classification runs here, so the snapshot never carries cohort data.
  async function analyze(mint: string, anomaly: Anomaly, candles: Awaited<ReturnType<Get>>, pool: string)
    : Promise<{ summary: ReturnType<typeof evidence>; snapshot: InitialSnapshot | null }> {
    const now = () => new Date().toISOString();
    const cached = await cachedResult(db, mint, anomaly.window, anomaly.end).catch(() => undefined);
    if (cached) {
      return { summary: evidence(cached.initial.result, anomaly.direction, cached.initial_at, cached.fresh_until, true),
        snapshot: cached.initial };
    }
    if (Date.now() >= deadline) return { summary: evidence(null, anomaly.direction, now(), now()), snapshot: null };
    const engine = createFlowEngine({
      apiKey: config.key, recordAttempt: () => reserve('analysis'), request: timedRequest,
      limits: { tradePages: 2, hardRequests: 2 }, skipHolderLookup: true, maxRetryDelayMs: 1000,
    });
    try {
      const { initial, requestReport, datasetId, timeline } = await engine.begin({ mint, window: anomaly.window, asOf: anomaly.end });
      if (initial.coverage.trades === 'unavailable') {
        issue ??= requestReport().stop ?? 'trade_data_unavailable';
      }
      const summary = evidence(initial, anomaly.direction, now(), new Date((anomaly.end + 120) * 1000).toISOString());
      try {
        // One-minute confirmation candles only fit windows drawn with one-minute candles.
        const chart = windows[anomaly.window] < 3600 ? chartFromCandles(candles, { window: anomaly.window, cutoff: anomaly.end }, pool) : null;
        return { summary, snapshot: { result: present(initial, chart), chart, datasetId: await datasetId(),
          timeline: { bucketSeconds: bucketSeconds[anomaly.window], all: timeline().all } } };
      } catch {
        return { summary, snapshot: null };
      }
    } catch {
      issue ??= 'analysis_unavailable';
      return { summary: evidence(null, anomaly.direction, now(), now()), snapshot: null };
    }
  }

  try {
    if (!config.key) throw new Error('provider_unconfigured');
    const [previous, recent, state] = await Promise.all([
      db.read<Watch[]>('scanner_watch', new URLSearchParams({ order: 'discovered_at.desc,mint', limit: '100' })),
      db.rpc<Recent[]>('m3_recent'),
      db.read<{ candidates: CandidateSightings }[]>('scanner_state', new URLSearchParams({ select: 'candidates' })),
    ]);
    const discoveries = await discoverAll(one('market'));
    const discoveredAt = unixNow();
    const perSource = discoveries.map((discovery) => ({ discovery, rows: marketRows(discovery.body, discoveredAt) }));
    source = perSource.map(({ discovery, rows }) => ({ name: discovery.source, page: discovery.page, found: rows.length }));
    if (perSource.some(({ discovery }) => !Array.isArray(discovery.body?.data))) issue ??= 'discovery_data_unavailable';
    const discovered = [...new Map(perSource.flatMap(({ rows }) => rows).map((row) => [row.pool.address, row])).values()];

    const previousSightings = state[0]?.candidates ?? [];
    const addresses = refreshAddresses(previous, discovered, config.rules, previousSightings, unixNow());
    const batches = [addresses.slice(0, 50), addresses.slice(50)].filter((batch) => batch.length);
    const refreshed = (await Promise.all(batches.map(async (batch) => {
      const result = await one('market')('watch_pool_batch', network + '/pools/multi/' + batch.join(','),
        { include: 'base_token,quote_token,dex' });
      if (!Array.isArray(result?.data)) issue ??= 'batch_data_unavailable';
      return marketRows(result, unixNow());
    }))).flat();
    const observedAt = unixNow();
    const sightings = recordSightings(previousSightings, discovered, observedAt, refreshed, addresses, config.rules);
    watch = rotateWatch(previous, discovered, refreshed, observedAt, config.rules, sightings);
    if (!await db.rpc<boolean>('m5c_save_watch', { p_lease: lease.lease, p_watch: watch, p_candidates: sightings })) {
      throw new Error('lease_lost');
    }
    metrics = watchMetrics(previous, watch, sightings, unixNow());

    if (config.automaticEarlyBuyers && background) capture = {
      rows: [...discovered, ...refreshed, ...previous], watched: watch, observedAt,
    };
    const current = new Set([...discovered, ...refreshed].map(({ pool }) => pool.address));
    const candidates = shortlist(watch.filter(({ pool }) => current.has(pool.address)), recent, observedAt, config.rules);
    screening = candidates.length;
    // Hourly snapshots confirm the two strongest current candidates within the six-evidence tick cap.
    for (const candidate of candidates.slice(0, 2).map(({ row }) => row)) {
      if (issue?.endsWith('budget_exhausted') || issue === 'runtime_limit' || issue === 'lease_lost') break;
      const end = Math.floor((observedAt - 15) / 60) * 60;
      const candles = await one('confirmation')('confirmation_candles', network + '/pools/' + candidate.pool.address + '/ohlcv/minute', {
        aggregate: 1, before_timestamp: end - 1, limit: 30, currency: 'usd', token: candidate.mint, include_empty_intervals: true,
      });
      const signals = confirmedEvents(candidate, candles, end, observedAt, config.rules);
      confirmed += signals.length;
      const anomaly = signals.find((signal) => !recent.some((event) =>
        event.mint === candidate.mint && event.direction === signal.direction && event.window_end > end - config.rules.cooldown));
      if (anomaly) {
        const { mint, pool } = candidate;
        const { summary: analysis, snapshot } = await analyze(mint, anomaly, candles, pool.address);
        const quality = analysis.status === 'ready' && analysis.measurableTrades > 0 ? 1.2
          : analysis.status === 'partial' && analysis.measurableTrades > 0 ? 1.05 : 1;
        const freshness = 1 - Math.min(90, observedAt - end) / 900;
        // Newer closes earn 16 points per minute, preserving order across paginated reads.
        const score = Math.floor(end / 60) * 16 + Math.round(1000 * Math.min(100, anomaly.strength) * freshness * quality
          + 75 * Math.log10(1 + anomaly.volume) + 50 * Math.log10(1 + (pool.liquidityUsd ?? 0)));
        const published = (await db.rpc<number | null>('m3_publish', {
          p_lease: lease.lease, p_mint: mint, p_direction: anomaly.direction, p_end: end,
          p_cooldown: config.rules.cooldown, p_score: score,
          p_event: {
            token: { mint, name: pool.name, symbol: pool.symbol, imageUrl: pool.imageUrl, category: stage(pool, observedAt),
              valuation: pool.valuation ?? null, launchpad: pool.launchpad ?? null },
            pool: { address: pool.address, dex: pool.dex, orientation: pool.orientation, base: pool.base, quote: pool.quote,
              curve: pool.curvePool, migrationDestination: pool.launch.destination, graduatedAt: iso(pool.launch.completedAt) },
            direction: anomaly.direction, window: anomaly.window, timestamp: iso(end),
            price: { currency: 'usd', changePercent: anomaly.change, from: iso(anomaly.from), to: iso(end) },
            liquidityUsd: pool.liquidityUsd, observedVolumeUsd: anomaly.volume, precedingVolumeUsd: anomaly.baseline,
            volumeMultiple: anomaly.multiple, triggers: { price: anomaly.price, volume: anomaly.volumeAnomaly },
            rollingPoolTradeCount: anomaly.trades, marketObservedAt: iso(pool.observedAt), analysis,
          },
        }));
        eventId = published ?? eventId;
        if (published != null && snapshot) {
          // Event-time market metadata from this run, never a later quote.
          const metadata = { fetched_at: iso(pool.observedAt), expires_at: iso(pool.observedAt), data: {
            name: pool.name, symbol: pool.symbol, imageUrl: pool.imageUrl, pool: pool.address,
            valuation: pool.valuation ?? null, liquidityUsd: pool.liquidityUsd, launchpad: pool.launchpad ?? null,
            poolCreatedAt: iso(pool.createdAt) } };
          await db.rpc('m8_publish_event_snapshot', { p_lease: lease.lease, p_event: published, p_initial: snapshot, p_metadata: metadata })
            .catch(() => undefined); // The event stays published; its page then shows retained aggregates only.
        }
      }
    }
  } catch (error) {
    const known = ['provider_unconfigured', 'lease_lost', 'database_unavailable'];
    if (issue === null) issue = error instanceof Error && known.includes(error.message) ? error.message : 'scanner_failed';
  }
  const status = issue ?? 'complete';
  try {
    if (!await db.rpc<boolean>('m3_finish', { p_lease: lease.lease, p_status: status })) issue ??= 'lease_lost';
  } catch {
    issue ??= 'database_unavailable';
  }
  if (capture && background) {
    const { rows, watched, observedAt } = capture;
    background(Promise.resolve().then(() => {
      const active = new Map(watched.map((entry) => [entry.mint, entry.pool.address]));
      const candidates = new Map<string, LaunchHint>();
      for (const { mint, pool } of rows) {
        const selected = active.get(mint);
        if (!selected || (selected !== pool.address && selected !== pool.launch.destination)) continue;
        const hint = launchHint(mint, pool, observedAt);
        if (hint && !candidates.has(mint)) candidates.set(mint, hint);
      }
      const items = [...candidates.values()].sort((a, b) => b.priority - a.priority).slice(0, 12);
      return items.length ? db.rpc('m5d1b_enqueue', { p_method: methodology, p_on_demand: false, p_items: items }) : null;
    }).catch(() => {}));
  }
  return {
    status: issue ?? status, attempts, attemptsByKind, source, watchSize: watch?.length ?? null,
    admission: metrics?.admission ?? null, refreshAgeSeconds: metrics?.refreshAgeSeconds ?? null,
    categories: watch ? composition(watch, unixNow()) : null, screening, confirmed, eventId,
    elapsedMs: Math.round(performance.now() - started),
  };
}

export function scannerHandler(config: Config, db: DB, request: typeof fetch = fetch,
  background?: (task: Promise<unknown>) => void) {
  const reply = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
  return async (incoming: Request) => {
    if (!authorized(config.secret, incoming.headers.get('x-wtfscan-scanner-token'))) return reply({ status: 'unauthorized' }, 401);
    if (incoming.method !== 'POST') return reply({ status: 'method_not_allowed' }, 405);
    const { searchParams } = new URL(incoming.url);
    const pairs = [...searchParams];
    const validation = searchParams.get('mode') === 'validation';
    if (pairs.length && (pairs.length !== 1 || !validation)) return reply({ status: 'invalid_input' }, 400);
    try {
      const claim = await db.rpc<Claim>('m3_claim', { p_validation: validation });
      if (claim.status !== 'claimed') return reply(claim);
      const result = await tick(config, db, claim, request, validation ? undefined : background);
      const status = result.status.endsWith('budget_exhausted') ? 429
        : ['budget_unavailable', 'database_unavailable', 'scanner_failed', 'provider_unconfigured',
          'lease_lost', 'runtime_limit', 'provider_authentication', 'provider_rate_limited', 'provider_timeout',
          'provider_unavailable', 'discovery_data_unavailable', 'batch_data_unavailable'].includes(result.status) ? 503 : 200;
      return reply(result, status);
    } catch {
      return reply({ status: 'database_unavailable' }, 503);
    }
  };
}
