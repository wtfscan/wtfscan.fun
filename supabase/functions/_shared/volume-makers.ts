/**
 * TASK-047 Volume Makers: wallets with repeated, high-turnover trading and limited directional exposure in observed
 * swaps. Deterministic and explainable; it uses only swaps already collected for the analysis (no provider requests).
 * It does not establish intent, automation, market-making agreements or manipulation.
 *
 * Coverage safeguards: only swaps inside exact base-threshold covered spans are evaluated, a buy/sell cycle must have
 * both legs inside one contiguous covered span, and a wallet whose observed USD lies mostly outside those spans is not
 * evaluated. Absence of the pattern is never evidence of organic trading.
 */
/** 2: TASK-047 (20 swaps, 5 buys, 5 sells, 5 cycles). 3: TASK-047A (5 swaps, 2 buys, 2 sells, 2 cycles). */
export const walletModel = 3;

export const volumeMakerRules: Readonly<{
  minSwaps: number; minBuys: number; minSells: number; minGrossUsd: number; maxNetShare: number; maxTokenNetShare: number;
  cycleSeconds: number; cycleSizeRatio: number; minCycles: number; minCycleSwapShare: number; minSupport: number;
  sizeTolerance: number; repeatedSizeShare: number; minGaps: number; maxCadenceVariation: number; minEvaluableShare: number;
  watchSwaps: number; watchCycles: number;
}> = {
  /** Evaluable swaps, buys and sells, and USD turnover a wallet needs before it can be assessed at all. */
  minSwaps: 5, minBuys: 2, minSells: 2, minGrossUsd: 1_000,
  /** |buy USD − sell USD| / gross USD, and the same for token quantity when every swap reports it. */
  maxNetShare: 0.10, maxTokenNetShare: 0.15,
  /** A cycle: a swap followed by the opposite side within `cycleSeconds`, sizes within `cycleSizeRatio`, one span. */
  cycleSeconds: 900, cycleSizeRatio: 0.5, minCycles: 2,
  /** Share of evaluable swaps that belong to cycles. */
  minCycleSwapShare: 0.5,
  /** Supporting repetition signals required in addition to the turnover and cycle rules (of four; reported always). */
  minSupport: 0,
  /** Repeated sizes: the largest group of swaps within ±3% of one another. */
  sizeTolerance: 0.03, repeatedSizeShare: 0.4,
  /** Regular cadence: coefficient of variation of in-span gaps between swaps, over at least `minGaps` gaps. */
  minGaps: 10, maxCadenceVariation: 0.6,
  /** Share of a wallet's observed USD that must lie inside the evaluable spans. */
  minEvaluableShare: 0.5,
  /**
   * Uncertain: balanced high turnover (every turnover rule met) with too few or non-dominant cycles, or turnover
   * carried mostly by routed or arbitrage transactions. Kept out of Organic; never counted as Volume Makers.
   */
  // Assessment gate: equal to `minSwaps`, so every wallet that could qualify is assessed.
  watchSwaps: 5, watchCycles: 2,
};
export type VolumeMakerRules = typeof volumeMakerRules;

export type VolumeTrade = { id: string; wallet: string; signature: string | null; time: number; side: 'buy' | 'sell';
  usd: number; tokens: number | null; pool: string | null };
export type VolumeVerdict = 'volume_maker' | 'uncertain' | 'clear' | 'insufficient';
export type VolumeAssessment = {
  verdict: VolumeVerdict; reasons: string[];
  swaps: number; buys: number; sells: number; grossUsd: number; netShare: number | null; tokenNetShare: number | null;
  cycles: number; atomic: number; routed: number; repeatedSizeShare: number; cadenceVariation: number | null; pools: number;
  evaluableShare: number;
  /** Uniform USD threshold of the evaluated swaps (every swap of at least this size inside proven spans). */
  minUsd: number | null;
};

/** Index of the covered span containing `time`, or -1. Spans are inclusive whole seconds, sorted and disjoint. */
function spanOf(spans: readonly (readonly [number, number])[], time: number) {
  let lo = 0, hi = spans.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (time < spans[mid][0]) hi = mid - 1;
    else if (time > spans[mid][1]) lo = mid + 1;
    else return mid;
  }
  return -1;
}

export type CoverageTier = { minUsd: number; spans: readonly (readonly [number, number])[] };

/** Swaps of at least the tier threshold inside spans proven at that threshold: an exact, uniform subset. */
function within(trades: readonly VolumeTrade[], tier: CoverageTier) {
  const inside: (VolumeTrade & { span: number })[] = [];
  for (const trade of trades) {
    if (trade.usd < tier.minUsd) continue;
    const span = spanOf(tier.spans, trade.time);
    if (span >= 0) inside.push({ ...trade, span });
  }
  return inside;
}

function assess(trades: VolumeTrade[], tiers: readonly CoverageTier[], rules: VolumeMakerRules): VolumeAssessment {
  const observedUsd = trades.reduce((sum, trade) => sum + trade.usd, 0);
  // One uniform threshold per wallet: the lowest proven tier that holds most of its observed USD.
  let tier = tiers[0];
  let inside = tier ? within(trades, tier) : [];
  for (const candidate of tiers) {
    const found = within(trades, candidate);
    tier = candidate;
    inside = found;
    if (found.reduce((sum, trade) => sum + trade.usd, 0) >= rules.minEvaluableShare * observedUsd) break;
  }
  inside.sort((a, b) => a.time - b.time || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  let buys = 0, sells = 0, buyUsd = 0, sellUsd = 0, boughtTokens = 0, soldTokens = 0, tokensKnown = true;
  for (const trade of inside) {
    if (trade.side === 'buy') { buys++; buyUsd += trade.usd; boughtTokens += trade.tokens ?? 0; }
    else { sells++; sellUsd += trade.usd; soldTokens += trade.tokens ?? 0; }
    if (trade.tokens === null || !(trade.tokens > 0)) tokensKnown = false;
  }
  const grossUsd = buyUsd + sellUsd;
  const netShare = grossUsd > 0 ? Math.abs(buyUsd - sellUsd) / grossUsd : null;
  const tokenNetShare = tokensKnown && boughtTokens + soldTokens > 0
    ? Math.abs(boughtTokens - soldTokens) / (boughtTokens + soldTokens) : null;
  const evaluableShare = observedUsd > 0 ? grossUsd / observedUsd : 0;

  // One transaction with both a buy and a sell: in one pool an atomic round trip; across pools routing or arbitrage.
  const bySignature = new Map<string, (typeof inside)[number][]>();
  for (const trade of inside) if (trade.signature) {
    const list = bySignature.get(trade.signature);
    if (list) list.push(trade); else bySignature.set(trade.signature, [trade]);
  }
  const routedIds = new Set<string>();
  let atomic = 0, routed = 0;
  for (const list of bySignature.values()) {
    if (!list.some((trade) => trade.side === 'buy') || !list.some((trade) => trade.side === 'sell')) continue;
    if (new Set(list.map((trade) => trade.pool)).size === 1 && list[0].pool) atomic++;
    else { routed++; for (const trade of list) routedIds.add(trade.id); }
  }

  // Non-overlapping cycles, greedily in time order; routed swaps are excluded and never form cycles.
  let cycles = 0;
  const cyclePools = new Set<string>();
  let open: (typeof inside)[number] | null = null;
  for (const trade of inside) {
    if (routedIds.has(trade.id)) continue;
    if (open && open.side !== trade.side && open.span === trade.span && trade.time - open.time <= rules.cycleSeconds
      && Math.min(open.usd, trade.usd) >= rules.cycleSizeRatio * Math.max(open.usd, trade.usd)) {
      cycles++;
      if (trade.pool) cyclePools.add(trade.pool);
      open = null;
    } else open = trade;
  }

  // Repeated sizes: the widest ±tolerance window over log sizes.
  const sizes = inside.map((trade) => Math.log(Math.max(trade.usd, 1e-9))).sort((a, b) => a - b);
  const width = Math.log(1 + rules.sizeTolerance) * 2;
  let best = 0;
  for (let lo = 0, hi = 0; hi < sizes.length; hi++) {
    while (sizes[hi] - sizes[lo] > width) lo++;
    best = Math.max(best, hi - lo + 1);
  }
  const repeatedSizeShare = inside.length ? best / inside.length : 0;

  // Cadence over gaps inside one covered span only: a missing interval is never read as a pause or as continuity.
  const gaps: number[] = [];
  for (let index = 1; index < inside.length; index++) {
    if (inside[index].span === inside[index - 1].span) gaps.push(inside[index].time - inside[index - 1].time);
  }
  let cadenceVariation: number | null = null;
  if (gaps.length >= rules.minGaps) {
    const mean = gaps.reduce((sum, gap) => sum + gap, 0) / gaps.length;
    const variance = gaps.reduce((sum, gap) => sum + (gap - mean) ** 2, 0) / gaps.length;
    cadenceVariation = mean > 0 ? Math.sqrt(variance) / mean : null;
  }

  const support = [
    repeatedSizeShare >= rules.repeatedSizeShare ? 'repeated_sizes' : null,
    cadenceVariation !== null && cadenceVariation <= rules.maxCadenceVariation ? 'regular_cadence' : null,
    atomic >= 2 ? 'same_transaction_round_trips' : null,
    cyclePools.size >= 2 ? 'cycles_across_pools' : null,
  ].filter((reason): reason is string => !!reason);
  const base = { swaps: inside.length, buys, sells, grossUsd, netShare, tokenNetShare, cycles, atomic, routed,
    repeatedSizeShare, cadenceVariation, pools: cyclePools.size, evaluableShare, minUsd: tier?.minUsd ?? null };

  if (inside.length < rules.watchSwaps || evaluableShare < rules.minEvaluableShare) {
    return { ...base, verdict: 'insufficient', reasons: [evaluableShare < rules.minEvaluableShare ? 'outside_covered_spans' : 'too_few_swaps'] };
  }
  const turnover = [
    inside.length >= rules.minSwaps ? null : 'too_few_swaps',
    buys >= rules.minBuys && sells >= rules.minSells ? null : 'one_sided',
    grossUsd >= rules.minGrossUsd ? null : 'low_turnover',
    netShare !== null && netShare <= rules.maxNetShare ? null : 'directional_usd',
    tokenNetShare === null || tokenNetShare <= rules.maxTokenNetShare ? null : 'directional_tokens',
    cycles >= rules.minCycles ? null : 'few_cycles',
    cycles * 2 >= rules.minCycleSwapShare * inside.length ? null : 'cycles_not_dominant',
    support.length >= rules.minSupport ? null : 'no_repetition_signal',
  ].filter((reason): reason is string => !!reason);
  if (!turnover.length) {
    return { ...base, verdict: 'volume_maker', reasons: ['high_turnover', 'low_net_exposure', 'repeated_cycles', ...support] };
  }
  // Balanced turnover without enough cycle evidence, or turnover carried by routed transactions: uncertain, never Organic.
  const routedHeavy = routedIds.size >= inside.length * 0.5 && netShare !== null && netShare <= rules.maxNetShare;
  const balanced = inside.length >= rules.minSwaps && buys >= rules.minBuys && sells >= rules.minSells
    && grossUsd >= rules.minGrossUsd && netShare !== null && netShare <= rules.maxNetShare && cycles >= rules.watchCycles;
  if (routedHeavy || balanced) return { ...base, verdict: 'uncertain', reasons: [routedHeavy ? 'routing_or_arbitrage' : 'partial_pattern', ...turnover] };
  if (inside.length < rules.minSwaps) return { ...base, verdict: 'insufficient', reasons: ['too_few_swaps'] };
  return { ...base, verdict: 'clear', reasons: turnover };
}

/**
 * Assesses every wallet with at least `watchSwaps` observed swaps. `tiers` are exact covered spans per USD threshold
 * (inclusive seconds, every swap of at least `minUsd` inside them); a complete dataset passes one tier over the window.
 */
export function assessVolumeMakers(trades: readonly VolumeTrade[], tiers: readonly CoverageTier[],
  rules: VolumeMakerRules = volumeMakerRules) {
  const sorted = [...tiers].sort((a, b) => a.minUsd - b.minUsd)
    .map(({ minUsd, spans }) => ({ minUsd, spans: [...spans].sort((a, b) => a[0] - b[0]) }));
  const byWallet = new Map<string, VolumeTrade[]>();
  for (const trade of trades) {
    const list = byWallet.get(trade.wallet);
    if (list) list.push(trade); else byWallet.set(trade.wallet, [trade]);
  }
  const results = new Map<string, VolumeAssessment>();
  const verdicts: Record<VolumeVerdict, number> = { volume_maker: 0, uncertain: 0, clear: 0, insufficient: 0 };
  for (const [wallet, list] of byWallet) {
    if (list.length < rules.watchSwaps) continue;
    const result = assess(list, sorted, rules);
    results.set(wallet, result);
    verdicts[result.verdict]++;
  }
  return { results, verdicts, evaluated: verdicts.volume_maker + verdicts.uncertain + verdicts.clear };
}

/** Methodology text shared by the API and the interface. */
export const volumeMakerMethodology = 'Volume Makers are wallets exhibiting repeated, high-turnover trading patterns with '
  + 'limited directional exposure in observed swaps. This classification does not establish intent, automation, '
  + 'market-making agreements or market manipulation.';
