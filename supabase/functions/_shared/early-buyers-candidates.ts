import type { Pool } from './discovery.ts';
import { mintAddress } from './mint.ts';

export type LaunchHint = { mint: string; hint: number; curve_hint: string; priority: number };
export type CaptureCandidate = LaunchHint | { mint: string };
export const methodology = 2;
/** Scanner discovery stays within one day; a user search may request verification up to 60 days back. */
export const automaticHorizon = 86_400;
export const historicalHorizon = 60 * 86_400;

export function launchHint(mint: string,
  pool: Pick<Pool, 'base' | 'dex' | 'address' | 'createdAt' | 'launch' | 'windows'>, now: number,
  horizon = automaticHorizon): LaunchHint | null {
  if (pool.dex !== 'pump-fun' || pool.base !== mint || !mintAddress(mint) || !mintAddress(pool.address)) return null;
  const created = pool.createdAt;
  if (created === null || created <= 0 || created > now || now - created >= horizon) return null;
  const trades = Math.max(0, Math.min(400, Math.floor(pool.windows.m5?.trades ?? 0)));
  const recentlyGraduated = pool.launch.completed === true && pool.launch.completedAt !== null
    && pool.launch.completedAt <= now && now - pool.launch.completedAt < 3600;
  const priority = (now - created < 1800 ? 400 : 0) + (recentlyGraduated ? 200 : 0) + trades;
  return { mint, hint: Math.floor(created), curve_hint: pool.address, priority };
}
