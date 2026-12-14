import { attrs, fields, number, pageSize, type Get, type PageResult } from './coingecko.ts';
import { timestamp } from './trades.ts';
import { canonicalRow, covering, type Segment, type SwapStore } from './swap-cache.ts';

/** Inclusive whole-second bounds. A covered span means every indexed swap inside it was returned. */
export type Span = [from: number, to: number];
export type CollectionMode = 'complete' | 'recent' | 'sampled' | 'unavailable';
/**
 * `covered` spans hold every indexed swap of at least `minUsd`. When the base threshold cannot cover a dense window,
 * `significant` spans hold every swap of at least its higher threshold: a volume-first layer, never counted as
 * coverage at the base threshold. Nothing is extrapolated from either.
 */
export type Collection = PageResult & {
  covered: Span[]; mode: CollectionMode; slices: number; reusedIntervals: number; unorderedRows: number;
  outsideRows: number; unreliableRanges: number; crossConflicts: number;
  minUsd: number; significant: { minUsd: number; covered: Span[]; pages: number } | null;
  /** TASK-046: every threshold with its proven spans (spans of lower thresholds count), measured coverage and cache use. */
  tiers?: { minUsd: number; covered: Span[] }[];
  monetary?: { measured: number | null; target: number; stop: string; cachedSegments: number; reusedPages: number; firstPass?: number } | null;
  /** Clean, provable spans per threshold collected by this run, for the persistent store. */
  segments?: Segment[];
};

/** Same-pool USD reference for measured monetary coverage: whole candles inside the window, one currency (USD). */
export type Reference = { pool: string; interval: number; candles: [start: number, usd: number][] };

/** Approved universal floor for wallet-flow swaps (USD, inclusive). */
export const minimumSwapUsd = 10;
/** Higher volume-first thresholds, tried in order only when the base threshold cannot cover the window. */
export const significantLadder = [25, 50, 100, 250, 500, 1_000, 2_500, 5_000] as const;
/** TASK-046 finer ladder for progressive refinement toward the base threshold. */
export const refineLadder = [15, 20, 25, 35, 50, 75, 100, 150, 250, 500, 1_000, 2_500, 5_000] as const;
/** Share of the remaining page budget a volume-first layer may plan to use; the rest fills base-threshold slices. */
const significantShare = 0.6;
/** TASK-046: with a measured reference the first full-window layer plans for a smaller share, leaving pages to refine. */
const firstPassShare = 0.8;
const rowPassShare = 1;
/** Expected rows per first-pass group and the most pages one refinement step may plan. */
const groupRows = 900;
const refinePages = 4;
/** Seconds before collection time that persistent segments may end: newer swaps may still be indexed. */
export const settleSeconds = 600;

type CachedInterval = { mint: string; from: number; to: number; rows: unknown[]; expiresAt: number };
export interface IntervalCache {
  get(mint: string, from: number, to: number, now: number): unknown[] | undefined;
  put(mint: string, from: number, to: number, rows: unknown[], expiresAt: number): void;
}

/** Bounded in-memory reuse of exact covered intervals. Rows outside the requested bounds are filtered by the caller. */
export function memoryIntervalCache(limit = 200, maxRows = 60_000): IntervalCache {
  const entries: CachedInterval[] = [];
  return {
    get(mint, from, to, now) {
      const found = entries.find((entry) => entry.mint === mint && entry.expiresAt > now && entry.from <= from && entry.to >= to);
      return found?.rows.filter((row) => { const time = timestamp(attrs(row).block_timestamp); return time !== null && time >= from && time <= to; });
    },
    put(mint, from, to, rows, expiresAt) {
      if (from > to) return;
      entries.unshift({ mint, from, to, rows, expiresAt });
      let total = 0;
      for (let index = 0; index < entries.length; index++) {
        total += entries[index].rows.length;
        if (index >= limit || total > maxRows) { entries.length = index; break; }
      }
    },
  };
}

type Slice = { from: number; to: number; min: number; rows: unknown[]; pages: number; cursor?: string; seen: Set<string>;
  done: boolean; failed: boolean; broken: boolean; busy: boolean; reused: boolean; weight: number; refine?: boolean };
const slice = (from: number, to: number, min = 0): Slice => ({ from, to, min, rows: [], pages: 0, seen: new Set(), done: false,
  failed: false, broken: false, busy: false, reused: false, weight: 0 });
const usdOf = (row: unknown) => number(attrs(row).volume_in_usd);
/** Strictly-greater provider filter set just below the inclusive threshold; rows are re-checked locally. */
const providerFloor = (min: number) => String(Math.round((min - 0.000001) * 1_000_000) / 1_000_000);

export function mergeSpans(spans: Span[]) {
  const merged: Span[] = [];
  for (const [from, to] of [...spans].filter(([a, b]) => a <= b).sort((a, b) => a[0] - b[0])) {
    const last = merged.at(-1);
    if (last && from <= last[1] + 1) last[1] = Math.max(last[1], to);
    else merged.push([from, to]);
  }
  return merged;
}

/**
 * What a range proves. The provider returns a range newest-first, so a truncated range covers (oldest, to]: the oldest
 * second may be split across pages and stays uncovered (its swaps remain observed). A range proves nothing when a page
 * was malformed or a cursor repeated or went missing; a truncated range also proves nothing when rows were out of order
 * or outside the requested bounds. Only a provable range with no such rows and no unplaceable rows (missing id or
 * time) is clean enough to cache.
 */
function covered(state: Slice) {
  let previous = Infinity;
  let unordered = false;
  let outside = 0;
  let unplaceable = 0;
  for (const row of state.rows) {
    const time = timestamp(attrs(row).block_timestamp);
    if (time === null || typeof fields(row).id !== 'string') unplaceable++;
    if (time === null) continue;
    if (time < state.from || time > state.to) outside++;
    if (time > previous) unordered = true;
    previous = Math.min(previous, time);
  }
  // A range that reached its last page returned everything for the query; out-of-range rows are flagged downstream.
  // A truncated range is proven only by newest-first order inside its bounds.
  const provable = state.pages > 0 && !state.broken && (state.done || (!unordered && !outside));
  const start = state.done ? state.from : Math.floor(previous) + 1;
  const span: Span | null = provable && Number.isFinite(start) && start <= state.to ? [Math.max(state.from, start), state.to] : null;
  return { span, clean: !!span && !unplaceable && !outside && !unordered, unordered: unordered ? state.rows.length : 0, outside, unplaceable };
}

/** One swap under one id: a cached (canonical) and a fresh copy are equal when their canonical forms are. */
const sameSwap = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
  || JSON.stringify(canonicalRow(a)) === JSON.stringify(canonicalRow(b));

function assemble(states: Slice[], from: number, to: number, budgetLeft: boolean, base = 0) {
  const spans: Span[] = [];
  const byTier = new Map<number, Span[]>();
  const cleanByTier = new Map<number, Span[]>();
  let significantMin = 0, significantPages = 0;
  const cacheable: Span[] = [];
  const rows: unknown[] = [];
  const seen = new Map<string, unknown>();
  let unorderedRows = 0, outsideRows = 0, unreliableRanges = 0, crossConflicts = 0;
  for (const state of states) {
    const result = covered(state);
    unorderedRows += result.unordered;
    outsideRows += result.outside;
    const layer = state.min > base;
    if (layer && !state.refine) { significantMin = Math.max(significantMin, state.min); significantPages += state.reused ? 0 : state.pages; }
    if (result.span) {
      if (!layer) spans.push(result.span);
      if (!byTier.has(state.min)) byTier.set(state.min, []);
      byTier.get(state.min)!.push(result.span);
      // Fresh, clean spans only: reused ones are already stored.
      if (result.clean && !state.reused) {
        if (!cleanByTier.has(state.min)) cleanByTier.set(state.min, []);
        cleanByTier.get(state.min)!.push(result.span);
      }
    } else if (state.pages) unreliableRanges++;
    if (result.clean && !layer) cacheable.push(result.span!);
    // Another range may return the same swap at a shared boundary second: identical records are one swap. A
    // conflicting record under the same id is kept, so the engine excludes the id and reports the conflict.
    const own = new Map<string, unknown>();
    for (const row of state.rows) {
      const id = fields(row).id;
      if (typeof id !== 'string') { rows.push(row); continue; }
      const earlier = seen.get(id);
      if (earlier !== undefined && (earlier === row || sameSwap(earlier, row))) continue;
      if (earlier !== undefined) crossConflicts++;
      own.set(id, row);
      rows.push(row);
    }
    for (const [id, row] of own) if (!seen.has(id)) seen.set(id, row);
  }
  const merged = mergeSpans(spans);
  const pages = states.reduce((sum, state) => sum + state.pages, 0);
  const complete = merged.length === 1 && merged[0][0] <= from && merged[0][1] >= to;
  const termination: PageResult['termination'] = complete ? 'last_page'
    : states.some((state) => state.failed || state.broken) && budgetLeft ? 'request_failed' : 'page_cap';
  const mode: CollectionMode = complete ? 'complete' : !merged.length ? 'unavailable'
    : merged.length === 1 && merged[0][1] >= to ? 'recent' : 'sampled';
  // A threshold is proven wherever it or any lower threshold was collected completely.
  const thresholds = [...byTier.keys()].sort((a, b) => a - b);
  const proven = (min: number) => mergeSpans(thresholds.filter((tier) => tier <= min).flatMap((tier) => byTier.get(tier)!));
  const tiers = thresholds.length > 1 || (thresholds[0] ?? base) !== base
    ? thresholds.map((minUsd) => ({ minUsd, covered: proven(minUsd) })) : undefined;
  const segments = crossConflicts ? [] : [...cleanByTier].map(([minUsd, list]) => mergeSpans(list).map(([a, b]) => ({ minUsd, from: a, to: b })))
    .flat().map((segment) => ({ ...segment, rows: [] as unknown[] }));
  return { collection: { rows, pages, termination, covered: merged, mode, slices: states.length,
    reusedIntervals: states.filter((state) => state.reused).length, unorderedRows, outsideRows, unreliableRanges,
    crossConflicts, minUsd: base,
    significant: significantMin ? { minUsd: significantMin, covered: proven(significantMin), pages: significantPages } : null,
    ...(tiers && { tiers }),
  } satisfies Collection, cacheable: crossConflicts ? [] : mergeSpans(cacheable), segments };
}

/**
 * Collects token-wide swaps of at least `minUsd` for [from, to]. The newest pages come first; when `pages` allows more
 * than `firstPages`, the uncovered remainder is split into historical ranges sized from the observed density:
 * - when full coverage at `minUsd` is expected to fit, a few large ranges cover it;
 * - otherwise (dense windows, volume-first) the smallest higher threshold whose expected rows fit in part of the budget
 *   covers the whole remainder first, so economically significant swaps are observed across the window. Without a
 *   same-pool reference the remaining pages fill bucket-aligned `minUsd` ranges, busiest (by significant USD) first.
 * - TASK-046: with a same-pool USD reference, the page ceiling rises to `ceiling` and the remaining pages go, one candle
 *   interval at a time, to the interval with the largest measured missing USD, each time at the lowest threshold whose
 *   expected rows fit about two pages, down to `minUsd`. Collection stops at complete history, at the measured `target`
 *   share of reference USD, at the ceiling or at the deadline. Nothing is extrapolated.
 * `onFirstStage` receives the newest-pages collection before historical ranges start (a preliminary, never final, dataset);
 */
export async function collectTrades(get: Get, path: string, from: number, to: number, options: {
  pages: number; firstPages: number; bucketSeconds: number; concurrency: number;
  mint: string; now: number; cache?: IntervalCache; onFirstStage?: (preliminary: Collection) => void;
  minUsd?: number; volumeFirst?: boolean;
  store?: SwapStore; reference?: () => Promise<Reference | null>; ceiling?: number; target?: number; deadline?: number;
  /** CPU safety: the most distinct swaps one invocation holds (fresh and cached); measured collection stops there. */
  maxRows?: number; runtimeLimited?: boolean;
}): Promise<Collection> {
  const base = options.minUsd ?? 0;
  // Cached intervals are only exact for the threshold they were collected at.
  const cacheKey = base ? options.mint + ':min' + base : options.mint;
  const runtime = options.runtimeLimited === true;
  let budget = runtime ? Infinity : options.pages;
  const maxRows = options.maxRows ?? Infinity;
  const retainedIds = new Set<string>();
  let unidentifiableRows = 0;
  let processedRows = 0;
  let inFlight = 0;
  // A refinement page may repeat swaps from a higher threshold. Keep the existing distinct-row
  // envelope and bound additional parsing work from overlap, including cache reads.
  const rowRoom = () => Math.min(maxRows - retainedIds.size - unidentifiableRows,
    Math.floor(maxRows * 1.35) - processedRows) - inFlight * pageSize;
  function accountRows(rows: unknown[]) {
    if (!runtime) return;
    processedRows += rows.length;
    for (const row of rows) {
      const id = fields(row).id;
      if (typeof id === 'string') retainedIds.add(id);
      else unidentifiableRows++;
    }
  }
  const planningPages = () => runtime ? Math.max(1, rowRoom() / pageSize) : budget;
  const states: Slice[] = [];
  // A failed or slow cache read is only a cache miss; it is never evidence that swaps are absent.
  const stored = options.store ? options.store.read(options.mint, from, to).catch(() => []) : Promise.resolve([] as Segment[]);
  let segments: Segment[] = [];
  const timeLeft = () => options.deadline === undefined || Date.now() < options.deadline;
  let stop = 'complete';
  const canStart = () => {
    if (!timeLeft()) { stop = 'time'; return false; }
    if (runtime && rowRoom() < pageSize) {
      if (!inFlight) stop = 'row_budget';
      return false;
    }
    return budget > 0;
  };
  async function fetchPage(state: Slice) {
    budget--;
    inFlight++;
    state.busy = true;
    try {
      const body = await get('token_range', path, { from: state.from, to: state.to, per_page: pageSize, cursor: state.cursor,
        ...(state.min > 0 && { trade_volume_in_usd_greater_than: providerFloor(state.min) }) });
      if (!body) { state.failed = true; return; }
      if (!Array.isArray(body.data) || (runtime && body.data.length > pageSize)) { state.broken = true; return; }
      const data = body.data;
      // A row below the threshold is dropped (inclusive threshold); a row without a USD value is kept and reported.
      state.rows.push(...(state.min > 0 ? data.filter((row) => { const usd = usdOf(row); return usd === null || usd >= state.min; }) : data));
      accountRows(data);
      state.pages++;
      const next = fields(body.meta).next_cursor;
      if (next === null) state.done = true;
      else if (typeof next !== 'string' || !next || state.seen.has(next)) state.broken = true;
      else { state.seen.add(next); state.cursor = next; }
    } finally {
      inFlight--;
      state.busy = false;
    }
  }
  const open = (state: Slice) => !state.done && !state.failed && !state.broken && !state.busy;
  async function drain(pick: () => Slice | undefined, reserve = 0) {
    await Promise.all(Array.from({ length: options.concurrency }, async () => {
      for (let state = pick(); state && budget > reserve && canStart(); state = pick()) await fetchPage(state);
    }));
  }
  /** Ranges for one threshold: a few large ones when full coverage fits `allowance`, else bucket-aligned one-page ranges. */
  function plan(min: number, density: number, gapEnd: number, allowance: number) {
    const expected = Math.ceil((gapEnd - from + 1) * density / pageSize);
    const parallel = Math.max(1, Math.min(options.concurrency, expected));
    const fits = density > 0 && expected + parallel <= allowance;
    const step = fits ? Math.ceil((gapEnd - from + 1) / parallel)
      : options.bucketSeconds * Math.max(1, Math.floor(pageSize / Math.max(1, density * options.bucketSeconds)));
    const planned: Slice[] = [];
    for (let start = from; start <= gapEnd; start += step) planned.push(slice(start, Math.min(gapEnd, start + step - 1), min));
    return { planned, fits };
  }
  /** Marks a planned range as served by the in-memory interval cache or the persistent store (no request). */
  function reuse(state: Slice) {
    const rows = options.cache?.get(cacheKey, state.from, state.to, options.now) ?? covering(segments, state.from, state.to, state.min);
    if (rows && (!runtime || rows.length <= rowRoom())) {
      accountRows(rows);
      Object.assign(state, { rows, done: true, reused: true, pages: 1 });
    }
  }

  const recent = slice(from, to, base);
  states.push(recent);
  while (!recent.done && !recent.failed && !recent.broken && recent.pages < options.firstPages && (runtime ? canStart() : budget > 0)) await fetchPage(recent);

  const head = covered(recent);
  const gapEnd = head.span ? head.span[0] - 1 : to;
  let monetary: Collection['monetary'] = null;
  if (!recent.done && budget > 0 && gapEnd >= from && recent.pages > 0) {
    options.onFirstStage?.(assemble([recent], from, to, true, base).collection);
    segments = await stored;
    // Density only sizes the slices. An unproven head (unordered or broken pages) still yields a usable estimate from
    // its in-range timestamps; it never counts as coverage.
    const inRange = recent.rows.filter((row) => { const time = timestamp(attrs(row).block_timestamp); return time !== null && time >= from && time <= to; });
    const times = inRange.map((row) => timestamp(attrs(row).block_timestamp)!);
    const spread = head.span ? head.span[1] - head.span[0] + 2 : times.length > 1 ? Math.max(...times) - Math.min(...times) + 2 : 0;
    const density = spread > 0 ? recent.rows.length / spread : 0;
    const full = plan(base, density, gapEnd, planningPages());
    if (full.fits || !options.volumeFirst || density <= 0) {
      states.push(...full.planned);
      for (const state of states.slice(1)) reuse(state);
      // Fewest pages first; the newest range wins ties so coverage grows outward from the cutoff.
      await drain(() => states.slice(1).filter(open).sort((a, b) => a.pages - b.pages || b.from - a.from)[0]);
    } else {
      // The same-pool reference raises the ceiling; without it the accepted page budget stays (no unmeasured spending).
      const reference = options.reference ? await options.reference().catch(() => null) : null;
      const measured = !!reference?.candles.length && (runtime || (!!options.ceiling && options.ceiling > options.pages));
      if (measured && !runtime) budget += options.ceiling! - options.pages;
      // Volume-first: the head's own USD distribution estimates how many rows each higher threshold leaves.
      const sizes = inRange.map(usdOf).filter((usd): usd is number => usd !== null);
      if (measured) {
        const headUsd = sizes.reduce((sum, usd) => sum + usd, 0);
        const poolUsd = inRange.reduce<number>((sum, row) => attrs(row).pool_address === reference!.pool ? sum + (usdOf(row) ?? 0) : sum, 0);
        monetary = await refine(reference!, { gapEnd, density, sizes, headUsd, poolShare: headUsd > 0 && poolUsd > 0 ? poolUsd / headUsd : 1 });
      } else {
      const allowance = Math.floor(planningPages() * significantShare);
      const share = (min: number) => sizes.length ? sizes.filter((usd) => usd >= min).length / sizes.length : 0;
      const ladder = significantLadder.filter((min) => min > base);
      // The smallest threshold whose full coverage fits; otherwise the highest one the sample shows swaps at (sampled).
      const present = ladder.filter((min) => share(min) > 0);
      const chosen = present.find((min) => plan(min, density * share(min), gapEnd, allowance).fits) ?? present.at(-1) ?? base;
      const layer = chosen > base ? plan(chosen, density * share(chosen), gapEnd, allowance).planned : [];
      layer.forEach(reuse);
      states.push(...layer);
      await drain(() => layer.filter(open).sort((a, b) => a.pages - b.pages || b.from - a.from)[0],
        runtime ? 0 : budget - allowance);
      {
        // Remaining pages: base-threshold ranges, weighted by the significant USD each interval holds.
        const fill = plan(base, density, gapEnd, 0).planned;
        const step = fill[0].to - fill[0].from + 1;
        for (const part of layer) for (const row of part.rows) {
          const time = timestamp(attrs(row).block_timestamp);
          const interval = time === null ? undefined : fill[Math.floor((time - from) / step)];
          if (interval && time! <= interval.to) interval.weight += usdOf(row) ?? 0;
        }
        fill.sort((a, b) => b.weight - a.weight || b.from - a.from).forEach(reuse);
        states.push(...fill);
        await drain(() => fill.filter(open).sort((a, b) => a.pages - b.pages || b.weight - a.weight || b.from - a.from)[0]);
        if (!runtime) stop = options.reference ? 'unmeasured' : 'pages';
      }
      }
    }
  }

  /**
   * Measured collection over candle intervals (units). Expected rows per unit and threshold come from the unit's
   * same-pool candle USD and the head's rows per USD at that threshold (scaled by the head's selected-pool share).
   * Pass 1 fetches every unit once at the lowest threshold whose expected rows fit most of the budget, richest groups
   * first. Pass 2 spends the rest on the unit with the largest missing USD, once, at the lowest threshold it can afford.
   */
  async function refine(reference: Reference, context: { gapEnd: number; density: number; sizes: number[]; headUsd: number; poolShare: number }) {
    const target = options.target ?? 0.9;
    const interval = reference.interval;
    const candleUsd = new Map(reference.candles.filter(([start]) => start >= from && start + interval <= to + 1));
    const candleTotal = [...candleUsd.values()].reduce((sum, usd) => sum + usd, 0);
    type Unit = { from: number; to: number; tier: number; candle: number; observed: number; slice?: Slice; dead: boolean };
    const units: Unit[] = [];
    for (let start = Math.floor(from / interval) * interval; start <= context.gapEnd; start += interval) {
      units.push({ from: Math.max(from, start), to: Math.min(context.gapEnd, start + interval - 1), tier: Infinity,
        candle: candleUsd.get(start) ?? 0, observed: 0, dead: false });
    }
    const unitAt = (time: number) => units[Math.floor(time / interval) - Math.floor(from / interval)];
    const counted = new Set<string>();
    let observedTotal = 0;
    function account(rows: unknown[]) {
      for (const row of rows) {
        const id = fields(row).id;
        if (typeof id !== 'string' || counted.has(id)) continue;
        counted.add(id);
        const a = attrs(row);
        const time = timestamp(a.block_timestamp);
        const usd = usdOf(row);
        if (time === null || usd === null) continue;
        const directed = (a.to_token_address === options.mint) !== (a.from_token_address === options.mint);
        if (a.pool_address !== reference.pool || !directed || !candleUsd.has(Math.floor(time / interval) * interval)) continue;
        observedTotal += usd;
        if (time >= from && time <= context.gapEnd) unitAt(time).observed += usd;
      }
    }
    const share = () => candleTotal > 0 ? observedTotal / candleTotal : 0;
    for (const state of states) account(state.rows);
    const tiers = [base, ...refineLadder.filter((tier) => tier > base)];
    const full = () => options.maxRows !== undefined && counted.size >= options.maxRows;
    // The persistent store may already prove a threshold for whole units: richest units first, within the row budget.
    for (const unit of [...units].sort((a, b) => b.candle - a.candle)) {
      if (full()) break;
      for (const min of tiers) {
        const rows = covering(segments, unit.from, unit.to, min);
        if (!rows || (runtime && rows.length > rowRoom())) continue;
        accountRows(rows);
        states.push(Object.assign(slice(unit.from, unit.to, min), { rows, done: true, reused: true, pages: 1, refine: true }));
        account(rows);
        unit.tier = min;
        break;
      }
    }
    const memo = <T,>(compute: (min: number) => T) => { const known = new Map<number, T>();
      return (min: number) => { if (!known.has(min)) known.set(min, compute(min)); return known.get(min)!; }; };
    const rowsPerUsd = memo((min) => context.headUsd > 0
      ? context.sizes.filter((usd) => usd >= min).length / context.headUsd / Math.max(0.05, context.poolShare) : 0);
    const expected = (unit: Unit, min: number) => unit.candle * rowsPerUsd(min);
    const usdAbove = memo((min) => context.sizes.reduce((sum, usd) => usd >= min ? sum + usd : sum, 0));
    const missing = (unit: Unit) => unit.dead || unit.tier <= base ? 0 : Math.max(0, unit.candle - unit.observed);
    const open = units.filter((unit) => unit.tier > base && unit.candle > 0);
    // Pass 1 threshold: expected pages (with one partial page per group) within 80% of the remaining budget.
    const pagesAt = (min: number) => {
      let pages = 0, rows = 0;
      for (const unit of open.filter((candidate) => candidate.tier > min)) {
        rows += expected(unit, min);
        if (rows >= groupRows) { pages += Math.ceil(rows / pageSize); rows = 0; }
      }
      return pages + Math.ceil(rows / pageSize);
    };
    // Plan for the tighter of the page budget and the row budget (rows still free, in full pages).
    // Refetched overlap costs pages but not rows, so a binding row budget is planned almost fully.
    const rowPages = options.maxRows === undefined ? Infinity : Math.max(0, options.maxRows - counted.size) / pageSize;
    const plannable = Math.min(budget * firstPassShare, rowPages * rowPassShare);
    const first = tiers.find((min) => pagesAt(min) <= plannable) ?? tiers.at(-1)!;
    // Groups of adjacent units of about `groupRows` expected rows, so few pages are partial.
    const groups: Slice[] = [];
    let group: Unit[] = [], rows = 0;
    const flush = () => {
      if (!group.length) return;
      const state = Object.assign(slice(group[0].from, group.at(-1)!.to, first), { refine: true,
        weight: group.reduce((sum, unit) => sum + missing(unit), 0) / Math.max(1, Math.ceil(rows / pageSize)) });
      for (const unit of group) unit.slice = state;
      groups.push(state);
      group = []; rows = 0;
    };
    for (const unit of units) {
      const eligible = unit.tier > first && unit.candle > 0;
      if (!eligible || (group.length && group.at(-1)!.to + 1 !== unit.from)) flush();
      if (!eligible) continue;
      group.push(unit);
      rows += expected(unit, first);
      if (rows >= groupRows) flush();
    }
    flush();
    states.push(...groups);
    if (!runtime) stop = 'ceiling';
    const settle = (state: Slice) => {
      for (const unit of units) {
        if (unit.slice !== state) continue;
        if (state.done) { unit.tier = Math.min(unit.tier, state.min); unit.slice = undefined; }
        else if (state.failed || state.broken) { unit.dead = true; unit.slice = undefined; }
      }
    };
    async function work(pick: () => Slice | undefined) {
      await Promise.all(Array.from({ length: options.concurrency }, async () => {
        while (canStart()) {
          const state = pick();
          if (!state) return;
          const before = state.rows.length;
          await fetchPage(state);
          account(state.rows.slice(before));
          settle(state);
        }
      }));
    }
    const reached = () => {
      if (!runtime && share() >= target) { stop = 'target'; return true; }
      if (full()) { stop = 'row_budget'; return true; }
      return false;
    };
    // Pass 1: richest groups (missing USD per expected page) first; a started group continues before a new one.
    await work(() => reached() ? undefined
      : groups.filter((state) => !state.done && !state.failed && !state.broken && !state.busy)
        .sort((a, b) => b.pages - a.pages || b.weight - a.weight)[0]);
    // Pass 2: the unit with the largest missing USD, once, at the lowest threshold it can afford (overlap is refetched).
    await work(() => {
      if (reached()) return undefined;
      const busy = units.find((unit) => unit.slice && !unit.slice.busy && !unit.slice.done && !unit.slice.failed && !unit.slice.broken);
      if (busy) return busy.slice;
      // Missing USD a lower threshold is expected to recover, per page it costs (the overlap above the current threshold
      // is refetched). Intervals with the most missing USD win among equally efficient choices.
      const affordable = Math.max(1, Math.min(budget, runtime ? Infinity : refinePages,
        options.maxRows === undefined ? Infinity : Math.floor((runtime ? rowRoom() : options.maxRows - counted.size) / pageSize)));
      let best: Unit | undefined, min = 0, rate = 0;
      for (const unit of units) {
        if (unit.slice || missing(unit) <= 0) continue;
        const below = usdAbove(0) - usdAbove(unit.tier);
        for (const tier of tiers) {
          if (tier >= unit.tier) break;
          const pages = Math.max(1, Math.ceil(expected(unit, tier) / pageSize));
          if (pages > affordable) continue;
          const work = runtime ? Math.max(1, expected(unit, tier) - expected(unit, unit.tier)) : pages;
          const gain = missing(unit) * (below > 0 ? (usdAbove(tier) - usdAbove(unit.tier)) / below : 1) / work;
          if (gain > rate) { best = unit; min = tier; rate = gain; }
          if (!runtime) break;
        }
      }
      if (!best) {
        // Nothing fits the page allowance: the interval with the largest missing USD at its next threshold.
        for (const unit of units) if (!unit.slice && missing(unit) > 0 && (!best || missing(unit) > missing(best))) best = unit;
        if (!best) { if (!units.some((unit) => unit.slice?.busy)) stop = units.every((unit) => unit.tier <= base || !unit.candle) ? 'complete' : 'exhausted'; return undefined; }
        min = tiers.filter((tier) => tier < best!.tier).at(-1)!;
      }
      best.slice = Object.assign(slice(best.from, best.to, min), { refine: true });
      states.push(best.slice);
      return best.slice;
    });
    if (budget <= 0 && !['target', 'complete', 'row_budget'].includes(stop)) stop = 'ceiling';
    return { measured: candleTotal > 0 ? Math.round(share() * 10_000) / 10_000 : null, target, stop,
      cachedSegments: segments.length, reusedPages: 0, firstPass: first };
  }

  const { collection, cacheable, segments: fresh } = assemble(states, from, to, budget > 0, base);
  if (runtime && collection.mode !== 'complete') {
    if (stop !== 'time' && stop !== 'row_budget') {
      stop = states.some((state) => state.broken) ? 'cursor_invalid'
        : states.some((state) => state.failed) ? 'request_failed' : 'exhausted';
    }
    if (monetary) monetary.stop = stop;
  }
  // Cache only clean, provable spans at the base threshold (merged so later ranges can cross slice boundaries).
  for (const [a, b] of options.cache ? cacheable : []) {
    const inside = collection.rows.filter((row) => { const time = timestamp(attrs(row).block_timestamp); return time !== null && time >= a && time <= b
      && (usdOf(row) === null || usdOf(row)! >= base); });
    options.cache!.put(cacheKey, a, b, inside, options.now + (options.now - b > 600 ? 900 : 120));
  }
  // Persistent segments: settled seconds only (the provider may still index the newest swaps), exact rows per threshold.
  const settled = options.now - settleSeconds;
  const settledSegments = options.store ? fresh.flatMap((segment) => segment.from <= Math.min(segment.to, settled)
    ? [{ ...segment, to: Math.min(segment.to, settled) }] : []) : [];
  const storable: Segment[] = [];
  if (settledSegments.length) {
    // Refined windows can produce many small segments. Index swap times once so each
    // segment visits only the rows inside its bounds.
    const indexed = collection.rows.flatMap((row) => {
      const time = timestamp(attrs(row).block_timestamp);
      return time === null ? [] : [{ row, time, usd: usdOf(row) }];
    }).sort((a, b) => a.time - b.time);
    for (const segment of settledSegments) {
      let from = 0, to = indexed.length;
      while (from < to) {
        const middle = Math.floor((from + to) / 2);
        if (indexed[middle].time < segment.from) from = middle + 1;
        else to = middle;
      }
      const rows: unknown[] = [];
      for (let i = from; i < indexed.length && indexed[i].time <= segment.to; i++) {
        if (indexed[i].usd === null || indexed[i].usd! >= segment.minUsd) rows.push(indexed[i].row);
      }
      storable.push({ ...segment, rows: rows.reverse() });
    }
  }
  const reusedPages = states.reduce((sum, state) => sum + (state.reused ? Math.max(1, Math.ceil(state.rows.length / pageSize)) : 0), 0);
  if (options.store || monetary) {
    monetary = monetary ? { ...monetary, reusedPages } : { measured: null, target: options.target ?? 0.9,
      stop: collection.mode === 'complete' ? 'complete' : stop, cachedSegments: segments.length, reusedPages };
  }
  // Reused ranges are marked with one virtual page for the proof above; they made no request.
  return { ...collection, pages: states.reduce((sum, state) => sum + (state.reused ? 0 : state.pages), 0),
    ...(monetary && { monetary }), ...(options.store && { segments: storable }) };
}

/** Fraction of each timeline bucket covered by exact spans. */
export function bucketCoverage(spans: readonly Span[], from: number, to: number, seconds: number) {
  const length = Math.ceil((to - from) / seconds);
  return Array.from({ length }, (_, index) => {
    const start = from + index * seconds;
    // Like the flow buckets, the last bucket also holds the exact cutoff second.
    const end = index === length - 1 ? to + 1 : Math.min(to + 1, start + seconds);
    const overlap = spans.reduce((sum, [a, b]) => sum + Math.max(0, Math.min(end, b + 1) - Math.max(start, a)), 0);
    return Math.round(Math.min(1, overlap / (end - start)) * 1000) / 1000;
  });
}
