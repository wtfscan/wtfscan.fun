// TASK-046: 250-attempt ceiling for explicitly requested public analyses and the bounded persistent swap cache.
// Run on a fresh database with every migration before TASK-046 applied; this script applies TASK-046 itself.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const url = process.env.WTFSCAN_LOCAL_DB_URL;
const migration = process.env.WTFSCAN_TASK046_MIGRATION;
assert(url && ['127.0.0.1', 'localhost'].includes(new URL(url).hostname), 'Use a disposable local database');
assert(migration, 'Set WTFSCAN_TASK046_MIGRATION to the TASK-046 migration path');
const exec = promisify(execFile);
const sql = async (statement: string) =>
  (await exec('psql', ['-XqAt', '-v', 'ON_ERROR_STOP=1', url, '-c', statement], { maxBuffer: 1 << 26 })).stdout.trim();
const service = (statement: string) => sql('set role service_role; ' + statement);
const fails = (statement: string) => sql(statement).then(() => false, () => true);
const mintA = 'A'.repeat(43), mintB = 'B'.repeat(43);
const job = (id: string, publicAnalysis: boolean) => sql(`insert into public.analysis_jobs (id, mint, "window", cutoff, fresh_until,
  created_at, updated_at, state, lease_until, public_analysis) values ('${id}', '${(publicAnalysis ? '1' : '2').repeat(32)}', '24H', 1797000000,
  now() + interval '1 minute', now(), now(), 'running', now() + interval '140 seconds', ${publicAnalysis})`);
const publicJob = '00000000-0000-4000-8000-000000000046', scannerJob = '00000000-0000-4000-8000-000000000047';
await job(publicJob, true);
await job(scannerJob, false);
// Before TASK-046 every job stopped at 100.
await sql(`update public.analysis_jobs set attempts = 100 where id = '${publicJob}'`);
assert.equal(await service(`select public.m2_reserve('${publicJob}', 1, 6000, 0)`), 'analysis_budget_exhausted');
assert(await fails(`update public.analysis_jobs set attempts = 101 where id = '${publicJob}'`));

await exec('psql', ['-Xq', '-v', 'ON_ERROR_STOP=1', url, '-f', migration]);

// Public analyses reserve up to 250; every other job keeps 100. Daily and minute ledgers still apply to each attempt.
await sql("delete from public.api_budget_counters");
assert.equal(await service(`select public.m2_reserve('${publicJob}', 1, 6000, 0)`), 'ok');
await sql(`update public.analysis_jobs set attempts = 249 where id = '${publicJob}'`);
assert.equal(await service(`select public.m2_reserve('${publicJob}', 1, 6000, 0)`), 'ok');
assert.equal(await service(`select public.m2_reserve('${publicJob}', 1, 6000, 0)`), 'analysis_budget_exhausted');
assert(await fails(`update public.analysis_jobs set attempts = 251 where id = '${publicJob}'`));
await sql(`update public.analysis_jobs set attempts = 100 where id = '${scannerJob}'`);
assert.equal(await service(`select public.m2_reserve('${scannerJob}', 1, 6000, 0)`), 'analysis_budget_exhausted');
assert(await fails(`update public.analysis_jobs set attempts = 101 where id = '${scannerJob}'`));
await sql("delete from public.api_budget_counters; update public.analysis_jobs set attempts = 0");
const day = await sql(`select (clock_timestamp() at time zone 'UTC')::date`);
await sql(`insert into public.api_budget_counters values ('coingecko-on-demand:${day}', 6000, now() + interval '1 day')`);
assert.equal(await service(`select public.m2_reserve('${publicJob}', 1, 6000, 0)`), 'daily_budget_exhausted');
await sql("delete from public.api_budget_counters");
const minute = await service(`select count(*) filter (where r = 'ok') || ':' || count(*) filter (where r = 'rate_limited')
  from (select public.m2_reserve('${publicJob}', 1, 6000, 0) r from generate_series(1, 250)) t`);
assert.equal(minute, '250:0', 'one job may use its 250 within the 300 per-minute ceiling');
assert.equal(await service(`select public.m2_reserve('${scannerJob}', 1, 6000, 0)`), 'ok');
await sql("update public.api_budget_counters set amount = 300 where bucket like 'coingecko-rpm:%'");
assert.equal(await service(`select public.m2_reserve('${scannerJob}', 1, 6000, 0)`), 'rate_limited');

// Private: browsers' roles can neither read the cache nor call its functions.
for (const role of ['anon', 'authenticated']) {
  assert(await fails(`set role ${role}; select * from public.swap_cache_segments`));
  assert(await fails(`set role ${role}; select public.t46_swap_read('${mintA}', 0, 1)`));
  assert(await fails(`set role ${role}; select public.t46_swap_write('${mintA}', 10, 0, 1, 0, '{}', '{}')`));
}

const payload = (rows: number) => JSON.stringify({ v: 1, d: ['x'.repeat(40)], r: Array.from({ length: rows }, (_, index) => ['s' + index, 5, 1797000000 + index, 'h'.repeat(88), 0, 0, 0, 0, 0, 0, '1', '2', '12.5']) });
const write = (mint: string, min: number, from: number, to: number, rows = 10) => service(
  `select public.t46_swap_write('${mint}', ${min}, ${from}, ${to}, ${rows}, $j$${payload(rows)}$j$::jsonb, '{"source":"test"}')`);
const read = async (mint: string, from: number, to: number) => JSON.parse(await service(`select public.t46_swap_read('${mint}', ${from}, ${to})`));

assert.equal(await write(mintA, 50, 0, 999), 'ok');
assert.equal(await write(mintA, 100, 100, 200), 'covered', 'a lower threshold over wider bounds already proves it');
assert.equal(await write(mintA, 10, 0, 499), 'ok', 'a $10 segment is never implied by a $50 one');
assert.equal(await write(mintA, 10, 0, 999), 'ok');
const segments = await read(mintA, 0, 999);
assert.deepEqual(segments.map((segment: { minUsd: number; from: number; to: number }) => [segment.minUsd, segment.from, segment.to]), [[10, 0, 999]],
  'superseded segments (narrower, equal or higher threshold) are removed');
assert.equal(segments[0].payload.r.length, 10);
assert.deepEqual(await read(mintA, 1000, 2000), []);
await sql(`update public.swap_cache_segments set expires_at = now() - interval '1 second'`);
assert.deepEqual(await read(mintA, 0, 999), [], 'expired segments are never served');
assert.equal(await write(mintB, 10, 0, 9), 'ok');
assert.equal(await sql('select count(*) from public.swap_cache_segments'), '1', 'expired segments are deleted on the next write');

// Strict byte ceilings: per mint first, then in total; the oldest segments are evicted.
await sql('delete from public.swap_cache_segments; update public.swap_cache_settings set max_bytes = 600000, max_mint_bytes = 250000');
const size = Number(await sql(`select pg_column_size($j$${payload(1000)}$j$::jsonb)`));
for (let index = 0; index < 6; index++) assert.equal(await write(mintA, 10, index * 1000, index * 1000 + 999, 1000), 'ok');
const usage = async () => JSON.parse(await service('select public.t46_swap_usage()'));
assert((await usage()).bytes <= 250000);
assert.equal((await usage()).segments, Math.floor(250000 / size));
assert.equal(await sql(`select min(from_ts) from public.swap_cache_segments where mint = '${mintA}'`), String((6 - Math.floor(250000 / size)) * 1000),
  'the oldest segments go first');
await sql('update public.swap_cache_settings set max_mint_bytes = 1000000');
await Promise.all(Array.from({ length: 12 }, (_, index) => write(index % 2 ? mintB : mintA, 10, 10_000 + index * 1000, 10_000 + index * 1000 + 999, 1000)));
const total = await usage();
assert(total.bytes <= 600000, 'concurrent writers never leave the cache above its ceiling: ' + total.bytes);
assert(total.segments >= 1);
assert.equal(await write(mintA, 10, 0, 1, 1), 'ok');
await sql('update public.swap_cache_settings set max_mint_bytes = 100');
assert.equal(await write(mintA, 10, 50_000, 50_001, 10), 'too_large');
assert(await fails('update public.swap_cache_settings set max_bytes = 200000000'), 'the ceiling cannot exceed 128 MiB');
assert(await fails(`insert into public.swap_cache_segments (mint, min_usd, from_ts, to_ts, row_count, bytes, payload, provenance, expires_at)
  values ('${mintA}', 10, 5, 4, 0, 0, '{}', '{}', now())`), 'bounds must be ordered');
await sql('update public.swap_cache_settings set max_bytes = 67108864, max_mint_bytes = 16777216');
console.log(JSON.stringify({ task046: 'ok', segmentBytes1000Rows: size, concurrentTotal: total }));
