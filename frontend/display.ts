import { activityDefaults, insightCoverage } from '../supabase/functions/_shared/activity.ts';
import type { Valuation } from '../supabase/functions/_shared/valuation.ts';
import { pending, type Job } from './api.ts';
import { cohortVoice, progressCopy, scopeToSample, voice, volumeMakerVoice, type Voice } from './voice.ts';

const compactUsd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', notation: 'compact', maximumFractionDigits: 2 });
const exactUsd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 2 });
const priceUsd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumSignificantDigits: 6 });
export const money = (value: number | null | undefined) => value == null ? '—' : compactUsd.format(Math.abs(value));
export const valuationLabel = (value: Valuation | null | undefined) => value?.kind === 'fdv' ? 'Mcap*' : 'Mcap';
export const fdvNote = 'Mcap* is FDV, not verified circulating market cap.';
export const valuationTitle = (value: Valuation | null | undefined) => value?.kind === 'fdv' ? fdvNote : undefined;
export const exact = (value: number) => exactUsd.format(value);
export const price = (value: number | null | undefined) => value == null ? '—' : priceUsd.format(value);
export function priceTick(value: number, zeroTolerance = 0) {
  if (!Number.isFinite(value)) return '—';
  if (Math.abs(value) <= zeroTolerance) return '$0';
  const magnitude = Math.abs(value);
  if (magnitude >= 1000) return (value < 0 ? '−' : '') + money(magnitude);
  return price(value);
}
export const precisePrice = (value: number) => '$' + String(value);

export function duration(seconds: number) {
  if (!Number.isFinite(seconds) || seconds < 0) return 'Unavailable';
  if (seconds >= 86_400) return Math.floor(seconds / 86_400) + 'd ' + Math.floor(seconds % 86_400 / 3600) + 'h';
  if (seconds >= 3600) return Math.floor(seconds / 3600) + 'h ' + Math.floor(seconds % 3600 / 60) + 'm';
  return seconds >= 60 ? Math.floor(seconds / 60) + 'm ' + Math.floor(seconds % 60) + 's' : Math.floor(seconds) + 's';
}

export function poolAge(seconds: number) {
  const days = Math.floor(seconds / 86_400);
  if (days >= 365) return `${Math.floor(days / 365)}y ${days % 365}d`;
  return duration(seconds).split(' ')[0];
}

export function observedSpan(job: Job | undefined) {
  const coverage = job?.result?.coverage;
  return (Date.parse(coverage?.latest ?? '') - Date.parse(coverage?.earliest ?? '')) / 1000;
}

const windowSeconds = { '5M': 300, '15M': 900, '1H': 3_600, '4H': 14_400, '6H': 21_600, '24H': 86_400 } as const;

/** Exact time scope of the swap dataset. Pre-TASK-042 partial samples fall back to their observed span. */
export function swapScope(job: Job | undefined) {
  const coverage = job?.result?.coverage;
  if (!job || !coverage || coverage.trades === 'unavailable') return null;
  const pool = poolCapture(job);
  if (coverage.trades === 'complete_indexed') return { mode: 'complete' as const, share: 1, poolShare: pool };
  const seconds = windowSeconds[job.window];
  const span = observedSpan(job);
  const share = coverage.coveredShare ?? (Number.isFinite(span) && seconds > 0 ? Math.min(1, Math.max(0, span) / seconds) : 0);
  return { mode: coverage.collection === 'sampled' ? 'sampled' as const : 'recent' as const, share, poolShare: pool };
}

/** Same rule as the engine and API: a partial 1H+ dataset with exact coverage under 90% is a sample. */
export function materiallySampled(job: Pick<Job, 'window' | 'result'> | undefined) {
  const coverage = job?.result?.coverage;
  return !!coverage && insightCoverage(coverage, windowSeconds[job!.window] ?? 0) === 'sampled';
}

/**
 * Measured selected-pool capture: observed swaps in the chart's pool over whole candles inside the swap window, against
 * those candles' USD volume (same pool, currency and bounds, computed by the analysis). Null when not comparable.
 */
export function poolCapture(job: Job | undefined) {
  const pool = job?.enrichment?.poolCoverage;
  return pool && pool.currency === 'usd' && pool.candleUsd > 0 && pool.pool === job?.price?.pool ? pool.observedUsd / pool.candleUsd : null;
}

/** Full-window selected-pool volume from completed USD candles. Total only: candles carry no buy/sell split. */
export function poolVolume(chart: { coverage: string; candles: number[][] } | null | undefined) {
  return chart?.coverage === 'complete' && chart.candles.length ? chart.candles.reduce((sum, candle) => sum + candle[5], 0) : null;
}

/** A bucket is unknown when the dataset is partial and no exact coverage reaches it. */
export function bucketUnknown(job: Job | undefined, index: number) {
  if (!job?.result || job.result.coverage.trades === 'complete_indexed') return false;
  const coverage = job.timeline?.coverage;
  return coverage ? !(coverage[index] > 0) : !job.timeline?.all[index]?.[2];
}

export const direction = (value: number | null | undefined) => value == null || value === 0 ? 'neutral' : value > 0 ? 'up' : 'down';
const sign = (value: number) => value < 0 ? '−' : value > 0 ? '+' : '';
export const signed = (value: number | null | undefined) => value == null ? '—' : sign(value) + money(value);
export const percent = (value: number | null | undefined) => value == null ? '—' : sign(value) + Math.abs(value).toFixed(1) + '%';
export const share = (value: number | null | undefined) => value == null ? '—' : Math.round(100 * value) + '%';
export const short = (address: string) => address.slice(0, 6) + '…' + address.slice(-4);
export const utc = (value: string | null | undefined) => value ? new Date(value).toISOString().replace('T', ' ').slice(0, 19) + ' UTC' : 'Unavailable';
export function age(value: string, now = Date.now()) {
  const minutes = Math.floor(Math.max(0, now - Date.parse(value)) / 60_000);
  if (!Number.isFinite(minutes)) return 'Age unavailable';
  if (minutes < 1) return 'Just now';
  if (minutes < 60) return minutes + 'm ago';
  if (minutes < 1440) return Math.floor(minutes / 60) + 'h ago';
  return Math.floor(minutes / 1440) + 'd ago';
}
export const solscan = (type: 'token' | 'account', address: string) => 'https://solscan.io/' + type + '/' + address;

export function measured(job: Job | undefined) {
  const result = job?.result;
  if (!result || result.coverage.trades === 'unavailable') return null;
  const { coverage, totals } = result;
  const empty = coverage.trades === 'complete_indexed' && coverage.observedTrades === 0
    && coverage.missingUsd === 0 && coverage.missingDirection === 0 && coverage.excludedIdentityOrTime === 0;
  return totals.measurableTrades > 0 || empty ? totals : null;
}

export function groupFlows(job: Job | undefined) {
  const totals = job && !pending(job) ? measured(job) : null;
  const checked = job?.enrichment?.experienced;
  const checkedFlow = checked?.flow;
  const early = job?.enrichment?.earlyBuyers;
  const earlyBuyers = totals && early?.status === 'verified' && early.activity !== 'incomplete' ? early.flow : null;
  const holderEvidence = job?.enrichment?.whales;
  const whaleFlow = totals && holderEvidence?.status === 'partial' ? holderEvidence.flow : null;
  const whales = holderEvidence?.status === 'partial' && holderEvidence.activity !== 'incomplete' ? whaleFlow : null;
  const freshEvidence = job?.enrichment?.freshWallets;
  const fresh = totals && freshEvidence?.flow && (freshEvidence.status === 'identified' || freshEvidence.status === 'zero')
    ? freshEvidence.flow : null;
  const verified = totals && checkedFlow && checkedFlow.buyUsd >= 0 && checkedFlow.sellUsd >= 0
    && checkedFlow.buyUsd <= totals.buyUsd + 1e-6 && checkedFlow.sellUsd <= totals.sellUsd + 1e-6;
  const verifiedZero = totals && (!totals.measurableTrades || (job?.enrichment?.status === 'available'
    && job.enrichment.eligible === job.enrichment.conclusive && !checked
    && job.result?.coverage.trades === 'complete_indexed' && !job.result.coverage.unattributedBuyUsd
    && !job.result.coverage.unattributedSellUsd));
  // Organic: wallet model 2 stores it as the primary `experienced` group. Earlier snapshots stored Frequent Traders there
  // (no Volume Maker screening); they are shown in the Organic slot with that methodology stated, never re-labelled.
  const organic = verified ? checkedFlow : verifiedZero ? { buyUsd: 0, sellUsd: 0 } : null;
  const legacy = !!job?.enrichment && (job.enrichment.walletModel ?? 0) < 2;
  const makers = job?.enrichment?.volumeMakers;
  const makerFlow = totals && !legacy && makers ? makers.flow : null;
  const volumeMakers = makerFlow && makers?.status !== 'insufficient' ? makerFlow : null;
  // Others: the residual after every primary group, so each swap is counted once.
  const others = totals && (job?.enrichment || !totals.measurableTrades) ? {
    buyUsd: Math.max(0, totals.buyUsd - (organic?.buyUsd ?? 0) - (makerFlow?.buyUsd ?? 0) - (earlyBuyers?.buyUsd ?? 0) - (whaleFlow?.buyUsd ?? 0) - (fresh?.buyUsd ?? 0)),
    sellUsd: Math.max(0, totals.sellUsd - (organic?.sellUsd ?? 0) - (makerFlow?.sellUsd ?? 0) - (earlyBuyers?.sellUsd ?? 0) - (whaleFlow?.sellUsd ?? 0) - (fresh?.sellUsd ?? 0)),
  } : null;
  return { organic, volumeMakers, earlyBuyers, whales, fresh, others, legacy, classified: totals && (job?.enrichment?.classified ?? (verified ? checked.coverage
    : job?.enrichment && !job.enrichment.cacheOnly ? { buyShare: totals.buyUsd > 0 ? 0 : null, sellShare: totals.sellUsd > 0 ? 0 : null } : null)) };
}

export function whaleAfterCutoff(job: Job | undefined) {
  const sample = job?.enrichment?.whales;
  return !!job && sample?.status === 'partial'
    && (sample.timing === 'after_cutoff' || Date.parse(sample.capturedAt) > Date.parse(job.cutoff));
}

export function earlyBuyersUnavailable(job: Job | undefined) {
  switch (job?.enrichment?.earlyBuyers?.status) {
    case 'pending': return 'Launch verification pending for this snapshot';
    case 'incomplete': return 'Incomplete launch evidence';
    case 'provider_failure': return 'Verification provider unavailable';
    case 'budget_failure': return 'Verification budget unavailable';
    case 'verified': return 'Observed flow unconfirmed in this window';
    case 'unverified_launch': {
      const early = job?.enrichment?.earlyBuyers;
      const reason = early && 'reason' in early ? early.reason : undefined;
      if (reason === 'unsupported_launch') return 'Unsupported launch venue';
      if (reason === 'outside_horizon') return 'Launch older than 60 days';
      return job?.metadata?.launchpad ? 'Incomplete launch evidence' : 'Unsupported or unverified launch';
    }
    default: return 'Verified launch evidence unavailable';
  }
}

export function insight(job: Job): Voice | null {
  const result = job.result;
  if (!result) return null;
  if (job.preview) return { headline: 'Still digging through ' + job.window + '…', partial: true, sampled: true,
    detail: 'Preliminary: the newest ' + result.coverage.observedTrades.toLocaleString('en-US') + ' swaps only'
      + (result.coverage.earliest ? ', since ' + utc(result.coverage.earliest).slice(11) : '') + '. Final totals will differ.' };
  if (!measured(job)) return { headline: 'Data went AFK.',
    detail: 'Indexed data did not support a USD activity total for this window.', partial: false };
  const found = result.insight;
  const change = job.price?.changePercent;
  const measuredSide = change && job.price?.coverage === 'complete' ? (change < 0 ? 'sell' : 'buy') : null;
  const side = measuredSide ?? ('side' in found ? found.side : null);
  const groups = groupFlows(job);
  const afterCutoff = whaleAfterCutoff(job);
  const dominanceCoverage = afterCutoff ? job.enrichment?.dominanceCoverage : groups.classified;
  const sideCoverage = side === 'buy' ? dominanceCoverage?.buyShare : dominanceCoverage?.sellShare;
  const headlineWhales = afterCutoff ? null : groups.whales;
  const activitySide = side && result.activity[side];
  // Sampled datasets get no cohort or full-window conclusion; the activity statement is scoped to the sample.
  const sampled = materiallySampled(job);
  if (side && activitySide && !sampled && result.totals.measurableTrades >= activityDefaults.minTrades
    && activitySide.trades >= activityDefaults.minSideTrades && sideCoverage != null && sideCoverage >= 0.70) {
    const cohortVolume = (flow: { buyUsd: number; sellUsd: number } | null) => side === 'buy' ? flow?.buyUsd : flow?.sellUsd;
    // Organic is a residual group and never leads a headline.
    const group = ([['Early Buyers', groups.earlyBuyers], ['Sampled Whale wallets', headlineWhales], ['Fresh Wallets', groups.fresh]] as const)
      .find(([, flow]) => (cohortVolume(flow) ?? 0) >= activitySide.volumeUsd * 0.50 && activitySide.volumeUsd > 0);
    if (group) return cohortVoice(group[0], side, share(cohortVolume(group[1])! / activitySide.volumeUsd));
  }
  // Volume Makers lead only on measured gross share in an adequately covered dataset, never on net flow.
  const makers = job.enrichment?.volumeMakers;
  const gross = result.totals.buyUsd + result.totals.sellUsd;
  if (!sampled && groups.volumeMakers && makers?.status === 'identified' && !makers.sampled && makers.grossShare != null
    && makers.grossShare >= 0.30 && gross > 0 && result.totals.measurableTrades >= activityDefaults.minTrades) {
    const { buyUsd, sellUsd } = groups.volumeMakers;
    return volumeMakerVoice(makers.grossShare, Math.abs(result.totals.buyUsd - result.totals.sellUsd) / gross,
      buyUsd + sellUsd > 0 ? Math.abs(buyUsd - sellUsd) / (buyUsd + sellUsd) : 1);
  }
  return sampled ? scopeToSample(voice(found.text)) : voice(found.text);
}

export type ProgressTone = 'running' | 'complete' | 'partial' | 'failed';
export type AnalysisProgress = { tone: ProgressTone; label: string; detail?: string };

/** Status from the actual job lifecycle only: no stages, percentages or estimates. */
export function analysisProgress({ job, attempt, busy, error, refreshing }: {
  job?: Job; attempt?: Job; busy: boolean; error?: string; refreshing: boolean;
}): AnalysisProgress {
  if (busy && refreshing && job) {
    return { tone: 'running', label: 'Refreshing analysis…', detail: 'Showing the previous snapshot from ' + job.cutoff.slice(11, 19) + ' UTC.' };
  }
  if (busy && !job) return { tone: 'running', label: progressCopy.initial };
  if (busy && job?.preview) return { tone: 'running', label: 'Collecting swap history…',
    detail: 'Preliminary results from the newest swaps. Totals will change when the window is collected.' };
  if (busy && pending(job!)) {
    return { tone: 'running', label: progressCopy.classifying, detail: 'Initial results are ready. Wallet classification is still in progress.' };
  }
  if (error || attempt?.state === 'failed') {
    return job ? { tone: 'failed', label: 'Analysis interrupted', detail: 'Showing the last available result from ' + job.cutoff.slice(11, 19) + ' UTC.' }
      : { tone: 'failed', label: 'Analysis failed' };
  }
  if (!job) return { tone: 'failed', label: 'Analysis unavailable' };
  if (pending(job)) return { tone: 'failed', label: 'Analysis interrupted', detail: 'Wallet classification did not finish for this snapshot.' };
  const earlyPending = job.enrichment?.earlyBuyers?.status === 'pending';
  const suffix = earlyPending ? ' · Early Buyers pending' : '';
  if (job.state === 'partial' && (['worker_interrupted', 'analysis_unavailable'].includes(job.issue ?? '')
    || job.issue?.startsWith('persistence_failed:'))) {
    return { tone: 'partial', label: 'Analysis interrupted · Partial result' };
  }
  if (job.state === 'partial') return { tone: 'partial', label: 'Scan complete · Partial coverage' + suffix };
  return { tone: 'complete', label: suffix ? 'Scan complete' + suffix : progressCopy.complete };
}

export type GroupState = 'pending' | 'ready' | 'zero' | 'unavailable' | 'failed';
export type GroupId = 'all' | 'organic' | 'volume_makers' | 'whales' | 'early_buyers' | 'fresh' | 'others';
const flowKeys = { organic: 'organic', volume_makers: 'volumeMakers', whales: 'whales', early_buyers: 'earlyBuyers', fresh: 'fresh', others: 'others' } as const;
const providerFailures = ['provider_failure', 'budget_failure'];

/**
 * Lifecycle of one wallet group from backend evidence only. `ready` means a lookup produced a usable flow, not that
 * classification is exhaustive; `zero` is verified zero activity, distinct from `unavailable` (no usable evidence)
 * and `failed` (the lookup or the analysis failed). A preliminary dataset is never ready.
 */
export function groupStatus(job: Job | undefined, id: GroupId, busy: boolean): { state: GroupState; note: string } {
  if (!job) return busy ? { state: 'pending', note: 'Scanning' } : { state: 'unavailable', note: 'Analysis unavailable' };
  if (job.preview) return { state: 'pending', note: id === 'all' ? 'Preliminary: newest swaps only' : 'Scanning' };
  const totals = measured(job);
  if (id === 'all') {
    if (totals && job.timeline?.all.length) return totals.measurableTrades
      ? { state: 'ready', note: 'Observed swaps' } : { state: 'zero', note: 'No measurable swaps in this window' };
    return job.state === 'failed' ? { state: 'failed', note: 'Analysis failed' } : { state: 'unavailable', note: 'Flow timeline unavailable' };
  }
  const early = job.enrichment?.earlyBuyers;
  if (pending(job)) return busy ? { state: 'pending', note: 'Scanning' } : { state: 'failed', note: 'Wallet classification did not finish' };
  if (id === 'early_buyers' && early?.status === 'pending') return { state: 'pending', note: 'Launch verification pending' };
  const flows = groupFlows(job);
  const flow = flows[flowKeys[id]];
  const makers = job.enrichment?.volumeMakers;
  if (flow && id === 'volume_makers') return flow.buyUsd || flow.sellUsd
    ? { state: 'ready', note: makers?.sampled ? 'Identified in adequately observed intervals of a sample' : 'Identified from observed swaps' }
    : { state: 'zero', note: makers?.count === 0 && makers.labeled.count ? 'Identified wallets rank as Early Buyers or Whales'
      : 'None identified in observed swaps' };
  if (flow && id === 'organic' && flows.legacy) return { state: flow.buyUsd || flow.sellUsd ? 'ready' : 'zero',
    note: 'Frequent Traders, saved before Volume Maker screening' };
  if (flow && id === 'others') return flow.buyUsd || flow.sellUsd
    ? { state: 'ready', note: 'Insufficient classification evidence' } : { state: 'zero', note: 'No unclassified volume' };
  if (flow) return flow.buyUsd === 0 && flow.sellUsd === 0
    ? { state: 'zero', note: 'Verified: no observed activity' } : { state: 'ready', note: 'Classified from observed swaps' };
  if (job.state === 'failed') return { state: 'failed', note: 'Analysis failed' };
  switch (id) {
    case 'early_buyers': return { state: providerFailures.includes(early?.status ?? '') ? 'failed' : 'unavailable', note: earlyBuyersUnavailable(job) };
    case 'whales': return { state: 'unavailable', note: job.enrichment?.whales?.status === 'partial' ? 'Flow unconfirmed in sampled swaps' : 'Holder evidence unavailable' };
    case 'fresh': return { state: 'unavailable', note: job.enrichment?.freshWallets?.status === 'incomplete' ? 'Age evidence incomplete' : 'Age evidence unavailable' };
    case 'volume_makers': return { state: 'unavailable', note: flows.legacy ? 'Not evaluated for this snapshot'
      : makers?.status === 'insufficient' ? 'Coverage insufficient to evaluate' : 'Volume Maker evidence unavailable' };
    case 'organic': return { state: 'unavailable', note: job.enrichment?.cacheOnly && !job.enrichment.cachedWallets
      ? 'Historical checks skipped for this short sample' : 'Historical wallet evidence insufficient' };
    default: return { state: 'unavailable', note: 'Wallet group totals unavailable' };
  }
}
