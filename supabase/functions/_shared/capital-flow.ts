import { attrs, client, number, type Get } from './coingecko.ts';
import { bucketCoverage, collectTrades, minimumSwapUsd, type Collection, type IntervalCache, type Reference } from './collect.ts';
import type { Segment, SwapStore } from './swap-cache.ts';
import { sampledWhaleEvidence, type WhaleSnapshot } from './whale-holders.ts';
import { network } from './discovery.ts';
import { address, iso, normalizeTrades, windows } from './trades.ts';
import { cohorts, earlyBuyers, maxDatedProbes, walletHistory, walletLookback, whaleEvidence, type Cohort, type CohortEvidence, type VerifiedEarlyBuyers, type WalletReason } from './cohorts.ts';
import { activityDefaults, compareText, explainActivity, insightCoverage, measureActivity, shareOf as ratio, withCoverageWarning, type ActivityRules, type ObservedTrade } from './activity.ts';
import { bucketFlows, bucketSeconds, type FlowGroup } from './timeline.ts';
import { memoryFlowCache, type FlowCache, type TradeSnapshot } from './flow-cache.ts';
import { freshSeconds, type FreshClass } from './fresh-wallets.ts';
import { assessVolumeMakers, type CoverageTier, type VolumeTrade } from './volume-makers.ts';

type Membership = Promise<VerifiedEarlyBuyers | undefined> | (() => Promise<VerifiedEarlyBuyers | undefined>);

export type AnalysisWindow = keyof typeof windows;
const classified = ['early_buyers', 'whales', 'volume_makers', 'experienced', 'fresh'] as const;
/** Groups that may lead a side-dominance statement. Organic and Volume Makers never do: net side share is not their evidence. */
const leading = ['early_buyers', 'whales', 'fresh'] as const;
const labels = { early_buyers: 'Early buyers', whales: 'Whales', fresh: 'Fresh wallets' };
const defaults = {
  walletLimit: 30, targetRequests: 60, hardRequests: 100, concurrency: 5,
  tradePages: 12, tradeCeiling: 0, tradeRows: 0, recentPages: 12, walletPages: 2, walletDatedProbes: maxDatedProbes, snapshotTtlSeconds: 120, profileTtlSeconds: 900, holderMaxAgeSeconds: 3_600,
  requestSpacingMs: 150,
};
type Limits = typeof defaults;
type Sides = { buyUsd: number; sellUsd: number };
const flow = () => ({ buyUsd: 0, sellUsd: 0, netUsd: 0, buyTrades: 0, sellTrades: 0 });
type Flow = ReturnType<typeof flow>;
export type CohortFlows = Record<Cohort, Flow>;
type WhaleSource = { snapshot: Promise<WhaleSnapshot | null>; live: boolean };
export type FreshCandidate = { wallet: string; volumeUsd: number; classified: boolean };
/** Resolves cutoff-relative Fresh evidence. `older` holds wallets already proven older by reused evidence. */
export type FreshSource = (candidates: readonly FreshCandidate[], older: ReadonlySet<string>, cutoff: number)
  => Promise<{ classes: ReadonlyMap<string, FreshClass>; cacheHits: number; lookups: number; selected: number }>;
type AnalysisInput = { mint: string; window?: AnalysisWindow; asOf?: number; evidence?: CohortEvidence;
  /** TASK-046: same-pool USD reference that permits measured refinement up to `tradeCeiling`; `deadline` (ms) stops new pages. */
  reference?: () => Promise<Reference | null>; deadline?: number;
  onPreliminary?: (preview: { initial: Readonly<Record<string, unknown>> & { coverage: { coveredShare: number } }; timeline: { all: [number, number, number][]; coverage: number[] } }) => void };

export function explainCohorts(totals: Sides, totalsByCohort: CohortFlows, dominance?: { buyTrades: number; sellTrades: number; minSideTrades: number; side?: 'buy' | 'sell'; sampledWhales?: boolean }) {
  const eligible = (['sellUsd', 'buyUsd'] as const).filter((side) => totals[side] > 0 &&
    (!dominance || ((!dominance.side || `${dominance.side}Usd` === side)
      && dominance[side === 'buyUsd' ? 'buyTrades' : 'sellTrades'] >= dominance.minSideTrades)) &&
    classified.reduce((sum, cohort) => sum + totalsByCohort[cohort][side], 0) / totals[side] >= 0.70);
  if (dominance && !eligible.length) return null;
  if (!totals.buyUsd && !totals.sellUsd) return 'No measurable swap volume was observed in this window.';
  if (!eligible.length) return 'Wallet classification coverage is insufficient for a reliable conclusion.';
  eligible.sort((a, b) => totals[b] - totals[a]);
  for (const side of eligible) {
    const dominant = leading.find((cohort) => totalsByCohort[cohort][side] / totals[side] >= 0.50);
    const direction = side === 'sellUsd' ? 'sell' : 'buy';
    if (dominant) {
      const name = dominant === 'whales' && dominance?.sampledWhales ? 'Sampled Whale wallets' : labels[dominant];
      return `${name} account for ${Math.floor(totalsByCohort[dominant][side] / totals[side] * 100)}% of observed ${direction} volume.`;
    }
  }
  if (dominance) return null;
  return `Observed ${eligible[0] === 'sellUsd' ? 'selling' : 'buying'} is spread across wallet groups.`;
}

export function createFlowEngine(options: {
  apiKey: string;
  cache?: FlowCache;
  limits?: Partial<Limits>;
  runtimeLimited?: boolean;
  activityRules?: Partial<ActivityRules>;
  recordAttempt?: (endpoint: string, path: string) => Promise<void | boolean>;
  request?: typeof fetch;
  now?: () => number;
  skipHolderLookup?: boolean;
  maxRetryDelayMs?: number;
  intervals?: IntervalCache;
  /** TASK-046 persistent swap-history cache. */
  store?: SwapStore;
  /** Inclusive USD floor for wallet-flow swaps (default `minimumSwapUsd`); 0 collects every swap. */
  minUsd?: number;
}) {
  const limits = { ...defaults, ...options.limits };
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value < 0) throw new RangeError('Invalid analysis limit: ' + name);
  }
  if (limits.walletLimit > 30 || limits.hardRequests < 1 || limits.hardRequests > 250 || limits.tradeCeiling > 200 || limits.tradeRows > 60_000 || limits.targetRequests < 1
    || limits.concurrency < 1 || limits.concurrency > 5 || !limits.tradePages || limits.tradePages > 60 || !limits.recentPages || !limits.walletPages || limits.walletDatedProbes > maxDatedProbes) {
    throw new RangeError('Analysis limits exceed supported bounds');
  }
  const rules = { ...activityDefaults, ...options.activityRules };
  for (const name of ['minTrades', 'minSideTrades', 'spreadWallets', 'repeatTrades'] as const) {
    if (!Number.isSafeInteger(rules[name]) || rules[name] < 1) throw new RangeError('Invalid activity rule: ' + name);
  }
  for (const name of ['minAttributedShare', 'singleShare', 'topThreeShare', 'spreadTopFiveShare'] as const) {
    if (!Number.isFinite(rules[name]) || rules[name] < 0 || rules[name] > 1) throw new RangeError('Invalid activity rule: ' + name);
  }
  if (!Number.isFinite(rules.imbalanceRatio) || rules.imbalanceRatio <= 1) throw new RangeError('Invalid activity imbalance ratio');
  const now = options.now ?? (() => Date.now() / 1_000);
  const cache = options.cache ?? memoryFlowCache();
  let activeRequests = 0;
  const waiting: (() => void)[] = [];
  function limitConcurrency(request: Get): Get {
    return async (...args) => {
      if (activeRequests < limits.concurrency) activeRequests++;
      else await new Promise<void>((resolve) => waiting.push(resolve));
      try {
        return await request(...args);
      } finally {
        const next = waiting.shift();
        if (next) next();
        else activeRequests--;
      }
    };
  }

  async function begin(input: AnalysisInput) {
    const started = performance.now();
    const parsedMint = address(input.mint);
    const window = input.window ?? '15M';
    const current = now();
    const to = input.asOf ?? Math.floor(current);
    if (!parsedMint || !Object.hasOwn(windows, window) || !Number.isSafeInteger(to) || to > current || to < windows[window]) {
      throw new RangeError('Invalid analysis mint, window or time');
    }
    const mint = parsedMint;
    const from = to - windows[window];
    const minUsd = options.minUsd ?? minimumSwapUsd;
    const api = client(options.apiKey, 0, options.recordAttempt ?? (async () => {}), options.request, {
      maxAttempts: options.runtimeLimited ? Infinity : limits.hardRequests, spacingMs: limits.requestSpacingMs, maxRetryDelayMs: options.maxRetryDelayMs, stopOnReservationDenied: !options.runtimeLimited,
    });
    const get = limitConcurrency(api.get);
    const tokenPath = network + '/tokens/' + mint;
    const stored = await cache.getSnapshot(mint, from, to, current);
    // A cached dataset serves this threshold only if it was collected at or below it; its rows are re-filtered exactly.
    const cached = stored && (stored.minUsd ?? 0) <= minUsd ? { ...stored, minUsd: minUsd || undefined, page: { ...stored.page,
      rows: stored.page.rows.filter((row) => { const usd = number(attrs(row).volume_in_usd); return !minUsd || usd === null || usd >= minUsd; }) } } : undefined;
    let snapshot: TradeSnapshot;
    let segments: Segment[] = [];
    type Scope = Omit<Collection, 'rows' | 'pages' | 'termination'>;
    let collection: Scope;
    if (cached) {
      snapshot = cached;
      collection = { covered: [[from, to]], mode: 'complete', slices: 0, reusedIntervals: 1, unorderedRows: 0,
        outsideRows: 0, unreliableRanges: 0, crossConflicts: 0, minUsd, significant: null };
    } else {
      // Newest pages first, then bounded historical ranges when the window allows more pages than the first stage.
      const collected = await collectTrades(get, tokenPath + '/trades/range', from, to, {
        pages: limits.tradePages, firstPages: Math.min(limits.recentPages, limits.tradePages),
        bucketSeconds: bucketSeconds[window], concurrency: limits.concurrency, mint, now: Math.floor(current),
        cache: options.intervals, minUsd, volumeFirst: minUsd > 0,
        store: options.store, reference: input.reference, ceiling: limits.tradeCeiling || undefined, deadline: input.deadline,
        maxRows: limits.tradeRows || undefined, runtimeLimited: options.runtimeLimited,
        // Preliminary results: the newest pages only, published apart from (and never as) the final dataset.
        onFirstStage: input.onPreliminary && (({ rows, pages, termination, ...scope }) => {
          const preview = measure({ rows, pages, termination }, scope, false);
          input.onPreliminary!({ initial: preview.initial, timeline: { ...bucketFlows(preview.observed, from, to, bucketSeconds[window]),
            coverage: bucketCoverage(scope.covered, from, to, bucketSeconds[window]) } });
        }),
      });
      const { rows, pages, termination, segments: fresh, ...rest } = collected;
      collection = rest;
      segments = fresh ?? [];
      snapshot = { mint, from, to, ...(minUsd && { minUsd }), expiresAt: now() + limits.snapshotTtlSeconds, page: { rows, pages, termination } };
      if (termination === 'last_page') await cache.putSnapshot(snapshot);
    }
    const cachedSubset = !!cached && (cached.from !== from || cached.to !== to);
    const { all, trades, conflictingIds, grossByWallet, unattributed, observed, totals, coverage, tradeCoverage, initial,
      immediate, label } = measure(snapshot.page, collection, cachedSubset);

  /** Aggregates one swap dataset. The preliminary and the final dataset use exactly this code. */
  function measure(source: TradeSnapshot['page'], collection: Scope, cachedSubset: boolean) {
    const coveredSeconds = collection.covered.reduce((sum, [a, b]) => sum + b - a + 1, 0);
    const { all, trades, conflictingIds, duplicateRows } = normalizeTrades(source, mint, from, to, undefined, cachedSubset);
    const grossByWallet = new Map<string, Flow>();
    const unattributed = flow();
    const observed: ObservedTrade[] = [];
    let earliest = Infinity;
    let latest = -Infinity;
    let missingUsd = 0;
    let missingDirection = 0;
    let excludedDirectionUsd = 0;
    for (const trade of trades) {
      earliest = Math.min(earliest, trade.timestamp!);
      latest = Math.max(latest, trade.timestamp!);
      if (!trade.direction) {
        missingDirection++;
        excludedDirectionUsd += trade.usd ?? 0;
      }
      if (trade.usd === null) missingUsd++;
      if (!trade.direction || trade.usd === null) continue;
      observed.push({ id: trade.id!, wallet: trade.wallet, usd: trade.usd, side: trade.direction, time: iso(trade.timestamp) });
      let group = unattributed;
      if (trade.wallet) {
        group = grossByWallet.get(trade.wallet) ?? flow();
        grossByWallet.set(trade.wallet, group);
      }
      if (trade.direction === 'buy') { group.buyUsd += trade.usd; group.buyTrades++; }
      else { group.sellUsd += trade.usd; group.sellTrades++; }
    }
    const totals = { ...unattributed, uniqueBuyers: 0, uniqueSellers: 0, uniqueWallets: grossByWallet.size, measurableTrades: 0 };
    const activityWallets = [...grossByWallet].map(([wallet, amounts]) => {
      totals.buyUsd += amounts.buyUsd;
      totals.sellUsd += amounts.sellUsd;
      totals.buyTrades += amounts.buyTrades;
      totals.sellTrades += amounts.sellTrades;
      if (amounts.buyTrades) totals.uniqueBuyers++;
      if (amounts.sellTrades) totals.uniqueSellers++;
      return { wallet, ...amounts, netUsd: amounts.buyUsd - amounts.sellUsd };
    });
    totals.netUsd = totals.buyUsd - totals.sellUsd;
    totals.measurableTrades = totals.buyTrades + totals.sellTrades;

    const excludedIdentityOrTime = all.filter((trade) => !trade.id || conflictingIds.has(trade.id) || trade.timestamp === null).length;
    const outsideWindow = all.filter((trade) => trade.timestamp !== null && (trade.timestamp < from || trade.timestamp > to)).length;
    const coverage = !source.pages ? 'unavailable'
      : source.termination === 'last_page' && !excludedIdentityOrTime && !missingUsd && !missingDirection && !outsideWindow
        ? 'complete_indexed' : 'partial';
    const tradeCoverage = Object.freeze({
      trades: coverage, requested: Object.freeze({ from: iso(from), to: iso(to) }),
      earliest: iso(Number.isFinite(earliest) ? earliest : null), latest: iso(Number.isFinite(latest) ? latest : null),
      latestAgeSeconds: Number.isFinite(latest) ? Math.max(0, now() - latest) : null,
      cached: !!cached, pages: source.pages, termination: source.termination, rawRows: all.length, observedTrades: trades.length,
      duplicateRows, conflictingIds: new Set(all.filter((trade) => trade.id && conflictingIds.has(trade.id)).map((trade) => trade.id)).size,
      excludedIdentityOrTime, outsideWindow, missingUsd, missingDirection,
      excludedDirectionUsd, unattributedBuyUsd: unattributed.buyUsd, unattributedSellUsd: unattributed.sellUsd,
      // Exact time scope of the swap dataset: every aggregate, ranking and timeline below uses only these spans.
      collection: collection.mode, covered: collection.covered.map(([a, b]) => [iso(a), iso(b)] as [string, string]),
      coveredShare: Math.min(1, Math.round(coveredSeconds / (to - from + 1) * 1000) / 1000),
      // Wallet flow counts swaps of at least minUsd (inclusive); market volume, prices and liquidity stay unfiltered.
      minUsd: collection.minUsd,
      ...(collection.monetary && { monetary: collection.monetary }),
      // Per-threshold time share only (spans stay in the collection): every swap of at least minUsd over that share.
      ...(collection.tiers && { tiers: collection.tiers.map(({ minUsd, covered }) => ({ minUsd,
        coveredShare: Math.min(1, Math.round(covered.reduce((sum, [a, b]) => sum + b - a + 1, 0) / (to - from + 1) * 1000) / 1000) })) }),
      ...(collection.significant && { significant: { minUsd: collection.significant.minUsd, pages: collection.significant.pages,
        covered: collection.significant.covered.map(([a, b]) => [iso(a), iso(b)] as [string, string]) } }),
      slices: collection.slices, reusedIntervals: collection.reusedIntervals, unorderedRows: collection.unorderedRows,
      outsideRows: collection.outsideRows, unreliableRanges: collection.unreliableRanges, crossConflicts: collection.crossConflicts,
    });
    const label = insightCoverage(tradeCoverage, to - from);
    const activity = measureActivity(activityWallets, observed, totals, unattributed, rules);
    const immediate = explainActivity(activity, rules, coverage);
    const initial = Object.freeze({
      mint, window, totals: Object.freeze(totals), coverage: tradeCoverage, activity,
      insight: withCoverageWarning(immediate.text, label), insightKind: immediate.kind,
      requestCount: api.report().attempted, elapsedMs: Math.round(performance.now() - started),
    });
    return { all, trades, conflictingIds, grossByWallet, unattributed, observed, totals, coverage, tradeCoverage, initial, immediate, label };
  }
    const verifiedOwners = new Set(input.evidence?.verifiedIndividualOwners);
    const holderAuthorities = new Map(input.evidence?.holderAuthorities);
    const exclusions = new Set(input.evidence?.poolOrProgramAccounts);

    async function complete(cacheOnly = false, verifiedMembership?: Membership,
      holderSource?: WhaleSource, freshSource?: FreshSource) {
      for (const trade of trades) if (trade.pool) exclusions.add(trade.pool);
      const legacyWhales = grossByWallet.size && !options.skipHolderLookup && !holderSource
        ? { ...await whaleEvidence(get, mint, exclusions, to, now(), limits.holderMaxAgeSeconds, verifiedOwners, holderAuthorities), timing: null }
        : { status: 'unavailable' as const, wallets: new Set<string>(), returned: 0, snapshot: 'unavailable', updatedAt: null, unresolved: null, excluded: 0, timing: null, reason: options.skipHolderLookup ? 'ownership_unverified' : 'no_attributed_wallets' };

      const prioritized = [...grossByWallet].filter(([, f]) => f.buyUsd > 0 || f.sellUsd > 0)
        .sort(([a, x], [b, y]) => (y.buyUsd + y.sellUsd) - (x.buyUsd + x.sellUsd) || compareText(a, b));
      // TASK-047: Volume Makers from the observed swaps only, inside spans proven per USD threshold. No provider requests.
      const volumeStarted = performance.now();
      const volumeTrades: VolumeTrade[] = [];
      for (const trade of trades) {
        if (!trade.wallet || !trade.direction || trade.usd === null) continue;
        volumeTrades.push({ id: trade.id!, wallet: trade.wallet, signature: trade.signature, time: trade.timestamp!, side: trade.direction,
          usd: trade.usd, tokens: trade.direction === 'buy' ? trade.toAmount : trade.fromAmount, pool: trade.pool });
      }
      const tiers: CoverageTier[] = collection.tiers?.map(({ minUsd, covered }) => ({ minUsd, spans: covered }))
        ?? [{ minUsd: collection.minUsd, spans: collection.covered },
          ...(collection.significant ? [{ minUsd: collection.significant.minUsd, spans: collection.significant.covered }] : [])];
      const volume = assessVolumeMakers(volumeTrades, tiers);
      const volumeMakers = new Set<string>();
      const uncertainTurnover = new Set<string>();
      const volumeReasons: Record<string, number> = {};
      const volumeThresholds: Record<string, number> = {};
      for (const [wallet, found] of volume.results) {
        if (found.verdict === 'uncertain') uncertainTurnover.add(wallet);
        if (found.verdict !== 'volume_maker') continue;
        volumeMakers.add(wallet);
        for (const reason of found.reasons) volumeReasons[reason] = (volumeReasons[reason] ?? 0) + 1;
        volumeThresholds[found.minUsd ?? 0] = (volumeThresholds[found.minUsd ?? 0] ?? 0) + 1;
      }
      const volumeMs = Math.round((performance.now() - volumeStarted) * 10) / 10;
      const experienced = new Set<string>();
      const baselineExperienced = new Set<string>();
      const olderSwap = new Set<string>();
      const failures: Partial<Record<WalletReason, number>> = {};
      const shortfalls: Record<string, number> = {};
      let datedPages = 0;
      function recordWallet(wallet: string, evidence: { qualified: boolean; baselineQualified: boolean; conclusive: boolean; reason: WalletReason; shortfalls: string[]; earliest: number | null }) {
        if (evidence.qualified) experienced.add(wallet);
        // An indexed swap more than seven days before the cutoff excludes Fresh without a provider request.
        if (evidence.qualified || (evidence.earliest !== null && evidence.earliest < to - freshSeconds)) olderSwap.add(wallet);
        if (evidence.baselineQualified) baselineExperienced.add(wallet);
        if (evidence.conclusive) conclusive++;
        failures[evidence.reason] = (failures[evidence.reason] ?? 0) + 1;
        for (const key of evidence.shortfalls) shortfalls[key] = (shortfalls[key] ?? 0) + 1;
      }
      const pending: string[] = [];
      let cacheHits = 0;
      let conclusive = 0;
      // The profile cache only saves lookups: a slow or failed read counts as misses instead of failing classification.
      const cachedWallets = await cache.getWallets?.(prioritized.map(([wallet]) => wallet), to).catch(() => undefined);
      for (const [wallet] of prioritized) {
        const profile = cachedWallets ? cachedWallets.get(wallet) : await cache.getWallet(wallet).catch(() => undefined);
        if (profile && profile.expiresAt > current && profile.checkedThrough <= to
          && (profile.qualified ? profile.earliest !== null && profile.earliest >= to - walletLookback : profile.checkedThrough === to)) {
          recordWallet(wallet, profile);
          cacheHits++;
        } else {
          pending.push(wallet);
        }
      }
      // Volume Makers outrank Organic, so their history lookups go last; the order is otherwise unchanged.
      pending.sort((a, b) => Number(volumeMakers.has(a)) - Number(volumeMakers.has(b)));
      // Trade pagination takes precedence. Wallet work uses the remaining soft target, counting retries.
      if (!options.runtimeLimited) api.limitAttempts(limits.targetRequests);
      let nextWallet = 0;
      const maxWallets = cacheOnly ? 0 : Math.min(limits.walletLimit, pending.length);
      async function enrich() {
        while (nextWallet < maxWallets && api.remainingAttempts() > 0) {
          const wallet = pending[nextWallet++];
          const result = await walletHistory(get, wallet, to, limits.walletPages, limits.walletDatedProbes);
          recordWallet(wallet, result);
          datedPages += result.datedPages;
          if (result.cacheable) {
            await cache.putWallet({ wallet, checkedThrough: to, expiresAt: now() + limits.profileTtlSeconds,
              earliest: result.earliest, qualified: result.qualified, conclusive: result.conclusive,
              baselineQualified: result.baselineQualified, reason: result.reason, shortfalls: result.shortfalls });
          }
        }
      }
      await Promise.all(Array.from({ length: Math.min(limits.concurrency, maxWallets) }, enrich));

      const [membership, sampled] = await Promise.all([
        typeof verifiedMembership === 'function' ? verifiedMembership() : verifiedMembership, holderSource?.snapshot,
      ]);
      const whales = holderSource ? sampledWhaleEvidence(sampled ?? null, to, now(), exclusions, holderSource.live) : legacyWhales;
      const verifiedStart = membership?.tradingStart ?? input.evidence?.verifiedTradingStart;
      let launchSnapshot: TradeSnapshot | undefined = snapshot;
      if (!membership && verifiedStart !== undefined && Number.isFinite(verifiedStart) && verifiedStart + 300 <= to
        && (verifiedStart < snapshot.from || snapshot.page.termination !== 'last_page')) {
        launchSnapshot = await cache.getSnapshot(mint, verifiedStart, verifiedStart + 300, current);
      }
      const early = membership && membership.tradingStart + (membership.windowSeconds ?? 300) <= to
        ? { status: 'available' as const, wallets: new Set(membership.wallets), reason: 'verified' }
        : earlyBuyers(launchSnapshot, mint, verifiedStart, to);

      // Fresh runs after the higher-priority groups are known, so lookups target unclassified volume.
      // Organic: Frequent qualification without Volume Maker or uncertain turnover evidence in the observed swaps.
      const organic = new Set([...experienced].filter((wallet) => !volumeMakers.has(wallet) && !uncertainTurnover.has(wallet)));
      const higher = new Set([...early.wallets, ...whales.wallets, ...volumeMakers, ...organic]);
      const freshEvidence = freshSource && prioritized.length ? await freshSource(prioritized.map(([wallet, f]) =>
        ({ wallet, volumeUsd: f.buyUsd + f.sellUsd, classified: higher.has(wallet) })), olderSwap, to).catch(() => null) : null;
      const fresh = new Set<string>();
      const freshCounts = { older: 0, unknown: 0 };
      for (const [wallet] of prioritized) {
        const found = olderSwap.has(wallet) ? 'older' : freshEvidence?.classes.get(wallet) ?? 'unknown';
        if (found === 'fresh') fresh.add(wallet);
        else freshCounts[found]++;
      }
      const byCohort: CohortFlows = {
        early_buyers: flow(), whales: flow(), volume_makers: flow(), experienced: flow(), fresh: flow(), others_unknown: { ...unattributed },
      };
      const membershipsByCohort = { early_buyers: early.wallets, whales: whales.wallets, volume_makers: volumeMakers, experienced: organic, fresh };
      const wallets = [...grossByWallet].map(([wallet, amounts]) => {
        const memberships = classified.filter((cohort) => membershipsByCohort[cohort].has(wallet));
        const primary = memberships[0] ?? 'others_unknown';
        const sum = byCohort[primary];
        sum.buyUsd += amounts.buyUsd;
        sum.sellUsd += amounts.sellUsd;
        sum.buyTrades += amounts.buyTrades;
        sum.sellTrades += amounts.sellTrades;
        return { wallet, primary, secondary: memberships.slice(1), ...amounts, netUsd: amounts.buyUsd - amounts.sellUsd };
      });
      for (const cohort of cohorts) byCohort[cohort].netUsd = byCohort[cohort].buyUsd - byCohort[cohort].sellUsd;
      const baselineWallets = wallets.filter(({ wallet }) => early.wallets.has(wallet) || whales.wallets.has(wallet) || baselineExperienced.has(wallet));
      const historicalCohorts = whales.timing === 'after_cutoff' ? { ...byCohort, whales: flow() } : byCohort;
      // Materially sampled datasets support observed-activity statements only, never cohort dominance.
      const historical = totals.measurableTrades >= rules.minTrades && label !== 'sampled'
        ? explainCohorts(totals, historicalCohorts, { ...totals, minSideTrades: rules.minSideTrades,
          side: 'side' in immediate ? immediate.side : undefined, sampledWhales: whales.timing === 'at_or_before_cutoff' }) : null;
      const { attempted, estimatedCredits, latencyMs, stop, attempts } = api.report();
      return {
        mint, window,
        totals: initial.totals,
        activity: initial.activity,
        initialInsight: initial.insight,
        initialInsightKind: initial.insightKind,
        cohorts: Object.fromEntries(cohorts.map((cohort) => {
          const f = byCohort[cohort];
          return [cohort, { ...f, buyShare: ratio(f.buyUsd, totals.buyUsd), sellShare: ratio(f.sellUsd, totals.sellUsd) }];
        })) as Record<Cohort, Flow & { buyShare: number | null; sellShare: number | null }>,
        wallets,
        topWallets: [...wallets].sort((a, b) => Math.abs(b.netUsd) - Math.abs(a.netUsd) || compareText(a.wallet, b.wallet)).slice(0, 5),
        coverage: {
          ...tradeCoverage,
          baselineBuyShare: ratio(baselineWallets.reduce((sum, w) => sum + w.buyUsd, 0), totals.buyUsd),
          baselineSellShare: ratio(baselineWallets.reduce((sum, w) => sum + w.sellUsd, 0), totals.sellUsd),
          classifiedBuyShare: ratio(classified.reduce((s, c) => s + byCohort[c].buyUsd, 0), totals.buyUsd),
          classifiedSellShare: ratio(classified.reduce((s, c) => s + byCohort[c].sellUsd, 0), totals.sellUsd),
        },
        evidence: {
          earlyBuyers: { status: early.status, reason: early.reason, verifiedStart: Number.isFinite(verifiedStart) ? iso(verifiedStart!) : null, wallets: early.wallets.size },
          whales: { status: whales.status, reason: whales.reason, excluded: whales.excluded, snapshot: whales.snapshot, updatedAt: whales.updatedAt, returned: whales.returned,
            verified: whales.wallets.size, unresolved: whales.unresolved, timing: whales.timing },
          experienced: { status: !conclusive ? 'unavailable' : conclusive < prioritized.length ? 'partial' : 'available',
            selected: nextWallet, cacheHits, conclusive, qualifying: experienced.size, baselineQualifying: baselineExperienced.size,
            eligible: prioritized.length, unselected: pending.length - nextWallet, datedPages, reasons: failures, shortfalls,
            withheldVolumeMakers: [...experienced].filter((wallet) => volumeMakers.has(wallet)).length,
            withheldUncertain: [...experienced].filter((wallet) => uncertainTurnover.has(wallet) && !volumeMakers.has(wallet)).length },
          volumeMakers: { identified: volumeMakers.size, uncertain: uncertainTurnover.size, evaluated: volume.evaluated, sampled: label === 'sampled',
            insufficient: volume.verdicts.insufficient, reasons: volumeReasons, thresholds: volumeThresholds, cpuMs: volumeMs,
            // Non-additive: every wallet with the pattern, including Early Buyers and Whales whose primary group ranks higher.
            labeledBuyUsd: [...volumeMakers].reduce((sum, wallet) => sum + grossByWallet.get(wallet)!.buyUsd, 0),
            labeledSellUsd: [...volumeMakers].reduce((sum, wallet) => sum + grossByWallet.get(wallet)!.sellUsd, 0) },
          fresh: freshEvidence ? { status: 'checked' as const, identified: fresh.size, older: freshCounts.older, unknown: freshCounts.unknown,
            eligible: prioritized.length, cacheHits: freshEvidence.cacheHits, lookups: freshEvidence.lookups, selected: freshEvidence.selected,
            reusedSwapEvidence: olderSwap.size } : { status: freshSource && prioritized.length ? 'failed' as const : 'unavailable' as const,
            identified: 0, older: 0, unknown: 0, eligible: prioritized.length, cacheHits: 0, lookups: 0, selected: 0, reusedSwapEvidence: 0 },
        },
        insight: coverage !== 'unavailable' && historical ? withCoverageWarning(historical, label) : initial.insight,
        insightSource: historical ? 'cohort' : 'activity',
        timing: { flowsReadyMs: initial.elapsedMs, totalMs: Math.round(performance.now() - started), requestLatencyMs: latencyMs },
        api: { attempted, estimatedCredits, stop, errors: attempts.filter((attempt) => attempt.error) },
      };
    }
    let final: ReturnType<typeof complete> | undefined;
    async function datasetId() {
      const ordered = [...observed].sort((a, b) => compareText(a.id, b.id));
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(ordered)));
      return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
    }
    const bucketCovered = coverage === 'complete_indexed' ? undefined
      : bucketCoverage(collection.covered, from, to, bucketSeconds[window]);
    /** Observed measurable USD of swaps in one pool over [from, until): the numerator for a same-pool candle comparison. */
    const poolVolume = (pool: string, start: number, until: number) => trades.reduce((sum, trade) => trade.pool === pool
      && trade.direction && trade.usd !== null && trade.timestamp! >= start && trade.timestamp! < until ? sum + trade.usd : sum, 0);
    return { initial, datasetId, requestReport: api.report, poolVolume, segments: () => segments,
      timeline: (wallets?: ReadonlyArray<{ wallet: string; primary: FlowGroup }>) =>
        ({ ...bucketFlows(observed, from, to, bucketSeconds[window], wallets), ...(bucketCovered && { coverage: bucketCovered }) }),
      enrich: (cacheOnly = false, membership?: Membership, holders?: WhaleSource, fresh?: FreshSource) =>
        final ??= complete(cacheOnly, membership, holders, fresh) };
  }

  return { begin, analyze: async (input: AnalysisInput) => (await begin(input)).enrich() };
}
