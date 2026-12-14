export const activityDefaults = {
  minTrades: 5, minSideTrades: 3, minAttributedShare: 0.70, singleShare: 0.50,
  topThreeShare: 0.65, spreadTopFiveShare: 0.50, spreadWallets: 6, imbalanceRatio: 2, repeatTrades: 2,
};

export type ActivityRules = typeof activityDefaults;

export interface WalletActivity {
  wallet: string;
  buyUsd: number;
  sellUsd: number;
  netUsd: number;
  buyTrades: number;
  sellTrades: number;
}

export interface ObservedTrade {
  id: string;
  wallet: string | null;
  usd: number;
  side: 'buy' | 'sell';
  time: string | null;
}

export const compareText = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
export const shareOf = (value: number, total: number) => total > 0 ? value / total : null;

export function measureActivity(wallets: WalletActivity[], trades: ObservedTrade[],
  totals: { buyUsd: number; sellUsd: number; buyTrades: number; sellTrades: number },
  unattributed: { buyUsd: number; sellUsd: number }, rules: ActivityRules) {
  const side = (key: 'buy' | 'sell') => {
    const value = key === 'buy' ? 'buyUsd' : 'sellUsd';
    const count = key === 'buy' ? 'buyTrades' : 'sellTrades';
    const active = wallets.filter((wallet) => wallet[count] > 0);
    const ranked = active.filter((wallet) => wallet[value] > 0)
      .sort((a, b) => b[value] - a[value] || compareText(a.wallet, b.wallet));
    const concentration = ([1, 3, 5] as const).map((size) => {
      const top = ranked.slice(0, size);
      return { size, wallets: top.length, share: shareOf(top.reduce((sum, item) => sum + item[value], 0), totals[value]) };
    });
    const repeated = active.filter((wallet) => wallet[count] >= rules.repeatTrades)
      .sort((a, b) => b[count] - a[count] || b[value] - a[value] || compareText(a.wallet, b.wallet));
    return { ranked: ranked.slice(0, 5), concentration, repeatedWallets: repeated,
      uniqueWallets: active.length, unattributedUsd: unattributed[value], trades: totals[count], volumeUsd: totals[value] };
  };
  return {
    buy: side('buy'), sell: side('sell'),
    byAbsoluteNet: [...wallets].sort((a, b) => Math.abs(b.netUsd) - Math.abs(a.netUsd) || compareText(a.wallet, b.wallet)).slice(0, 5),
    largestTrades: [...trades].sort((a, b) => b.usd - a.usd || compareText(a.id, b.id)).slice(0, 5),
    imbalance: {
      buyToSell: shareOf(totals.buyUsd, totals.sellUsd), sellToBuy: shareOf(totals.sellUsd, totals.buyUsd),
      netShare: shareOf(totals.buyUsd - totals.sellUsd, totals.buyUsd + totals.sellUsd),
    },
  };
}

export function explainActivity(activity: ReturnType<typeof measureActivity>, rules: ActivityRules,
  coverage: 'unavailable' | 'partial' | 'complete_indexed', preferredSide?: 'buy' | 'sell') {
  const { buy, sell, imbalance } = activity;
  if (coverage === 'unavailable') return { kind: 'unavailable', text: 'Trade data is unavailable for this window.' } as const;
  if (buy.volumeUsd + sell.volumeUsd === 0) return { kind: 'empty', text: 'No measurable swap volume was observed in this window.' } as const;
  if (buy.trades + sell.trades < rules.minTrades) {
    return { kind: 'small_sample', text: 'Too few measurable swaps were observed to describe a trading pattern.' } as const;
  }
  const sides = preferredSide ? [preferredSide] : sell.volumeUsd >= buy.volumeUsd ? ['sell', 'buy'] as const : ['buy', 'sell'] as const;
  for (const name of sides) {
    const side = activity[name];
    if (side.trades < rules.minSideTrades || !side.volumeUsd) continue;
    const [one, three] = side.concentration;
    const leader = (one.share ?? 0) >= rules.singleShare ? one
      : three.wallets === 3 && (three.share ?? 0) >= rules.topThreeShare ? three : null;
    if (leader) return { kind: 'concentration', side: name, text: `${leader.size === 1 ? 'One wallet accounts' : 'Three wallets account'} for ${Math.floor(leader.share! * 100)}% of observed ${name} volume.` } as const;
  }
  for (const name of sides) {
    const side = activity[name];
    const opposite = activity[name === 'buy' ? 'sell' : 'buy'];
    if (side.trades < rules.minSideTrades || !side.volumeUsd) continue;
    if (!opposite.volumeUsd) return { kind: 'one_sided', side: name, text: `Only ${name} volume was observed among measurable swaps.` } as const;
    const multiple = name === 'buy' ? imbalance.buyToSell : imbalance.sellToBuy;
    if (multiple !== null && multiple >= rules.imbalanceRatio) {
      return { kind: 'imbalance', side: name, text: `${name === 'buy' ? 'Buy' : 'Sell'} volume is ${multiple.toFixed(1)}x observed ${name === 'buy' ? 'sell' : 'buy'} volume.` } as const;
    }
  }
  for (const name of sides) {
    const side = activity[name];
    if (side.trades >= rules.minSideTrades && side.uniqueWallets >= rules.spreadWallets
      && (side.concentration[2].share ?? 1) <= rules.spreadTopFiveShare
      && 1 - side.unattributedUsd / side.volumeUsd >= rules.minAttributedShare) {
      return { kind: 'spread', side: name, text: `Observed ${name === 'buy' ? 'buying' : 'selling'} is spread across ${side.uniqueWallets} wallets.` } as const;
    }
  }
  if (preferredSide) {
    const side = activity[preferredSide];
    const label = preferredSide === 'buy' ? 'Buy' : 'Sell';
    return { kind: 'side_activity', side: preferredSide,
      text: side.trades
        ? `${label} volume totaled ${new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 2 }).format(side.volumeUsd)} across ${side.trades} observed swaps.`
        : `No ${preferredSide} volume was observed among measurable swaps.` } as const;
  }
  return { kind: 'neutral', text: 'Observed trades show no clear concentration or buy/sell imbalance.' } as const;
}

export const sampledNote = 'Observed swaps are a sample of this window.';
/** 'sampled' marks a materially sampled long window (exact coverage under 90% of 1H or longer): statements stay scoped. */
export function withCoverageWarning(text: string, coverage: string) {
  return coverage === 'sampled' ? text + ' ' + sampledNote : coverage === 'partial' ? text + ' Trade coverage is partial.' : text;
}
export function insightCoverage(coverage: { trades: string; coveredShare?: number }, windowSeconds: number) {
  return coverage.trades === 'partial' && windowSeconds >= 3_600 && (coverage.coveredShare ?? 0) < 0.9 ? 'sampled' : coverage.trades;
}
