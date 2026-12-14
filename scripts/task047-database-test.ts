// TASK-047: wallet model 2 enrichment stays within the persistence limits, and Latest Scans summaries keep Volume
// Maker facts without ranked wallet addresses. Runs against a disposable PostgreSQL with every migration applied.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { worstCaseEnrichment } from './task045-fixtures.ts';

const url = process.env.WTFSCAN_LOCAL_DB_URL;
assert(url && ['127.0.0.1', 'localhost'].includes(new URL(url).hostname), 'Use a disposable local database');
const exec = promisify(execFile);
const sql = async (statement: string) =>
  (await exec('psql', ['-XqAt', '-v', 'ON_ERROR_STOP=1', url, '-c', statement], { maxBuffer: 1 << 24 })).stdout.trim();
const literal = (value: unknown) => '$j$' + JSON.stringify(value) + '$j$::jsonb';
const wallet = (n: number) => String.fromCharCode(65 + (n % 26)).repeat(43) + (n % 10);
const big = 99_999_999.123456789;

function modelTwo(window: Parameters<typeof worstCaseEnrichment>[0]) {
  const base = worstCaseEnrichment(window);
  const series = base.timelineGroups.experienced.map(([buy, sell, swaps]) => [buy + 0.123456789, sell + 0.987654321, swaps]);
  const flow = { buyUsd: big, sellUsd: big, netUsd: -big, buyTrades: 99_999, sellTrades: 99_999 };
  return { ...base, walletModel: 2,
    experienced: { ...base.experienced, count: 99_999, withheld: { volumeMakers: 99_999, uncertain: 99_999 } },
    volumeMakers: { status: 'identified', methodology: 2, flow, count: 99_999, grossShare: 0.123456789, sampled: true,
      evaluated: 99_999, uncertain: 99_999, insufficient: 99_999,
      reasons: { high_turnover: 99_999, low_net_exposure: 99_999, repeated_cycles: 99_999, repeated_sizes: 99_999,
        regular_cadence: 99_999, same_transaction_round_trips: 99_999, cycles_across_pools: 99_999 },
      thresholds: Object.fromEntries([10, 15, 20, 25, 35, 50, 75, 100, 150, 250, 500, 1000, 2500, 5000].map((tier) => [tier, 99_999])),
      labeled: { nonAdditive: true, count: 99_999, grossUsd: big, grossShare: 0.123456789 },
      wallets: Array.from({ length: 15 }, (_, index) => wallet(index)) },
    timelineGroups: { ...base.timelineGroups, volume_makers: series } };
}

for (const window of ['5M', '15M', '1H', '4H', '24H'] as const) {
  const size = Number(await sql(`select pg_column_size(${literal(modelTwo(window))})`));
  assert(size <= 32_768, `${window} enrichment ${size} bytes exceeds the 32,768-byte limit`);
  console.log(`${window} worst-case model 2 enrichment: ${size} bytes (uncompressed ${JSON.stringify(modelTwo(window)).length})`);
}

const job = {
  id: '00000000-0000-4000-8000-000000000047', state: 'complete', cutoff: 1_800_000_000,
  initial: { result: { totals: { buyUsd: 10, sellUsd: 12, measurableTrades: 40 },
    coverage: { trades: 'complete_indexed', observedTrades: 40, missingUsd: 0, missingDirection: 0, excludedIdentityOrTime: 0,
      unattributedBuyUsd: 0, unattributedSellUsd: 0 },
    activity: { buy: { trades: 20, volumeUsd: 10, uniqueWallets: 3, unattributedUsd: 0, concentration: [] },
      sell: { trades: 20, volumeUsd: 12, uniqueWallets: 3, unattributedUsd: 0, concentration: [] }, imbalance: {} },
    insight: { kind: 'balanced', text: 'x' } } },
  enrichment: modelTwo('24H'),
};
const summary = JSON.parse(await sql(`select public.m7_recent_summary(jsonb_populate_record(null::public.analysis_jobs, ${literal(job)}))`));
assert.equal(summary.enrichment.volumeMakers.grossShare, 0.123456789);
assert.equal(summary.enrichment.volumeMakers.labeled.nonAdditive, true);
assert.equal(summary.enrichment.volumeMakers.wallets, undefined);
assert.equal(summary.enrichment.walletModel, 2);
for (const removed of ['timelineGroups', 'experiencedWallets']) assert.equal(summary.enrichment[removed], undefined);
const summarySize = Number(await sql(`select pg_column_size(public.m7_recent_summary(jsonb_populate_record(null::public.analysis_jobs, ${literal(job)})))`));
assert(summarySize <= 6_144, `summary ${summarySize} bytes exceeds 6,144`);
console.log(`Latest Scans summary: ${summarySize} bytes, Volume Maker wallets stripped`);
console.log('task047 database checks passed');
