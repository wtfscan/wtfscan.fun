import { describe, expect, it, vi } from 'vitest';
import { assessVolumeMakers, volumeMakerRules, type CoverageTier, type VolumeTrade } from '../supabase/functions/_shared/volume-makers.ts';
import { createFlowEngine } from '../supabase/functions/_shared/capital-flow.ts';
import { bucketFlows } from '../supabase/functions/_shared/timeline.ts';
import { iso } from '../supabase/functions/_shared/trades.ts';

const start = 1_800_000_000;
const whole: CoverageTier[] = [{ minUsd: 10, spans: [[start, start + 86_400]] }];
let serial = 0;
const trade = (wallet: string, time: number, side: 'buy' | 'sell', usd: number, extra: Partial<VolumeTrade> = {}): VolumeTrade =>
  ({ id: 't' + serial++, wallet, signature: 's' + serial, time, side, usd, tokens: usd * 1000, pool: 'P1', ...extra });
/** `count` round trips of `usd`, each sell `gap` seconds after its buy, one trip every `every` seconds. */
const cycles = (wallet: string, count: number, usd: number, gap = 60, every = 600, from = start) =>
  Array.from({ length: count }, (_, index) => [trade(wallet, from + index * every, 'buy', usd * (1 + (index % 3) * 0.01)),
    trade(wallet, from + index * every + gap, 'sell', usd * (1 + (index % 3) * 0.01))]).flat();
const verdict = (trades: VolumeTrade[], tiers = whole, rules = volumeMakerRules) =>
  assessVolumeMakers(trades, tiers, rules).results.get(trades[0].wallet);

describe('TASK-047 Volume Makers rules', () => {
  it('identifies a genuine repetitive high-turnover wallet with explainable reasons', () => {
    const result = verdict(cycles('maker', 15, 120));
    expect(result).toMatchObject({ verdict: 'volume_maker', swaps: 30, buys: 15, sells: 15, cycles: 15, minUsd: 10 });
    expect(result!.netShare!).toBeLessThan(0.02);
    expect(result!.reasons).toEqual(expect.arrayContaining(['high_turnover', 'low_net_exposure', 'repeated_cycles', 'repeated_sizes']));
  });
  it('does not classify an active directional investor', () => {
    const buys = Array.from({ length: 22 }, (_, index) => trade('investor', start + index * 900, 'buy', 200 + index * 13));
    const sells = Array.from({ length: 5 }, (_, index) => trade('investor', start + 30_000 + index * 3_600, 'sell', 150));
    expect(verdict([...buys, ...sells])!.verdict).toBe('clear');
  });
  it('does not classify a wallet taking profits', () => {
    const buys = Array.from({ length: 12 }, (_, index) => trade('profit', start + index * 1_200, 'buy', 300));
    const sells = Array.from({ length: 10 }, (_, index) => trade('profit', start + 20_000 + index * 2_000, 'sell', 520));
    const result = verdict([...buys, ...sells])!;
    expect(result.verdict).not.toBe('volume_maker');
    expect(result.reasons).toContain('directional_usd');
  });
  it('keeps routed and arbitrage transactions out of cycles', () => {
    // One transaction buys in one pool and sells in another, repeatedly: balanced turnover, but no cycle evidence.
    const routed = Array.from({ length: 15 }, (_, index) => [
      trade('arb', start + index * 300, 'buy', 400, { signature: 'tx' + index, pool: 'P1' }),
      trade('arb', start + index * 300, 'sell', 401, { signature: 'tx' + index, pool: 'P2' })]).flat();
    const result = verdict(routed)!;
    expect(result).toMatchObject({ verdict: 'uncertain', cycles: 0, routed: 15 });
    expect(result.reasons[0]).toBe('routing_or_arbitrage');
  });
  it('counts same-pool round trips in one transaction as a supporting signal', () => {
    const atomic = Array.from({ length: 12 }, (_, index) => [
      trade('atomic', start + index * 450, 'buy', 250, { signature: 'tx' + index }),
      trade('atomic', start + index * 450, 'sell', 249, { signature: 'tx' + index })]).flat();
    const result = verdict(atomic)!;
    expect(result.verdict).toBe('volume_maker');
    expect(result.reasons).toContain('same_transaction_round_trips');
  });
  it('does not classify a whale with near-neutral exposure from a few large swaps', () => {
    const whale = [trade('whale', start, 'buy', 50_000), trade('whale', start + 7_200, 'sell', 49_000),
      trade('whale', start + 20_000, 'buy', 30_000), trade('whale', start + 40_000, 'sell', 31_000)];
    expect(assessVolumeMakers(whale, whole).results.has('whale')).toBe(false);
  });
  it('does not classify repeated small trades below the turnover floor', () => {
    const result = verdict(cycles('small', 15, 20))!;
    expect(result.verdict).toBe('clear');
    expect(result.reasons).toContain('low_turnover');
  });
  it('does not classify from low net flow alone (slow, unrelated buys and sells)', () => {
    const result = verdict(cycles('slow', 15, 120, 3_000, 6_000))!;
    expect(result.cycles).toBe(0);
    expect(result.verdict).not.toBe('volume_maker');
  });
  it('never bridges missing intervals or reads swaps outside covered spans', () => {
    // Every swap is observed, but each in its own covered span: the gaps between them were not observed.
    const split = cycles('gaps', 15, 120, 60);
    const tiers: CoverageTier[] = [{ minUsd: 10, spans: split.map(({ time }) => [time, time] as [number, number]) }];
    const result = verdict(split, tiers)!;
    expect(result.cycles).toBe(0);
    expect(result.verdict).not.toBe('volume_maker');
    // A wallet observed mostly outside proven spans is not evaluated at all.
    const outside = verdict(cycles('outside', 15, 120), [{ minUsd: 10, spans: [[start, start + 1_500]] }])!;
    expect(outside).toMatchObject({ verdict: 'insufficient', reasons: ['outside_covered_spans'] });
  });
  it('evaluates a dense sample at one uniform proven threshold', () => {
    // $10 is proven for one hour only; $500 across the day. The wallet trades $600 round trips all day plus small swaps.
    const big = cycles('dense', 14, 600, 60, 5_000);
    const small = Array.from({ length: 8 }, (_, index) => trade('dense', start + 100 + index * 60, 'buy', 15));
    const tiers: CoverageTier[] = [{ minUsd: 10, spans: [[start, start + 3_600]] }, { minUsd: 500, spans: [[start, start + 86_400]] }];
    const result = verdict([...small, ...big], tiers)!;
    expect(result).toMatchObject({ verdict: 'volume_maker', minUsd: 500, swaps: 28 });
  });
  it('is stable for the documented threshold sweep and conservative at stricter values', () => {
    const trades = cycles('maker', 15, 120);
    expect(verdict(trades, whole, { ...volumeMakerRules, minCycles: 10 })!.verdict).toBe('volume_maker');
    expect(verdict(trades, whole, { ...volumeMakerRules, minSwaps: 40 })!.verdict).not.toBe('volume_maker');
    expect(verdict(trades, whole, { ...volumeMakerRules, minGrossUsd: 10_000 })!.verdict).not.toBe('volume_maker');
  });
});

describe('TASK-047A five-swap thresholds', () => {
  it('qualifies five swaps with two buys, two sells and two quick cycles', () => {
    const five = [trade('five', start, 'buy', 300), trade('five', start + 60, 'sell', 298), trade('five', start + 600, 'buy', 305),
      trade('five', start + 660, 'sell', 301), trade('five', start + 3_000, 'buy', 20)];
    expect(volumeMakerRules).toMatchObject({ minSwaps: 5, minBuys: 2, minSells: 2, minCycles: 2 });
    expect(verdict(five)).toMatchObject({ verdict: 'volume_maker', swaps: 5, buys: 3, sells: 2, cycles: 2 });
  });
  it('does not assess four swaps', () => {
    const four = [trade('four', start, 'buy', 400), trade('four', start + 60, 'sell', 400), trade('four', start + 600, 'buy', 400),
      trade('four', start + 660, 'sell', 400)];
    expect(assessVolumeMakers(four, whole).results.has('four')).toBe(false);
  });
  it('does not qualify directional five-swap trading', () => {
    const buys = [0, 300, 600, 900].map((offset) => trade('dir', start + offset, 'buy', 400));
    const result = verdict([...buys, trade('dir', start + 960, 'sell', 390)])!;
    expect(result.verdict).toBe('clear');
    expect(result.reasons).toEqual(expect.arrayContaining(['one_sided', 'directional_usd']));
  });
  it('does not qualify unrelated buys and sells hours apart', () => {
    const spread = [0, 4, 8, 12, 16, 20].map((hour, index) => trade('apart', start + hour * 3_600, index % 2 ? 'sell' : 'buy', 300));
    const result = verdict(spread)!;
    expect(result.cycles).toBe(0);
    expect(result.verdict).not.toBe('volume_maker');
  });
  it('does not qualify balanced five swaps below the turnover floor', () => {
    const small = [trade('small5', start, 'buy', 150), trade('small5', start + 60, 'sell', 150), trade('small5', start + 600, 'buy', 150),
      trade('small5', start + 660, 'sell', 150), trade('small5', start + 900, 'buy', 150)];
    expect(verdict(small)!.reasons).toContain('low_turnover');
  });
});

describe('TASK-047 classification integrity', () => {
  const mint = 'A'.repeat(32);
  const quote = 'B'.repeat(32);
  const pool = 'E'.repeat(32);
  const frequentMaker = 'C'.repeat(32);
  const frequentInvestor = 'D'.repeat(32);
  const whaleMaker = 'F'.repeat(32);
  const casual = 'G'.repeat(32);
  const now = 1_800_100_000;
  let id = 0;
  const swap = (time: number, wallet: string, buy: boolean, usd: number) => ({ id: 'x' + id++, attributes: {
    block_timestamp: iso(time), tx_hash: 'H'.repeat(80) + String(id).padStart(8, '0'), tx_from_address: wallet, pool_address: pool,
    kind: buy ? 'buy' : 'sell', from_token_address: buy ? quote : mint, to_token_address: buy ? mint : quote,
    from_token_amount: String(buy ? usd : usd * 1000), to_token_amount: String(buy ? usd * 1000 : usd), volume_in_usd: String(usd) } });
  const round = (wallet: string, count: number, usd: number, offset: number) => Array.from({ length: count }, (_, index) =>
    [swap(now - 3_500 + offset + index * 160, wallet, true, usd), swap(now - 3_500 + offset + index * 160 + 40, wallet, false, usd)]).flat();
  const rows = [...round(frequentMaker, 12, 150, 0), ...round(whaleMaker, 11, 900, 7),
    ...Array.from({ length: 6 }, (_, index) => swap(now - 3_000 + index * 400, frequentInvestor, true, 80)),
    swap(now - 100, casual, false, 33), swap(now - 50, casual, true, 12)];
  const history = (wallet: string) => Array.from({ length: 50 }, (_, index) => swap(now - (17 - (index % 5) * 4) * 86_400, wallet, true, 1));
  const page = (data: unknown[]) => Response.json({ data, meta: { next_cursor: null } });

  it('ranks Volume Makers below Whales and above Organic, keeps secondary labels and reconciles every swap once', async () => {
    const request = vi.fn<typeof fetch>((input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('trades/range')) return Promise.resolve(page(rows));
      if (url.pathname.endsWith('top_holders')) return Promise.resolve(Response.json({ data: { attributes: {
        holders: [{ address: whaleMaker, rank: 1 }], last_updated_at: iso(now - 10) } } }));
      const wallet = [frequentMaker, frequentInvestor].find((address) => url.pathname.includes(address));
      return Promise.resolve(page(wallet ? history(wallet) : []));
    });
    const engine = createFlowEngine({ apiKey: 'fixture', minUsd: 0, now: () => now, request, limits: { requestSpacingMs: 0 } });
    const analysis = await engine.begin({ mint, window: '1H', asOf: now, evidence: { verifiedIndividualOwners: new Set([whaleMaker]) } });
    const result = await analysis.enrich();
    const primary = (wallet: string) => result.wallets.find((entry) => entry.wallet === wallet);
    expect(primary(frequentMaker)).toMatchObject({ primary: 'volume_makers' });
    expect(primary(whaleMaker)).toMatchObject({ primary: 'whales', secondary: ['volume_makers'] });
    expect(primary(frequentInvestor)?.primary).toBe('experienced');
    expect(primary(casual)?.primary).toBe('others_unknown');
    expect(result.evidence.experienced).toMatchObject({ qualifying: 2, withheldVolumeMakers: 1 });
    expect(result.evidence.volumeMakers).toMatchObject({ identified: 2, sampled: false });
    // Non-additive label total includes the Whale; the primary group does not.
    expect(result.evidence.volumeMakers.labeledBuyUsd).toBeGreaterThan(result.cohorts.volume_makers.buyUsd);
    for (const side of ['buyUsd', 'sellUsd', 'buyTrades', 'sellTrades'] as const) {
      expect(Object.values(result.cohorts).reduce((sum, cohort) => sum + cohort[side], 0)).toBeCloseTo(result.totals[side], 9);
    }
    const { all, groups } = analysis.timeline(result.wallets);
    all.forEach((bucket, index) => bucket.forEach((value, side) =>
      expect(Object.values(groups!).reduce((sum, series) => sum + series![index][side], 0)).toBeCloseTo(value, 9)));
    expect(bucketFlows([], now - 3_600, now, 300, result.wallets).groups).toHaveProperty('volume_makers');
  });
});
