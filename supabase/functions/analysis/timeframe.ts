import type { PublicWindow } from '../_shared/public-windows.ts';
import { windows } from '../_shared/trades.ts';
import { defaults } from '../scanner/market.ts';

export type Movement = { window: PublicWindow; at: number; change: number; source?: 'candles' | 'rolling' };
export const movementDefaults = { '5M': defaults.change5, '15M': defaults.change15, '1H': 30, '4H': 45, '24H': 65 };

export function selectTimeframe(candidates: Movement[], now: number, thresholds = movementDefaults) {
  const recent = (window: PublicWindow) => windows[window] <= 3600 ? 0 : 1;
  return candidates.filter(({ at, window, change }) => Number.isFinite(change)
    && at <= now && now - at <= 300_000 && Math.abs(change) >= thresholds[window])
    .sort((a, b) => recent(a.window) - recent(b.window)
      || Number(a.source === 'rolling') - Number(b.source === 'rolling')
      || b.at - a.at || windows[a.window] - windows[b.window])[0]?.window ?? null;
}
