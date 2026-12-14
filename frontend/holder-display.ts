import type { HolderResponse } from '../supabase/functions/holder-intelligence/metrics.ts';
import { duration, money, signed } from './display.ts';

export type ReadyHolder = Extract<HolderResponse, { status: 'ready' }>;
export const allocationColors = ['#8566dd', '#2489a5', '#35835b', '#c57332', '#c65b81', '#8189a3'];
export const holderPercent = (fraction: number) => new Intl.NumberFormat('en-US', { style: 'percent', maximumFractionDigits: 2 }).format(fraction);

export function formatHolding(seconds: number) {
  const days = Math.floor(seconds / 86_400);
  return days ? days + (days === 1 ? ' day' : ' days') : duration(seconds);
}

export function holderDisplay(data: ReadyHolder | null) {
  const sample = data?.count ?? 0;
  const behavior = data?.behavior;
  const evaluated = behavior ? sample - behavior.insufficient : 0;
  const entry = data?.entryMarketCap ?? data?.entryValuation ?? (data?.entry?.basis !== 'price' ? data?.entry : null);
  const entryLabel = entry?.basis === 'estimated_mcap' ? 'Est. Entry Mcap'
    : entry?.basis === 'fdv' ? 'Average Entry FDV' : entry?.basis === 'estimated_fdv' ? 'Est. Entry FDV' : 'Average Entry Mcap';
  const verifiedDuration = data?.conviction;
  const minimumDuration = data?.minimumConviction;
  const conviction = verifiedDuration ?? minimumDuration;
  const prefix = verifiedDuration ? '' : '≥ ';
  const portfolio = data?.portfolio;
  const pnl = data?.pnl;
  const allocation = data?.allocation;
  const estimatedPnl = Boolean(pnl && (!pnl.verified || pnl.estimated?.count));
  const returnPercent = pnl?.medianReturn == null ? null
    : (pnl.medianReturn > 0 ? '+' : '') + holderPercent(pnl.medianReturn / 100);
  const pnlPartial = !!pnl && pnl.count < sample;
  return { sample, entry, evaluated, behavior, verifiedDuration, minimumDuration, portfolio, pnl, allocation, estimatedPnl,
    metrics: {
      organic: { label: 'Organic Holders', value: evaluated && behavior && (behavior.organic || !behavior.insufficient)
        ? (behavior.insufficient ? '≥ ' : '') + behavior.organic + ' / ' + sample : null },
      concentration: { label: 'Holder Concentration', value: data?.concentration ? holderPercent(data.concentration.share) : null },
      entry: { label: entryLabel, value: entry ? money(entry.mean) : null, detail: entry && 'Median ' + money(entry.median) },
      conviction: { label: 'Holder Conviction', value: conviction ? prefix + formatHolding(conviction.mean) : null,
        detail: conviction && 'Median ' + prefix + formatHolding(conviction.median) },
      portfolio: { label: 'Average Portfolio Value', value: portfolio ? money(portfolio.mean) : null,
        detail: portfolio && 'Median ' + money(portfolio.median) },
      pnl: { label: estimatedPnl ? 'Est. Unrealized PnL' : 'Unrealized PnL', value: pnl ? signed(pnl.usd) : null,
        detail: [!estimatedPnl && pnlPartial && 'Partial', returnPercent && 'Median return ' + returnPercent].filter(Boolean).join(' · ') },
    },
  };
}
