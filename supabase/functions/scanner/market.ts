import { attrs, fields, list, number, text, type Fields, type Get } from '../_shared/coingecko.ts';
import { include, network, launch, pool as parsePool, type Pool } from '../_shared/discovery.ts';
import { launchpad, valuation, type Launchpad, type Valuation } from '../_shared/valuation.ts';
import { compareText } from '../_shared/activity.ts';

const day = 86_400;
const watchLifetime = 4 * 3600;
// Explore runs once per hour. Keep an entry through one missed observation plus grace so a
// failed refresh does not empty the watch list before the next useful observation.
export const cadenceSeconds = 3600;
const inactiveAfter = cadenceSeconds + 15 * 60;
const staleAfter = cadenceSeconds + 15 * 60;
const benchmark = new Set([
  'So11111111111111111111111111111111111111112',
  'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB',
]);
const stages = ['pre_graduation', 'recent_graduation', 'established', 'other'] as const;
type Stage = typeof stages[number];
export type Direction = 'pumping' | 'dumping' | 'neutral';
export const durations = { '5M': 300, '15M': 900 } as const;
export type Window = keyof typeof durations;
const marketWindow = { '5M': 'm5', '15M': 'm15' } as const;
const windows = Object.keys(durations) as Window[];
export const defaults = { change5: 10, change15: 20, multiple: 3, liquidity: 5000, trades: 20, cooldown: 900 };
export type Rules = typeof defaults;

type MarketPool = {
  address: string;
  base: string;
  quote: string;
  dex: string | null;
  orientation: 'base' | 'quote';
  name: string | null;
  symbol: string | null;
  imageUrl: string | null;
  createdAt: number | null;
  launch: Pool['launch'];
  curvePool: string | null;
  liquidityUsd: number | null;
  valuation?: Valuation | null;
  launchpad?: Launchpad | null;
  lastActiveAt?: number;
  windows: Pool['windows'];
  observedAt: number;
};
export type Watch = { mint: string; discovered_at: number; pool: MarketPool };
export type Recent = { mint: string; direction: Direction; window_end: number };

const clean = (value: unknown, max: number) => text(value)?.slice(0, max) ?? null;

export function marketRows(body: Fields | undefined, observedAt: number): Watch[] {
  const included = new Map(list(body?.included).map((row) => [fields(row).id, attrs(row)]));
  return list(body?.data).flatMap((raw) => {
    const pool = parsePool(raw);
    if (!pool.address || !pool.base || !pool.quote || pool.base === pool.quote
      || benchmark.has(pool.base) === benchmark.has(pool.quote)) return [];
    const orientation = benchmark.has(pool.base) ? 'quote' : 'base';
    const mint = orientation === 'base' ? pool.base : pool.quote;
    const token = included.get('solana_' + mint);
    const image = clean(token?.image_url, 500);
    return [{
      mint, discovered_at: observedAt,
      pool: {
        address: pool.address, base: pool.base, quote: pool.quote, dex: clean(pool.dex, 80), orientation,
        name: clean(token?.name, 120), symbol: clean(token?.symbol, 32),
        imageUrl: image?.startsWith('https://') ? image : null,
        createdAt: pool.createdAt, launch: orientation === 'base' ? pool.launch : launch(undefined),
        curvePool: orientation === 'base' && pool.launch.completed !== null ? pool.address : null,
        liquidityUsd: pool.liquidityUsd, windows: pool.windows, observedAt,
        valuation: valuation(token, orientation === 'base' ? attrs(raw) : undefined),
        launchpad: launchpad(pool.dex, orientation === 'base', pool.launch.completed),
      },
    }];
  });
}

export function stage(pool: MarketPool, now: number): Stage {
  if (pool.launch.completed === false) return 'pre_graduation';
  const completed = pool.launch.completedAt;
  if (pool.launch.completed && completed !== null && completed <= now && completed >= now - 3 * day) {
    return 'recent_graduation';
  }
  if (pool.createdAt !== null && pool.createdAt <= now - 30 * day) return 'established';
  return 'other';
}

export function composition(watch: Watch[], now: number) {
  const categories = { pre_graduation: 0, recent_graduation: 0, established: 0, other: 0 };
  for (const { pool } of watch) categories[stage(pool, now)]++;
  return categories;
}

const discoverySources = [
    ['megafilter', '/onchain/pools/megafilter', { networks: 'solana', sort: 'm5_trending', reserve_in_usd_min: 5000 }],
    ['trending', network + '/trending_pools', { duration: '5m' }],
    ['new', network + '/new_pools', {}],
    ['curve', '/onchain/pools/megafilter', { networks: 'solana', dexes: 'pump-fun', sort: 'm5_trending' }],
] as const;

// One compact hourly pass reads page one of every discovery source, so no source waits hours.
export async function discoverAll(get: Get) {
  return await Promise.all(discoverySources.map(async ([source, path, query]) =>
    ({ source, page: 1, body: await get('discovery_' + source, path, { ...query, include, page: 1 }) })));
}

const liquidity = (pool: MarketPool) => pool.liquidityUsd ?? 0;
const meaningful = (pool: MarketPool, rules: Rules) =>
  Math.max(pool.windows.m5?.trades ?? 0, pool.windows.m15?.trades ?? 0) >= rules.trades;

type Migration = Pick<MarketPool, 'launch' | 'curvePool' | 'launchpad' | 'observedAt'>;
type Sighting = { mint: string; firstSeen: number; lastSeen: number; migration?: Migration;
  firstQualified?: number; migrationSeenAt?: number; checkedAt?: number };
export type CandidateSightings = Sighting[];
const migrationLifetime = cadenceSeconds + 30 * 60;

export function recordSightings(previous: CandidateSightings, discovered: Watch[], now: number,
  refreshed: Watch[] = [], probes: string[] = [], rules = defaults): CandidateSightings {
  const sightings = new Map(previous.filter(({ lastSeen }) => lastSeen >= now - watchLifetime)
    .map((row) => [row.mint, row]));
  const byDestination = new Set([...probes, ...discovered.map(({ pool }) => pool.address)]);
  for (const row of discovered) sightings.set(row.mint, {
    ...sightings.get(row.mint), mint: row.mint,
    firstSeen: sightings.get(row.mint)?.firstSeen ?? row.discovered_at, lastSeen: row.discovered_at,
  });
  for (const { mint, pool } of [...discovered, ...refreshed]) {
    if (!pool.launch.completed || !pool.launch.destination || !pool.curvePool) continue;
    const sighting = sightings.get(mint) ?? { mint, firstSeen: pool.observedAt, lastSeen: pool.observedAt };
    const { launch, curvePool, launchpad, observedAt } = pool;
    const unchanged = sighting.migration?.launch.destination === launch.destination;
    sightings.set(mint, { ...sighting, migration: { launch, curvePool, launchpad, observedAt },
      migrationSeenAt: unchanged ? sighting.migrationSeenAt ?? observedAt : observedAt,
      checkedAt: unchanged ? sighting.checkedAt : undefined });
  }
  for (const { mint, pool } of [...discovered, ...refreshed]) {
    const sighting = sightings.get(mint);
    if (!sighting || liquidity(pool) < rules.liquidity || !meaningful(pool, rules)) continue;
    sightings.set(mint, { ...sighting, firstQualified: Math.min(sighting.firstQualified ?? Infinity, pool.observedAt) });
  }
  for (const sighting of sightings.values()) {
    const destination = sighting.migration?.launch.destination;
    if (destination && byDestination.has(destination)) sightings.set(sighting.mint, { ...sighting, checkedAt: now });
  }
  return [...sightings.values()].sort((a, b) => b.lastSeen - a.lastSeen).slice(0, 240);
}

export function refreshAddresses(watch: Watch[], discovered: Watch[] = [], rules = defaults,
  sightings: CandidateSightings = [], now = Infinity) {
  const current = new Set(discovered.map(({ pool }) => pool.address));
  const selected = new Set(watch.map(({ pool }) => pool.address));
  const byMint = new Map(sightings.map((row) => [row.mint, row]));
  const candidates = [...discovered, ...watch].flatMap(({ mint, pool }) =>
    pool.launch.destination ? [{ mint, destination: pool.launch.destination }] : []);
  for (const { mint, migration, migrationSeenAt } of sightings) {
    const destination = migration?.launch.destination;
    if (destination && (migrationSeenAt ?? migration.observedAt) >= now - migrationLifetime) candidates.push({ mint, destination });
  }
  const destinations = [...new Set(candidates.flatMap(({ mint, destination }) =>
    current.has(destination) || selected.has(destination) || (byMint.get(mint)?.checkedAt ?? -Infinity) > now - 360
      || (byMint.get(mint)?.migrationSeenAt ?? now) < now - migrationLifetime ? [] : [destination]))].slice(0, 8);
  const existing = watch.filter(({ pool }) => liquidity(pool) >= rules.liquidity && !current.has(pool.address))
    .sort((a, b) => a.pool.observedAt - b.pool.observedAt || compareText(a.mint, b.mint))
    .map(({ pool }) => pool.address);
  return [...new Set([...destinations, ...existing])].slice(0, 100);
}

export function watchMetrics(previous: Watch[], watch: Watch[], sightings: CandidateSightings, at: number) {
  const prior = new Set(previous.map(({ mint }) => mint));
  const byMint = new Map(sightings.map((row) => [row.mint, row]));
  const admitted = watch.filter(({ mint }) => !prior.has(mint));
  const latency = (key: 'firstSeen' | 'firstQualified') => admitted.flatMap(({ mint }) => {
    const first = byMint.get(mint)?.[key];
    return first === undefined ? [] : [Math.max(0, at - first)];
  });
  const ages = watch.map(({ pool }) => Math.max(0, at - pool.observedAt)).sort((a, b) => a - b);
  return {
    admission: { eligible: watch.length, admitted: admitted.length,
      latencySeconds: latency('firstSeen'), qualifyingLatencySeconds: latency('firstQualified') },
    refreshAgeSeconds: ages.length ? { median: ages[Math.floor((ages.length - 1) / 2)], oldest: ages.at(-1)! } : null,
  };
}

function priority(pool: MarketPool) {
  const trades = Math.max(pool.windows.m5?.trades ?? 0, (pool.windows.m15?.trades ?? 0) / 3);
  const volume = Math.max(0, pool.windows.m5?.volumeUsd ?? 0, (pool.windows.m15?.volumeUsd ?? 0) / 3);
  const move = pool.orientation === 'base' ? Math.max(Math.abs(pool.windows.m5?.change ?? 0),
    Math.abs(pool.windows.m15?.change ?? 0) / 2) : 0;
  return 2 * Math.log1p(trades) + Math.log1p(volume) / 2 + Math.log1p(liquidity(pool)) / 2 + Math.min(move, 50) / 20;
}

export function rotateWatch(previous: Watch[], discovered: Watch[], refreshed: Watch[], now: number,
  rules = defaults, sightings: CandidateSightings = []): Watch[] {
  const migration = new Map<string, Migration>(sightings.flatMap(({ mint, migration }) =>
    migration && migration.observedAt >= now - migrationLifetime ? [[mint, migration]] : []));
  const snapshots = new Map<string, Watch>();
  const prior = new Map(previous.map((row) => [row.mint, row.pool]));
  for (const row of [...previous, ...discovered, ...refreshed]) {
    const stored = snapshots.get(row.pool.address);
    if (!stored || stored.pool.observedAt <= row.pool.observedAt) {
      const old = prior.get(row.mint);
      const lastActiveAt = meaningful(row.pool, rules) ? row.pool.observedAt
        : row.pool.lastActiveAt ?? old?.lastActiveAt;
      const pool = {
        ...row.pool, lastActiveAt, name: row.pool.name ?? old?.name ?? null,
        symbol: row.pool.symbol ?? old?.symbol ?? null, imageUrl: row.pool.imageUrl ?? old?.imageUrl ?? null,
      };
      snapshots.set(row.pool.address, { ...row, pool });
    }
    if (row.pool.launch.completed !== null) {
      const older = migration.get(row.mint);
      if (!older || ((!older.launch.completed || row.pool.launch.completed) && older.observedAt <= row.pool.observedAt)) {
        migration.set(row.mint, row.pool);
      }
    }
  }

  const selected = new Map<string, Watch>();
  for (const row of snapshots.values()) {
    const known = migration.get(row.mint);
    const destination = known?.launch.destination;
    if (destination && row.pool.address !== destination && snapshots.get(destination)?.mint === row.mint) continue;
    const pool = {
      ...row.pool, launch: known?.launch ?? row.pool.launch, curvePool: known?.curvePool ?? row.pool.curvePool,
      launchpad: known?.launchpad ?? row.pool.launchpad,
    };
    const lastActiveAt = pool.lastActiveAt;
    if (liquidity(pool) < rules.liquidity || pool.observedAt > now || pool.observedAt < now - staleAfter
      || lastActiveAt === undefined || lastActiveAt < now - inactiveAfter) continue;
    const old = selected.get(row.mint)?.pool;
    const fresh = pool.observedAt >= now - 90;
    const oldFresh = (old?.observedAt ?? 0) >= now - 90;
    if (old && (oldFresh && !fresh || oldFresh === fresh &&
      (priority(old) > priority(pool) || priority(old) === priority(pool) && old.address < pool.address))) continue;
    selected.set(row.mint, { ...row, pool, discovered_at: pool.observedAt });
  }
  return [...selected.values()].sort((a, b) => priority(b.pool) - priority(a.pool)
    || compareText(a.mint, b.mint)).slice(0, 100);
}

const direction = (change: number): Direction => change > 0 ? 'pumping' : change < 0 ? 'dumping' : 'neutral';
const threshold = (window: Window, rules: Rules) => window === '5M' ? rules.change5 : rules.change15;

function eligible(pool: MarketPool, window: Window, asOf: number, rules: Rules) {
  const stats = pool.windows[marketWindow[window]];
  return pool.observedAt <= asOf && pool.observedAt >= asOf - 90 && liquidity(pool) >= rules.liquidity
    && stats?.trades !== null && Number.isSafeInteger(stats?.trades) && stats.trades! >= rules.trades;
}

export function shortlist(watch: Watch[], recent: Recent[], asOf: number, rules: Rules) {
  return watch.flatMap((row) => {
    const scores = windows.filter((window) => eligible(row.pool, window, asOf, rules)).map((window) => {
      const stats = row.pool.windows[marketWindow[window]];
      const change = stats.change;
      // Only the mint-specific candles can screen a quote-oriented token's USD price.
      const priceSignal = row.pool.orientation === 'quote' ? 1
        : change !== null && Number.isFinite(change) && change >= -100 ? Math.abs(change) / threshold(window, rules) : 0;
      const hourly = row.pool.windows.h1?.volumeUsd ?? 0;
      const rolling = stats.volumeUsd ?? 0;
      const pace = hourly > 0 && rolling > 0 ? rolling / (hourly * durations[window] / 3600) : 0;
      // The rolling ratios only prioritize candle requests.
      return Math.max(priceSignal, pace / 2);
    });
    const signal = Math.max(0, ...scores);
    if (signal < 1) return [];
    const recentEvent = recent.some((event) => event.mint === row.mint && event.window_end > asOf - rules.cooldown);
    return [{ row, score: (recentEvent ? 0.1 : 1) * (signal + Math.log10(1 + liquidity(row.pool)) / 10) }];
  }).sort((a, b) => b.score - a.score || compareText(a.row.mint, b.row.mint));
}

export function confirmedEvents(row: Watch, body: Fields | undefined, end: number, asOf: number, rules: Rules) {
  if (!Number.isSafeInteger(end) || end % 60 !== 0 || end > asOf || asOf - end > 90) return [];
  const candles = new Map<number, number[]>();
  const ambiguous = new Set<number>();
  for (const item of list(attrs(body?.data).ohlcv_list)) {
    if (!Array.isArray(item) || item.length !== 6) continue;
    const values = item.map(number);
    if (values.some((value) => value === null)) continue;
    const candle = values as number[];
    const [at, open, high, low, close, volume] = candle;
    if (!Number.isSafeInteger(at) || at % 60 !== 0 || at >= end || at < end - 1800
      || low <= 0 || low > Math.min(open, close) || high < Math.max(open, close) || volume < 0) continue;
    const prior = candles.get(at);
    if (prior && prior.some((value, index) => value !== candle[index])) ambiguous.add(at);
    candles.set(at, candle);
  }
  function closed(from: number, to: number) {
    const rows: number[][] = [];
    if (row.pool.createdAt !== null && from < row.pool.createdAt) return null;
    for (let at = from; at < to; at += 60) {
      const candle = candles.get(at);
      if (!candle || ambiguous.has(at)) return null;
      rows.push(candle);
    }
    return rows;
  }

  return windows.flatMap((window) => {
    if (!eligible(row.pool, window, asOf, rules)) return [];
    const from = end - durations[window];
    const current = closed(from, end);
    if (!current || !current.slice(-2).some((candle) => candle[5] > 0)) return [];
    const volume = current.reduce((sum, candle) => sum + candle[5], 0);
    const previous = closed(from - durations[window], from);
    const baseline = previous?.reduce((sum, candle) => sum + candle[5], 0) ?? null;
    const multiple = baseline && baseline > 0 ? volume / baseline : null;
    const rawChange = (current.at(-1)![4] / current[0][1] - 1) * 100;
    if (!Number.isFinite(rawChange) || !Number.isFinite(volume) || (multiple !== null && !Number.isFinite(multiple))) return [];
    const change = Number(rawChange.toFixed(8));
    const price = Math.abs(change) >= threshold(window, rules);
    const volumeAnomaly = multiple !== null && multiple >= rules.multiple;
    if (!price && !volumeAnomaly) return [];
    return [{
      window, from, end, direction: direction(change), change, price, volumeAnomaly, volume, baseline, multiple,
      trades: row.pool.windows[marketWindow[window]].trades!,
      strength: Math.max(Math.abs(change) / threshold(window, rules), (multiple ?? 0) / rules.multiple),
    }];
  }).sort((a, b) => b.strength - a.strength || durations[a.window] - durations[b.window]);
}
