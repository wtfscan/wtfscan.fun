import { shareOf } from '../_shared/activity.ts';
import { createFlowEngine, type AnalysisWindow } from '../_shared/capital-flow.ts';
import { client } from '../_shared/coingecko.ts';
import type { FlowCache } from '../_shared/flow-cache.ts';
import { bucketSeconds, type Timeline } from '../_shared/timeline.ts';
import { iso, windows } from '../_shared/trades.ts';
import type { Database, Job } from './database.ts';
import { publicWindows } from '../_shared/public-windows.ts';
import { movementDefaults, selectTimeframe } from './timeframe.ts';
import { fetchChart, fetchMetadata, mintAddress, reportedMovement, type Chart, type JobMarket } from './market.ts';
import { loadWhales } from './whales.ts';
import { whaleMethodology } from '../_shared/whale-holders.ts';
import { loadEarlyBuyers, methodology } from './early-buyers.ts';
import { freshSource } from './fresh.ts';
import { freshMethodology } from '../_shared/fresh-wallets.ts';
import { settleSeconds, type Reference } from '../_shared/collect.ts';
import { databaseStore } from '../_shared/swap-cache.ts';
import { walletModel } from '../_shared/volume-makers.ts';

import { present, priceAwareInsight } from '../_shared/present.ts';
export { present };

/** Newest-pages result published while history is still being collected. Never final, never saved. */
export type PreliminarySnapshot = { result: ReturnType<typeof present>; timeline: Pick<Timeline, 'bucketSeconds' | 'all' | 'coverage'> };

export type InitialSnapshot = {
  result: ReturnType<typeof present>;
  chart: Chart | null;
  datasetId: string;
  timeline?: Pick<Timeline, 'bucketSeconds' | 'all' | 'coverage'>;
};

export function settings(env: (key: string) => string | undefined) {
  function limit(key: string, fallback: number, max: number) {
    const value = env(key);
    if (value === undefined) return fallback;
    if (!/^\d+$/.test(value) || Number(value) > max) throw new Error('invalid_budget_configuration');
    return Number(value);
  }
  const secrets = env('SUPABASE_SECRET_KEYS');
  const secret = secrets ? (JSON.parse(secrets) as Record<string, string>).default : undefined;
  return {
    url: env('SUPABASE_URL') ?? '', secret: secret ?? env('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    key: env('COINGECKO_API_KEY') ?? '',
    automaticEarlyBuyers: env('WTFSCAN_AUTOMATIC_EARLY_BUYERS') === 'true',
    workerToken: env('WTFSCAN_EARLY_BUYERS_TOKEN') ?? '',
    whaleKey: env('WTFSCAN_WHALES') === 'true' ? env('HELIUS_API_KEY') ?? '' : '',
    freshKey: env('WTFSCAN_FRESH_WALLETS') === 'true' ? env('HELIUS_API_KEY') ?? '' : '',
    // The legacy zero setting still acts as the emergency stop and validation-mode gate.
    daily: env('WTFSCAN_DAILY_ON_DEMAND_LIMIT') === '0' ? 0 : null as number | null,
    validation: limit('WTFSCAN_M2_VALIDATION_LIMIT', 0, 150),
    thresholds: Object.fromEntries(publicWindows.map((window) => {
      const value = env(window === '5M' || window === '15M'
        ? 'WTFSCAN_SCANNER_CHANGE_' + window : 'WTFSCAN_SMART_CHANGE_' + window);
      const threshold = value === undefined ? movementDefaults[window] : Number(value);
      if (!Number.isFinite(threshold) || threshold < 1 || threshold > 1000) throw new Error('invalid_movement_threshold');
      return [window, threshold];
    })) as typeof movementDefaults,
  };
}
type Config = ReturnType<typeof settings>;

/**
 * TASK-042 per-analysis allocation inside the unchanged 100-attempt job ceiling. Short windows keep the original
 * 12-page sample and 56-attempt target. Longer windows spend up to 48 trade pages (4 newest, then historical
 * ranges) only while the window stays uncovered, and keep the same ~42-attempt wallet classification reserve.
 */
export function collectionPlan(window: Job['window'], highCoverage = false) {
  // TASK-046: explicitly requested public analyses of long windows may refine up to 200 trade pages, measured against
  // same-pool candles, inside a 250-attempt job ceiling that keeps the ~45-attempt wallet classification reserve.
  // `rows` keeps one invocation inside the Free plan's 2 s CPU limit (measured in production: 834 ms CPU for a 13.2k-swap run including classification and cache writes; a 39k-swap run was stopped at 2.2 s).
  if (windows[window] >= 3_600 && highCoverage) return { tradePages: 48, recentPages: 4, target: 245, ceiling: 200, hard: 250, rows: 21_000 };
  return windows[window] >= 3_600
    ? { tradePages: 48, recentPages: 4, target: 90, ceiling: 0, hard: 100, rows: 0 }
    : { tradePages: 12, recentPages: 12, target: 56, ceiling: 0, hard: 100, rows: 0 };
}
/** Measured monetary reference: whole selected-pool USD candles inside the window (same pool, currency and bounds). */
export function candleReference(chart: Chart | null | undefined, cutoff: number, seconds: number): Reference | null {
  const interval = chart?.intervalSeconds ?? 0;
  if (!chart || chart.coverage !== 'complete' || chart.currency !== 'usd' || interval <= 0) return null;
  const candles = chart.candles.filter(([time]) => time >= cutoff - seconds && time + interval <= cutoff + 1)
    .map(([time, , , , , usd]) => [time, usd] as [number, number]);
  return candles.length ? { pool: chart.pool, interval, candles } : null;
}
/** Collection stops issuing trade pages this long before the job deadline, leaving time to classify and publish. */
const classificationReserveMs = 45_000;

function providerIssue(stop: string | null, errors: { status: number | null; error?: string }[]) {
  if (stop === 'shared_attempt_budget_exhausted') return 'analysis_budget_exhausted';
  if (stop === 'payment_or_quota' || stop === 'reported_quota_exhausted') return 'provider_quota';
  if (stop === 'authentication' || stop === 'account_access_forbidden') return 'provider_unavailable';
  if (errors.some(({ status }) => status === 429)) return 'provider_rate_limited';
  if (errors.some(({ status, error }) => status === null || status === 408 || error === 'response_body_timeout')) {
    return 'provider_timeout';
  }
  if (errors.length) return 'provider_unavailable';
  return null;
}

function collectionIssue(coverage: { monetary?: { stop: string } | null }) {
  switch (coverage.monetary?.stop) {
    case 'row_budget': return 'trade_cpu_row_limit';
    case 'time': return 'trade_collection_time_limit';
    case 'cursor_invalid': return 'trade_cursor_invalid';
    default: return null;
  }
}

function usage(report: ReturnType<ReturnType<typeof client>['report']>) {
  const statuses: Record<string, number> = {};
  for (const { endpoint, status, error } of report.attempts) {
    const bucket = [endpoint, status ?? 'network', error].filter(Boolean).join(':');
    statuses[bucket] = (statuses[bucket] ?? 0) + 1;
  }
  return { attempted: report.attempted, estimatedCredits: report.estimatedCredits, stop: report.stop, statuses };
}

// Wake the authenticated worker after a user search queues eligible verification. The worker's
// single database lease still serializes execution, so duplicate wakes only find no claimable work.
async function dispatchWorker(config: Config, request: typeof fetch) {
  if (!config.workerToken || !config.url) return;
  await request(config.url + '/functions/v1/early-buyers-worker', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(55_000),
    headers: { 'content-type': 'application/json', 'x-wtfscan-early-buyers-token': config.workerToken }, body: '{}',
  }).then((reply) => reply.body?.cancel()).catch(() => {});
}

async function work(config: Config, db: Database, job: Job, providerRequest: typeof fetch,
  background?: (task: Promise<void>) => void, searched = false) {
  const request: typeof fetch = async (input, init) => {
    const reply = await providerRequest(input, init);
    if (reply.status === 429 && String(input instanceof Request ? input.url : input).startsWith('https://pro-api.coingecko.com/')) {
      await db.noteRateLimit().catch(() => {});
    }
    return reply;
  };
  const started = Date.now();
  let initial = job.initial;
  let reservationFailure: string | null = null;
  // Leave room for publication, JSON serialization and the platform wall-clock shutdown.
  const deadline = Math.min(Date.parse(job.lease_until) - 20_000, Date.now() + 115_000);
  const uncapped = searched && config.daily === null;
  const daily = uncapped ? null : config.daily ?? 6000;
  async function reserve(localDeadline = deadline) {
    if (reservationFailure) return false;
    if (Date.now() >= localDeadline) {
      if (localDeadline === deadline) reservationFailure ??= 'worker_time_limit';
      return false;
    }
    try {
      let status = await db.reserve(job, daily, config.validation);
      // The project-wide minute ceiling is transient: wait for the next slot instead of failing the job.
      while (status === 'rate_limited' && Date.now() + 2_000 < localDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        status = await db.reserve(job, daily, config.validation);
      }
      if (status === 'ok') return true;
      if (localDeadline === deadline || (uncapped && status !== 'rate_limited')) reservationFailure ??= status;
    } catch {
      if (localDeadline === deadline || uncapped) reservationFailure ??= 'reservation_unavailable';
    }
    return false;
  }
  const cache: FlowCache = {
    async getSnapshot() { return undefined; },
    async putSnapshot() {},
    async getWallet() { return undefined; },
    async getWallets(wallets, cutoff) {
      // Keep PostgREST result limits independent of how many distinct swaps were indexed.
      const profiles = [];
      for (let offset = 0; offset < wallets.length; offset += 500) {
        profiles.push(...await db.wallets(wallets.slice(offset, offset + 500), cutoff));
      }
      return new Map(profiles.map((profile) => [profile.wallet, profile]));
    },
    async putWallet(profile) {
      const expiresAt = Math.floor(Date.now() / 1000) + (profile.qualified ? 86_400 : 3_600);
      await db.putWallet({ ...profile, expiresAt });
    },
  };
  try {
    if (config.daily === 0) {
      await db.publish(job, initial ? 'partial' : 'failed', null, 'daily_budget_exhausted');
      return;
    }
    if (!config.key) {
      await db.publish(job, initial ? 'partial' : 'failed', null, 'provider_unavailable');
      return;
    }
    const plan = collectionPlan(job.window, searched || job.public_analysis === true);
    const tradeDeadline = deadline - classificationReserveMs;
    const store = databaseStore(db);
    const engine = createFlowEngine({
      apiKey: config.key, cache,
      recordAttempt: (endpoint) => reserve(uncapped && endpoint === 'token_range' ? tradeDeadline : deadline),
      request: uncapped ? (input, init) => request(input, { ...init,
        signal: AbortSignal.any([init?.signal ?? AbortSignal.timeout(10_000),
          AbortSignal.timeout(Math.max(1, deadline - Date.now()))]) }) : request,
      runtimeLimited: uncapped,
      now: () => Math.max(job.cutoff, Date.now() / 1000), skipHolderLookup: true, maxRetryDelayMs: 5000,
      limits: { targetRequests: Math.max(1, plan.target - job.attempts), hardRequests: plan.hard, tradePages: plan.tradePages,
        tradeCeiling: plan.ceiling, tradeRows: uncapped ? 21_000 : plan.rows, recentPages: uncapped ? 4 : plan.recentPages },
      store,
    });
    const marketDeadline = Date.now() + 10_000;
    const market = client(config.key, 0, () => reserve(marketDeadline), (input, init) => request(input, {
      ...init, signal: AbortSignal.any([init?.signal ?? AbortSignal.timeout(10_000),
        AbortSignal.timeout(Math.max(1, marketDeadline - Date.now()))]),
    }), { maxAttempts: 4, spacingMs: 150, maxRetryDelayMs: 1000 });

    let jobMarket: JobMarket | null = job.market ?? null;
    let launchHint: import('../_shared/early-buyers-candidates.ts').LaunchHint | undefined;
    async function loadMarket() {
      const stored = await db.metadata(job.mint).catch(() => undefined);
      let metadata = stored && Date.now() - Date.parse(stored.fetched_at) <= 60_000 ? stored : null;
      if (!metadata) {
        metadata = await fetchMetadata(market.get, job.mint);
        if (metadata) await db.putMetadata(job.mint, metadata).catch(() => {});
      }
      launchHint = metadata?.data.launchHint;
      const pool = metadata?.data.pool;
      if (!pool) return;
      const rolling = reportedMovement(metadata?.data.rolling, job.mint, pool, job.window, job.cutoff);
      const chart = await fetchChart(market.get, job, pool).catch(() => null);
      const snapshot = { chart, reportedMovement: chart?.coverage === 'complete' ? null : rolling };
      if (await db.publishMarket(job, snapshot)) jobMarket = snapshot;
    }

    const marketTask = jobMarket || initial?.chart ? Promise.resolve() : loadMarket().catch(() => {});
    let preliminary: Promise<unknown> = Promise.resolve();
    // Every search enters discovery: a launch hint when one is known, otherwise a mint-only candidate.
    let enqueued: Promise<number> = Promise.resolve(0);
    if (config.automaticEarlyBuyers && background) {
      enqueued = marketTask.then(async () => {
        const candidate = launchHint ?? (await db.metadata(job.mint))?.data.launchHint ?? { mint: job.mint };
        return await db.enqueueEarlyBuyers(candidate);
      }).catch(() => 0);
      background(enqueued.then((queued) => queued > 0 ? dispatchWorker(config, request) : undefined).catch(() => {}));
    }
    // Start authority verification within the near-cutoff evidence window, alongside trade collection.
    const live = job.run_count === 1 && !job.initial;
    const helius: Record<string, number> = {};
    const recordHelius = (feature: string): typeof fetch => async (input, init) => {
      if (new URL(input instanceof Request ? input.url : input).hostname !== 'mainnet.helius-rpc.com') return request(input, init);
      let status: number | 'network' = 'network';
      try {
        const reply = await request(input, init);
        status = reply.status;
        return reply;
      } finally {
        const bucket = feature + ':' + status;
        helius[bucket] = (helius[bucket] ?? 0) + 1;
      }
    };
    const captureWhales = () => {
      const until = Math.min(deadline, Date.now() + 10_000, (job.cutoff + 30) * 1000);
      return loadWhales(db, job, config, live, () => reserve(until), deadline, recordHelius('whales')).catch(() => null);
    };
    const logUsage = (flow: ReturnType<ReturnType<typeof client>['report']>, issue: string | null, collection?: string) =>
      console.log(JSON.stringify({ event: 'analysis_usage', job: job.id, window: job.window, elapsedMs: Date.now() - started,
        issue, collection, flow: usage(flow), market: usage(market.report()), helius }));
    const whalesTask = config.whaleKey && uncapped ? captureWhales() : undefined;
    const analysis = await engine.begin({ mint: job.mint, window: job.window, asOf: job.cutoff,
      deadline: tradeDeadline,
      reference: async () => {
        await Promise.race([marketTask, new Promise((resolve) => setTimeout(resolve, 8_000))]);
        return candleReference(jobMarket?.chart ?? initial?.chart, job.cutoff, windows[job.window]);
      },
      // Long windows only: publish the newest pages while historical ranges are collected. The database accepts it only
      // while this run holds the lease and no initial snapshot exists, so it can never replace or follow the final one.
      onPreliminary: job.initial || windows[job.window] < 3600 ? undefined : ({ initial: preview, timeline }) => {
        const snapshot: PreliminarySnapshot = {
          result: present(preview as unknown as Parameters<typeof present>[0], jobMarket?.chart ?? null),
          timeline: { bucketSeconds: bucketSeconds[job.window], all: timeline.all, coverage: timeline.coverage },
        };
        // Progressive previews are written in order, so an older one never replaces a newer one.
        preliminary = preliminary.then(() => db.publishPreliminary(job, snapshot)).catch(() => false);
      },
    });
    await preliminary;
    if (analysis.initial.coverage.trades === 'unavailable') {
      await marketTask;
      const report = analysis.requestReport();
      const issue = reservationFailure ?? providerIssue(report.stop, report.attempts)
        ?? collectionIssue(analysis.initial.coverage) ?? 'trade_data_unavailable';
      logUsage(report, issue, analysis.initial.coverage.monetary?.stop);
      await db.publish(job, initial ? 'partial' : 'failed', null, issue);
      return;
    }
    const datasetId = await analysis.datasetId();
    if (initial && (initial.datasetId !== datasetId
      || initial.result.coverage.trades !== analysis.initial.coverage.trades)) {
      await marketTask;
      await db.publish(job, 'partial', null, reservationFailure ?? 'trade_snapshot_changed');
      return;
    }
    if (!initial) {
      const chart = jobMarket?.chart ?? null;
      const snapshot = { chart, datasetId, result: present(analysis.initial, chart),
        timeline: (({ all, coverage }) => ({ bucketSeconds: bucketSeconds[job.window], all, ...(coverage && { coverage }) }))(analysis.timeline()) };
      if (!await db.publish(job, 'initial-ready', snapshot, null)) return;
      initial = snapshot;
    }
    // Persist this run's exact segments while wallets are classified; a failed write only loses future reuse.
    const stored = analysis.segments().length ? store.write(job.mint, analysis.segments(), {
      source: 'coingecko', endpoint: 'token_trades_range', job: job.id, run: job.run_count, collectedAt: job.cutoff,
      settleSeconds,
    }).catch(() => {}) : Promise.resolve();

    const cacheOnly = severelyTruncated(initial.result.coverage, job.window);
    const holderSource = config.whaleKey ? { live, snapshot: whalesTask ?? captureWhales() } : undefined;
    const earlyTask = loadEarlyBuyers(db, job, !cacheOnly, { ...config, daily }, deadline, request);
    // Fresh Wallets: explicitly searched tokens only, after initial publication. The ledger re-checks both.
    const fresh = config.freshKey && searched ? freshSource({
      read: (wallets) => db.freshRead(wallets),
      lease: (wallet) => db.freshLease(wallet, job),
      reserve: (wallet, lease, kind) => db.freshReserve(wallet, lease, kind),
      finish: (wallet, lease, evidence) => db.freshFinish(wallet, lease, evidence),
      suspend: () => db.freshSuspend(),
    }, config.freshKey, Math.min(deadline - 5_000, Date.now() + 25_000), cacheOnly, recordHelius('fresh')) : undefined;
    await marketTask;
    const chart = jobMarket?.chart ?? initial.chart;
    const marketReport = market.report();
    const marketIssue = providerIssue(marketReport.stop, marketReport.attempts.filter(({ error }) => error));
    let finalEarly = earlyTask;
    const result = await analysis.enrich(cacheOnly, async () => {
      const initialEarly = await earlyTask;
      if (config.automaticEarlyBuyers && (initialEarly.status === 'unverified_launch' || initialEarly.status === 'pending')) {
        // Resolve delayed membership while the original timed swaps are in memory. A queued
        // search-first verification gets a short, database-only wait; no provider work happens here.
        finalEarly = (async () => {
          const waitUntil = Math.min(Date.now() + 20_000, deadline - 15_000);
          await enqueued; // Read the queue only after this search's candidate is recorded.
          for (;;) {
            const current = await loadEarlyBuyers(db, job, false, config, deadline, request);
            if (current.status === 'verified') return current;
            const queued = await db.earlyBuyersState(job.mint).catch(() => null);
            if (queued?.status !== 'pending' || Date.now() + 2_000 > waitUntil) {
              return queued ? { status: queued.status, reason: queued.reason } : { status: current.status };
            }
            await new Promise((resolve) => setTimeout(resolve, 2_000));
          }
        })();
      }
      const current = await finalEarly;
      return current.status === 'verified' ? current.membership : undefined;
    }, holderSource, fresh);
    const evidence = result.evidence.experienced;
    const experienced = evidence.qualifying > 0 ? {
      flow: result.cohorts.experienced,
      coverage: { buyShare: result.coverage.classifiedBuyShare, sellShare: result.coverage.classifiedSellShare },
      status: evidence.status,
      qualifying: evidence.qualifying,
      // Wallet model 2: Organic is the qualifying wallets without Volume Maker or uncertain turnover evidence.
      count: result.wallets.filter(({ primary }) => primary === 'experienced').length,
      withheld: { volumeMakers: evidence.withheldVolumeMakers, uncertain: evidence.withheldUncertain },
    } : null;
    const ranked = new Set([
      ...initial.result.activity.byAbsoluteNet, ...initial.result.activity.buy.ranked, ...initial.result.activity.sell.ranked,
    ].map(({ wallet }) => wallet));
    const experiencedWallets = result.wallets.filter(({ wallet, primary }) => primary === 'experienced' && ranked.has(wallet))
      .map(({ wallet }) => wallet);
    const classified = { buyShare: result.coverage.classifiedBuyShare, sellShare: result.coverage.classifiedSellShare };
    // Volume Makers: primary flow (additive) plus a separate, explicitly non-additive count of every wallet with the pattern.
    const volumeEvidence = result.evidence.volumeMakers;
    const volumeFlow = result.cohorts.volume_makers;
    const observedGross = result.totals.buyUsd + result.totals.sellUsd;
    const labeledGross = volumeEvidence.labeledBuyUsd + volumeEvidence.labeledSellUsd;
    const volumeMakers = {
      status: volumeEvidence.identified ? 'identified' as const : volumeEvidence.sampled || !result.totals.measurableTrades ? 'insufficient' as const : 'none_identified' as const,
      methodology: walletModel, flow: volumeFlow,
      count: result.wallets.filter(({ primary }) => primary === 'volume_makers').length,
      grossShare: shareOf(volumeFlow.buyUsd + volumeFlow.sellUsd, observedGross),
      sampled: volumeEvidence.sampled, evaluated: volumeEvidence.evaluated, uncertain: volumeEvidence.uncertain,
      insufficient: volumeEvidence.insufficient, reasons: volumeEvidence.reasons, thresholds: volumeEvidence.thresholds,
      labeled: { nonAdditive: true as const, count: volumeEvidence.identified, grossUsd: labeledGross, grossShare: shareOf(labeledGross, observedGross) },
      wallets: result.wallets.flatMap(({ wallet, primary, secondary }) =>
        ranked.has(wallet) && (primary === 'volume_makers' || secondary.includes('volume_makers')) ? [wallet] : []),
    };
    const checkedEarly = await finalEarly;
    const earlyFlow = result.cohorts.early_buyers;
    const earlyActivity = earlyFlow.buyUsd || earlyFlow.sellUsd ? 'observed'
      : result.coverage.trades === 'complete_indexed' && !result.coverage.unattributedBuyUsd
        && !result.coverage.unattributedSellUsd && !result.coverage.missingDirection
        && !result.coverage.missingUsd && !result.coverage.excludedIdentityOrTime ? 'zero' : 'incomplete';
    const earlyBuyers = checkedEarly.status === 'verified' && result.evidence.earlyBuyers.status === 'available' ? {
      status: checkedEarly.status, methodology: checkedEarly.methodology, flow: earlyFlow, activity: earlyActivity, count: checkedEarly.membership.wallets.length,
      wallets: result.wallets.filter(({ wallet, primary }) => primary === 'early_buyers' && ranked.has(wallet))
        .map(({ wallet, secondary }) => ({ wallet, experienced: secondary.includes('experienced') })),
    } : checkedEarly.status === 'verified' ? { status: 'incomplete' }
      : { status: checkedEarly.status, ...(checkedEarly.reason && { reason: checkedEarly.reason }) };
    const whaleEvidence = result.evidence.whales;
    const whaleFlow = result.cohorts.whales;
    const whales = whaleEvidence.status === 'partial' ? {
      status: 'partial', methodology: whaleMethodology, flow: whaleFlow, count: whaleEvidence.verified,
      capturedAt: whaleEvidence.updatedAt, timing: whaleEvidence.timing, candidates: whaleEvidence.returned, excluded: whaleEvidence.excluded,
      unresolved: whaleEvidence.unresolved,
      activity: whaleFlow.buyUsd || whaleFlow.sellUsd ? 'observed'
        : result.coverage.trades === 'complete_indexed' && !result.coverage.unattributedBuyUsd
          && !result.coverage.unattributedSellUsd ? 'zero' : 'incomplete',
      wallets: result.wallets.flatMap(({ wallet, primary, secondary }) =>
        ranked.has(wallet) && (primary === 'whales' || secondary.includes('whales'))
          ? [{ wallet, experienced: primary === 'experienced' || secondary.includes('experienced') }] : []),
    } : { status: 'unavailable' };
    const freshEvidence = result.evidence.fresh;
    const freshFlow = result.cohorts.fresh;
    const freshComplete = result.coverage.trades === 'complete_indexed' && !result.coverage.unattributedBuyUsd
      && !result.coverage.unattributedSellUsd && !freshEvidence.unknown;
    const freshWallets = {
      status: freshEvidence.status !== 'checked' ? 'unavailable' as const
        : freshEvidence.identified ? 'identified' as const : freshComplete ? 'zero' as const : 'incomplete' as const,
      methodology: freshMethodology,
      ...(freshEvidence.status === 'checked' && {
        flow: freshFlow, count: freshEvidence.identified,
        activity: freshFlow.buyUsd || freshFlow.sellUsd ? 'observed' : freshComplete ? 'zero' : 'incomplete',
        eligible: freshEvidence.eligible, older: freshEvidence.older, unknown: freshEvidence.unknown,
        cacheHits: freshEvidence.cacheHits, lookups: freshEvidence.lookups, reusedSwapEvidence: freshEvidence.reusedSwapEvidence,
        wallets: result.wallets.flatMap(({ wallet, primary, secondary }) =>
          ranked.has(wallet) && (primary === 'fresh' || secondary.includes('fresh')) ? [wallet] : []),
      }),
    };
    const dominanceCoverage = whaleEvidence.timing === 'after_cutoff' ? {
      buyShare: shareOf(result.cohorts.early_buyers.buyUsd + volumeFlow.buyUsd + result.cohorts.experienced.buyUsd + freshFlow.buyUsd, result.totals.buyUsd),
      sellShare: shareOf(result.cohorts.early_buyers.sellUsd + volumeFlow.sellUsd + result.cohorts.experienced.sellUsd + freshFlow.sellUsd, result.totals.sellUsd),
    } : null;
    const issue = reservationFailure ?? (result.api.stop || result.api.errors.length
      ? providerIssue(result.api.stop === 'shared_attempt_budget_exhausted' && uncapped ? null : result.api.stop,
        result.api.errors) : null)
      ?? (initial.result.coverage.trades === 'partial' ? collectionIssue(initial.result.coverage) ?? 'partial_trade_coverage' : null)
      ?? (chart?.coverage !== 'complete' ? marketIssue ?? 'chart_coverage_incomplete' : null);
    const state = issue ? 'partial' : 'complete';
    logUsage(analysis.requestReport(), issue, initial.result.coverage.monetary?.stop);
    const series = initial.timeline ? analysis.timeline(result.wallets).groups : undefined;
    // Organic (`experienced`), Others and Volume Makers are exact primary series from the same swaps.
    const timelineGroups: Timeline['groups'] = series && {
      others_unknown: series.others_unknown, experienced: series.experienced,
      ...(volumeMakers.status !== 'insufficient' || volumeMakers.count ? { volume_makers: series.volume_makers } : {}),
      ...(earlyBuyers.status === 'verified' && earlyActivity !== 'incomplete' && { early_buyers: series.early_buyers }),
      ...(whales.status === 'partial' && whales.activity !== 'incomplete' && { whales: series.whales }),
      ...((freshWallets.status === 'identified' || freshWallets.status === 'zero') && { fresh: series.fresh }),
    };
    // Measured pool coverage: observed swaps in the chart's pool over whole candles inside the swap window, against
    // those candles' USD volume. Same pool, currency and bounds, or nothing is reported.
    const interval = chart?.intervalSeconds ?? 0;
    const inside = chart?.coverage === 'complete' && chart.currency === 'usd' && interval > 0
      ? chart.candles.filter(([time]) => time >= job.cutoff - windows[job.window] && time + interval <= job.cutoff + 1) : [];
    const candleUsd = inside.reduce((sum, candle) => sum + candle[5], 0);
    const poolCoverage = chart && inside.length && candleUsd > 0 ? {
      pool: chart.pool, currency: 'usd' as const, from: iso(inside[0][0]), to: iso(inside.at(-1)![0] + interval),
      candleUsd, observedUsd: analysis.poolVolume(chart.pool, inside[0][0], inside.at(-1)![0] + interval),
    } : null;
    const enrichment = {
      ...(poolCoverage && { poolCoverage }),
      earlyBuyers, ...(holderSource && { whales }), ...(fresh && { freshWallets }), ...(dominanceCoverage && { dominanceCoverage }),
      classified: earlyBuyers.status === 'verified' || whales.status === 'partial' || experienced || volumeMakers.count
        || freshWallets.status === 'identified' ? classified : null,
      walletModel, volumeMakers, ...(uncapped && { researchPolicy: 'task050' }),
      experienced, experiencedWallets, ...(timelineGroups && { timelineGroups }),
      status: evidence.status, conclusive: evidence.conclusive, eligible: evidence.eligible,
      cacheOnly, cachedWallets: evidence.cacheHits,
    };
    const save = (payload: Record<string, unknown>, finalState: 'complete' | 'partial', finalIssue: string | null) =>
      checkedEarly.status === 'verified' && earlyBuyers.status === 'verified'
        ? db.publishEarlyBuyers(job, checkedEarly.methodology, checkedEarly.proofVerifiedAt, finalState, payload, finalIssue)
        : db.publish(job, finalState, payload, finalIssue);
    try {
      await save(enrichment, state, issue);
      await stored;
      console.log(JSON.stringify({ event: 'volume_makers', job: job.id, window: job.window, identified: volumeEvidence.identified,
      evaluated: volumeEvidence.evaluated, uncertain: volumeEvidence.uncertain, cpuMs: volumeEvidence.cpuMs, swaps: result.totals.measurableTrades }));
    console.log(JSON.stringify({ event: 'swap_cache', job: job.id, window: job.window, ...store.stats,
        monetary: initial.result.coverage.monetary ?? null }));
    } catch (error) {
      // A rejected payload never discards the wallet results: the presentation-only buckets are dropped and the
      // classification, flows and counts are saved, with the reason recorded on the job.
      const reason = error instanceof Error && error.message.startsWith('check_violation:') ? error.message : null;
      if (!reason || !timelineGroups) throw error;
      console.error(JSON.stringify({ event: 'enrichment_rejected', job: job.id, window: job.window, reason }));
      const { timelineGroups: _dropped, ...compact } = enrichment;
      await save(compact, 'partial', issue ?? 'wallet_timeline_not_saved');
    }
  } catch (error) {
    // A failed publication leaves the last committed state available to the lease recovery path.
    const reason = error instanceof Error && error.message.startsWith('check_violation:')
      ? ('persistence_failed:' + error.message.slice(16)).slice(0, 80) : null;
    if (reason) console.error(JSON.stringify({ event: 'enrichment_not_saved', job: job.id, window: job.window, reason }));
    else console.error(JSON.stringify({ event: 'enrichment_failed', job: job.id, window: job.window, error: failureText(error) }));
    await db.publish(job, initial ? 'partial' : 'failed', null, reservationFailure ?? reason ?? 'analysis_unavailable').catch(() => {});
  }
}

/** An actionable, secret-free failure description: error class and a short message with key-like values removed. */
export function failureText(error: unknown) {
  const name = error instanceof Error ? error.name : typeof error;
  const message = error instanceof Error ? error.message : String(error);
  return (name + ': ' + message.replace(/(api[-_]?key|token|secret|authorization)=?[^\s&"']*/gi, '$1=[redacted]')
    .replace(/https?:\/\/\S+/g, '[url]')).slice(0, 160);
}

const headers = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'content-type, apikey, authorization, x-client-info',
  'access-control-expose-headers': 'retry-after',
  'cache-control': 'no-store',
};
function reply(body: unknown, status = 200, retry?: number) {
  return Response.json(body, { status, headers: retry ? { ...headers, 'retry-after': String(retry) } : headers });
}
function freshness(until: string) {
  return { freshUntil: until, stale: Date.now() >= Date.parse(until) };
}
export function severelyTruncated(coverage: InitialSnapshot['result']['coverage'], window: Job['window']) {
  // TASK-042 datasets carry exact covered spans and keep their wallet classification reserve.
  if ('collection' in coverage && coverage.collection) return false;
  const span = Date.parse(coverage.latest ?? '') - Date.parse(coverage.earliest ?? '');
  return windows[window] >= 3600 && coverage.termination === 'page_cap'
    && Number.isFinite(span) && span < windows[window] * 250;
}

function publicJob(job: Job) {
  const { initial } = job;
  const chart = job.market?.chart ?? initial?.chart;
  const price = chart ? {
    scope: chart.scope, pool: chart.pool, from: chart.from, to: chart.to,
    changePercent: chart.changePercent, coverage: chart.coverage,
  } : null;
  const result = initial?.result && chart?.coverage === 'complete' && initial.chart !== chart
    ? { ...initial.result, insight: priceAwareInsight(initial.result.activity, initial.result.coverage, chart, windows[job.window]) }
    : initial?.result;
  const { timelineGroups, ...enrichment } = (job.enrichment ?? {}) as { timelineGroups?: Timeline['groups'] };
  const timeline = initial?.timeline && { ...initial.timeline, datasetId: initial.datasetId, ...(timelineGroups && { groups: timelineGroups }) };
  return {
    id: job.id, mint: job.mint, window: job.window, state: job.state,
    cutoff: iso(job.cutoff), from: iso(job.cutoff - windows[job.window]),
    updatedAt: job.updated_at, initialReadyAt: job.initial_at, ...freshness(job.fresh_until),
    attempts: job.attempts, issue: job.issue,
    result: result ?? null, price, reportedMovement: job.market?.reportedMovement ?? null,
    chart: chart ? { ...chart, cutoff: iso(job.cutoff) } : null,
    enrichment: job.enrichment == null ? null : enrichment,
    ...(timeline && { timeline }),
    // A preview of the newest pages, separate from `result`, only while this run is still collecting.
    ...(job.state === 'running' && !initial && job.preliminary?.run === job.run_count && { preliminary: job.preliminary.snapshot }),
  };
}

async function marketContext(config: Config, db: Database, mint: string, request: typeof fetch) {
  const [stored, cached] = await Promise.all([db.metadata(mint), db.cachedMovements(mint)]);
  let metadata = stored;
  const choose = () => {
    const pool = metadata?.data.pool ?? cached[0]?.pool;
    const now = Date.now();
    const exact = cached.filter((point) => point.pool === pool)
      .map(({ window, to, change }) => ({ window, at: Date.parse(to), change, source: 'candles' as const }));
    const current = publicWindows.flatMap((window) => {
      const reported = reportedMovement(metadata?.data.rolling, mint, pool, window, Math.floor(now / 1000));
      const createdAt = Date.parse(metadata?.data.poolCreatedAt ?? '');
      if (!reported || (window === '24H' && !(createdAt <= now - 86_400_000))) return [];
      return [{ window, at: Date.parse(reported.observedAt), change: reported.changePercent, source: 'rolling' as const }];
    });
    return selectTimeframe([...exact, ...current], now, config.thresholds);
  };
  let window = choose();
  if (!window && !(metadata && Date.now() - Date.parse(metadata.fetched_at) <= 60_000)
    && config.key && config.daily !== 0 && await db.reserveContext(mint, config.daily, config.validation)) {
    const market = client(config.key, 0, async () => {}, (input, init) => request(input, {
      ...init, signal: AbortSignal.any([init?.signal ?? AbortSignal.timeout(3500), AbortSignal.timeout(3500)]),
    }), { maxAttempts: 1 });
    const refreshed = await fetchMetadata(market.get, mint);
    if (refreshed) {
      metadata = refreshed;
      await db.putMetadata(mint, refreshed);
      window = choose();
    }
  }
  return {
    mint, window: window ?? '15M', source: window ? 'market' : 'default',
    metadata: metadata ? publicMetadata(metadata) : null,
  };
}

function publicMetadata(metadata: import('./database.ts').Metadata) {
  const { marketChanges: _changes, rolling: _rolling, launchHint: _hint, ...data } = metadata.data;
  return { ...data, fetchedAt: metadata.fetched_at, ...freshness(metadata.expires_at) };
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Saved snapshots are read-only: one database read, no claim, no provider client and no background work. */
async function savedSnapshot(db: Database, id: string, searchParams: URLSearchParams) {
  if (!uuid.test(id) || [...searchParams.keys()].length) return reply({ error: 'invalid_input' }, 400);
  try {
    const row = await db.snapshot(id);
    if (!row) return reply({ error: 'snapshot_unavailable' }, 404);
    const job: Job = {
      id: row.id, mint: row.mint, window: row.window, cutoff: row.cutoff, fresh_until: row.created_at,
      updated_at: row.created_at, initial_at: row.created_at, state: row.state, lease_until: row.created_at,
      run_count: 0, attempts: 0, market: row.market, public_analysis: row.source === 'analysis',
      initial: row.initial, enrichment: row.enrichment, issue: row.issue,
    };
    return reply({
      ...publicJob(job), metadata: row.metadata ? publicMetadata(row.metadata) : null,
      snapshot: { id: row.id, version: row.version, source: row.source, savedAt: row.created_at,
        expiresAt: row.expires_at, eventId: row.event_id },
    });
  } catch {
    return reply({ error: 'database_unavailable' }, 503, 5);
  }
}

export function createHandler(config: Config, db: Database,
  background: (task: Promise<void>) => void, request: typeof fetch = fetch) {
  return async (incoming: Request) => {
    const { pathname, searchParams } = new URL(incoming.url);
    if (incoming.method === 'OPTIONS') return new Response(null, { status: 204, headers });
    const route = pathname.replace(/^\/(?:functions\/v1\/)?analysis(?=\/|$)/, '');
    const start = incoming.method === 'POST' && (route === '' || route === '/');
    const context = incoming.method === 'POST' && route === '/context';
    const poll = incoming.method === 'GET' && route.startsWith('/jobs/');
    const token = incoming.method === 'GET' && route.startsWith('/tokens/');
    const saved = incoming.method === 'GET' && route.startsWith('/snapshots/');
    if (saved) return savedSnapshot(db, route.slice(11), searchParams);
    if (!start && !context && !poll && !token) return reply({ error: 'not_found' }, 404);
    const id = poll ? route.slice(6) : null;
    const mint = start || context ? searchParams.get('mint') : token ? route.slice(8) : null;
    const window = searchParams.has('window') ? searchParams.get('window') : '15M';
    const allowed = start ? ['mint', 'window'] : context ? ['mint'] : token ? ['window'] : [];
    if ([...searchParams.keys()].some((key) => !allowed.includes(key) || searchParams.getAll(key).length !== 1)
      || (context && !mintAddress(mint))
      || ((start || token) && (!mintAddress(mint) || typeof window !== 'string' || !Object.hasOwn(windows, window)))
      || (poll && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id!))) {
      return reply({ error: 'invalid_input' }, 400);
    }
    try {
      if (!await db.throttle(start || context ? 'start' : 'poll')) return reply({ error: 'rate_limited' }, 429, start || context ? 60 : 10);
      if (context) return reply(await marketContext(config, db, mint!, request));
      if (token) {
        const [metadata, snapshot] = await Promise.all([db.metadata(mint!), db.chart(mint!, window as AnalysisWindow)]);
        if (!metadata && !snapshot) return reply({ error: 'not_found' }, 404);
        return reply({
          mint, window, metadata: metadata ? publicMetadata(metadata) : null,
          chart: snapshot?.chart && {
            ...snapshot.chart, cutoff: iso(snapshot.cutoff), ...freshness(snapshot.fresh_until),
          } || null,
        });
      }
      const claim = await db.claim(mint, start ? window as AnalysisWindow : null, id, start);
      if ('error' in claim) {
        if (claim.error === 'busy') return reply(claim, 503, 5);
        if (claim.error === 'rate_limited') return reply(claim, 429, 60);
        return reply(claim, 404);
      }
      const searched = start || claim.job.public_analysis === true;
      if (claim.claimed) background(work(config, db, claim.job, request, searched ? background : undefined, searched));
      const pending = claim.job.state === 'running' || claim.job.state === 'initial-ready';
      const metadata = await db.metadata(claim.job.mint).catch(() => undefined);
      return reply({ ...publicJob(claim.job), metadata: metadata ? publicMetadata(metadata) : null }, start && pending ? 202 : 200, pending ? 2 : undefined);
    } catch {
      return reply({ error: 'database_unavailable' }, 503, 5);
    }
  };
}
