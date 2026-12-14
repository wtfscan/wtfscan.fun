import { fields, number } from './coingecko.ts';

export type Valuation = { kind: 'market_cap' | 'fdv'; usd: number };
export type Launchpad = { name: 'Pump.fun'; source: 'coingecko_launch_curve' };

export function positive(value: unknown) {
  const amount = number(value);
  return amount !== null && amount > 0 ? amount : null;
}

export function valuation(token: unknown, basePool?: unknown): Valuation | null {
  const cap = positive(fields(token).market_cap_usd) ?? positive(fields(basePool).market_cap_usd);
  if (cap !== null) return { kind: 'market_cap', usd: cap };
  const fdv = positive(fields(token).fdv_usd) ?? positive(fields(basePool).fdv_usd);
  return fdv === null ? null : { kind: 'fdv', usd: fdv };
}

// The launch-curve relationship and an explicit launch lifecycle must agree.
export function launchpad(dex: string | null, isBase: boolean, completed: boolean | null): Launchpad | null {
  return dex === 'pump-fun' && isBase && completed !== null
    ? { name: 'Pump.fun', source: 'coingecko_launch_curve' } : null;
}
