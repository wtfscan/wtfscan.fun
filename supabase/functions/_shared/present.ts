import { activityDefaults, explainActivity, insightCoverage, withCoverageWarning } from './activity.ts';
import { windows } from './trades.ts';
import type { createFlowEngine } from './capital-flow.ts';
import type { Chart } from '../analysis/market.ts';

type EngineInitial = Awaited<ReturnType<ReturnType<typeof createFlowEngine>['begin']>>['initial'];

/** `coverage` is the dataset coverage; `windowSeconds` decides whether a partial long window is materially sampled. */
export function priceAwareInsight(activity: EngineInitial['activity'], coverage: { trades: EngineInitial['coverage']['trades']; coveredShare?: number },
  chart: Chart | null, windowSeconds: number) {
  const change = chart?.coverage === 'complete' ? chart.changePercent ?? 0 : 0;
  const side = change < 0 ? 'sell' : change > 0 ? 'buy' : undefined;
  const insight = explainActivity(activity, activityDefaults, coverage.trades, side);
  return { ...insight, text: withCoverageWarning(insight.text, insightCoverage(coverage, windowSeconds)) };
}

export function present(initial: EngineInitial, chart: Chart | null) {
  const { totals, coverage, activity } = initial;
  const { latestAgeSeconds: _age, ...fixedCoverage } = coverage;
  return {
    totals,
    coverage: fixedCoverage,
    activity: {
      buy: { ...activity.buy, repeatedWallets: activity.buy.repeatedWallets.slice(0, 5) },
      sell: { ...activity.sell, repeatedWallets: activity.sell.repeatedWallets.slice(0, 5) },
      byAbsoluteNet: activity.byAbsoluteNet, largestTrades: activity.largestTrades, imbalance: activity.imbalance,
    },
    insight: priceAwareInsight(activity, coverage, chart, windows[initial.window]),
  };
}
