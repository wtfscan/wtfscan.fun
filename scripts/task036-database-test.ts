import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const url = process.env.WTFSCAN_LOCAL_DB_URL;
assert(url && ['127.0.0.1', 'localhost'].includes(new URL(url).hostname), 'Use a disposable local database');
const exec = promisify(execFile);
const sql = async (statement: string) =>
  (await exec('psql', ['-XqAt', '-v', 'ON_ERROR_STOP=1', url, '-c', statement])).stdout.trim();
const asService = (statement: string) => sql('set role service_role; ' + statement);
const today = "(clock_timestamp() at time zone 'UTC')::date";
const counter = async (bucket: string) => Number(await sql(
  `select coalesce((select amount from public.api_budget_counters where bucket = '${bucket}:' || ${today}), 0)`));
const set = (bucket: string, amount: number) => sql(`insert into public.api_budget_counters values
  ('${bucket}:' || ${today}, ${amount}, now() + interval '1 day') on conflict (bucket) do update set amount = ${amount}`);
const clearMinute = () => sql("delete from public.api_budget_counters where bucket like 'coingecko-rpm:%'");

// Scanner ceiling is 300 and is enforced in the database, whatever the caller requests.
assert.equal(await asService(`select public.m3_budget('scanner', 3000)`), 'budget_unavailable');
await set('coingecko-scanner', 2366);
await set('coingecko', 2900);
assert.equal(await asService(`select public.m3_budget('scanner', 300)`), 'daily_budget_exhausted');
assert.equal(await counter('coingecko-scanner'), 2366); // Existing ledgers are never rewritten.
assert.equal(await counter('coingecko'), 2900);
await set('coingecko-scanner', 299);
assert.equal(await asService(`select public.m3_budget('scanner', 300)`), 'ok');
assert.equal(await asService(`select public.m3_budget('scanner', 300)`), 'daily_budget_exhausted');
assert.equal(await counter('coingecko'), 2901);

// Public on-demand accepts the 6,000 ceiling. The shared global 10,000 ceiling is unchanged.
assert.equal(await asService(`select public.m3_budget('on-demand', 6001)`), 'budget_unavailable');
await set('coingecko', 10000);
assert.equal(await asService(`select public.m3_budget('on-demand', 6000)`), 'global_budget_exhausted');
await set('coingecko', 0);
await set('coingecko-on-demand', 0);
await clearMinute();

// Concurrent reservations are atomic and the project-wide rolling minute stops at 300.
const burst = await Promise.all(Array.from({ length: 12 }, () => asService(
  `select count(*) filter (where r = 'ok') || ',' || count(*) filter (where r = 'rate_limited')
   from (select public.m3_budget('on-demand', 6000) r from generate_series(1, 30)) x`)));
const totals = burst.map((row) => row.split(',').map(Number)).reduce((a, b) => [a[0] + b[0], a[1] + b[1]]);
assert.deepEqual(totals, [300, 60]);
assert.equal(await counter('coingecko-on-demand'), 300);
assert.equal(await counter('coingecko'), 300);
assert.equal(await asService(`select public.m3_budget('operational', 1000)`), 'rate_limited');
assert.equal(await counter('coingecko-operational'), 0); // A rate-limited reservation spends nothing.
await clearMinute();
assert.equal(await asService(`select public.m3_budget('operational', 1000)`), 'ok');

// Rolling-minute boundary proofs. A grant at time t counts slots floor(t/10)-6 .. floor(t/10),
// which always cover [t - 60 s, t]. Model check against the explicit boundary attack and 5,000
// seeded random burst schedules: the worst 60-second interval with seven slots never exceeds 300.
const simulate = (slots: number, bursts: [number, number][]) => {
  const grants: number[] = [];
  const used = new Map<number, number>();
  for (const [ms, size] of [...bursts].sort((a, b) => a[0] - b[0])) {
    const slot = Math.floor(ms / 10_000);
    for (let n = 0; n < size; n++) {
      let sum = 0;
      for (let k = slot - slots + 1; k <= slot; k++) sum += used.get(k) ?? 0;
      if (sum >= 300) break;
      grants.push(ms);
      used.set(slot, (used.get(slot) ?? 0) + 1);
    }
  }
  let worst = 0;
  for (let i = 0, j = 0; i < grants.length; i++) {
    while (grants[i] - grants[j] >= 60_000) j++;
    worst = Math.max(worst, i - j + 1);
  }
  return worst;
};
const attack: [number, number][] = [[9_990, 300], [60_000, 300]];
assert.equal(simulate(6, attack), 600); // The deployed six-slot window admits 600 within 50.01 s.
assert.equal(simulate(7, attack), 300);
let seed = 36;
const random = () => (seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648;
let worstSix = 0;
for (let trial = 0; trial < 5_000; trial++) {
  const bursts = Array.from({ length: 12 }, () => [Math.floor(random() * 180_000),
    1 + Math.floor(random() * 300)] as [number, number]);
  worstSix = Math.max(worstSix, simulate(6, bursts));
  assert.ok(simulate(7, bursts) <= 300, 'seven-slot window exceeded 300 in a 60-second interval');
}
assert.ok(worstSix > 300);

const waitUntilPhase = async (from: number, to: number) => {
  while (true) {
    const phase = (Date.now() / 1000) % 10;
    if (phase >= from && phase < to) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};
const slotNow = async () => Number(await sql('select floor(extract(epoch from clock_timestamp()) / 10)::bigint'));
const putSlot = (slot: number, amount: number) => sql(`insert into public.api_budget_counters values
  ('coingecko-rpm:${slot}', ${amount}, now() + interval '2 minutes')
  on conflict (bucket) do update set amount = ${amount}`);
const operational = () => asService(`select public.m3_budget('operational', 1000)`);
// Synthetic adversary: 300 grants in the slot that ended up to 60 s ago must still block; the slot
// before that is at least 60 s old and must not.
await clearMinute();
await waitUntilPhase(1, 7);
let slot = await slotNow();
await putSlot(slot - 6, 300);
assert.equal(await operational(), 'rate_limited');
await clearMinute();
await waitUntilPhase(1, 7);
slot = await slotNow();
await putSlot(slot - 7, 300);
await putSlot(slot - 6, 299);
assert.equal(await operational(), 'ok');
assert.equal(await operational(), 'rate_limited');

// Real-time adversary: a concurrent burst of 300 just before a slot boundary, then a retry
// 50.5 s later (when the old six-slot window had already forgotten the burst) is refused.
// After the burst's slot is more than six slots old, reservations resume.
await clearMinute();
await set('coingecko-on-demand', 0);
await waitUntilPhase(9.3, 9.6);
const burstStart = Date.now();
const live = await Promise.all(Array.from({ length: 10 }, () => asService(
  `select count(*) filter (where r = 'ok') from (select public.m3_budget('on-demand', 6000) r from generate_series(1, 31)) x`)));
assert.equal(live.reduce((sum, value) => sum + Number(value), 0), 300);
await new Promise((resolve) => setTimeout(resolve, burstStart + 50_500 - Date.now()));
assert.equal(await asService(`select public.m3_budget('on-demand', 6000)`), 'rate_limited');
await new Promise((resolve) => setTimeout(resolve, burstStart + 72_000 - Date.now()));
assert.equal(await asService(`select public.m3_budget('on-demand', 6000)`), 'ok');
assert.equal(await counter('coingecko-on-demand'), 301);
await clearMinute();

// Provider 429 observations are counted per source and overall.
assert.equal(await asService(`select public.m6_note_rate_limit('analysis')`), 't');
assert.equal(await asService(`select public.m6_note_rate_limit('scanner')`), 't');
assert.equal(await asService(`select public.m6_note_rate_limit('other')`), 'f');
assert.equal(await counter('coingecko-429'), 2);
assert.equal(await counter('coingecko-429-analysis'), 1);

// One scanner claim per UTC hour, with at most six market and six evidence attempts.
await sql("update public.scanner_state set enabled = true, last_tick = null, lease_until = '-infinity'");
const claim = async () => JSON.parse(await asService('select public.m3_claim(false)'));
const first = await claim();
assert.equal(first.status, 'claimed');
await sql("update public.scanner_state set lease_until = now() - interval '1 second'");
assert.equal((await claim()).status, 'cadence');
await sql("update public.scanner_state set last_tick = floor(extract(epoch from now()) / 3600) - 1");
const second = await claim();
assert.equal(second.status, 'claimed');
await set('coingecko-scanner', 0);
await clearMinute();
const kinds = await Promise.all(['market', 'confirmation'].map((kind) => asService(
  `select string_agg(public.m3_reserve('${second.lease}', '${kind}'), ',') from generate_series(1, 8)`)));
for (const row of kinds) {
  assert.equal(row.split(',').filter((value) => value === 'ok').length, 6);
  assert.equal(row.split(',').filter((value) => value === 'tick_budget_exhausted').length, 2);
}
assert.equal(await counter('coingecko-scanner'), 12);

// Verification capacity: 100/500/500/5,000 for automatic verification. Public demand is metered without a daily cap.
assert.equal(await sql('select daily_starts || \'/\' || daily_coin || \'/\' || daily_rpc || \'/\' || daily_credits from public.early_buyers_worker_state'), '100/500/500/5000');
await assert.rejects(sql('update public.early_buyers_worker_state set daily_coin = 501'), /check constraint/);
const room = (kind: string, limit: number, cost: number, demand: boolean) => asService(
  `select public.m5d1b_room('${kind}', ${today}, ${limit}, ${cost}, ${demand})`);
await set('early-buyers-coin', 50);
await set('early-buyers-coin-auto', 50);
assert.equal(await room('coin', 500, 1, false), 'f'); // Scanner-only work stops at 10%.
assert.equal(await room('coin', 500, 1, true), 't'); // The automatic lane is independent of user searches.
await set('early-buyers-credits', 4990);
assert.equal(await room('credits', 5000, 10, true), 't');
await set('early-buyers-credits', 5000);
await set('early-buyers-credits-auto', 500);
assert.equal(await room('credits', 5000, 10, true), 't');
assert.equal(await room('credits', 5000, 10, false), 'f');

for (const role of ['anon', 'authenticated']) {
  for (const query of ["select public.m6_note_rate_limit('analysis')", "select public.m3_budget('on-demand', 1)",
    'select public.m3_claim(false)']) {
    await assert.rejects(sql(`set role ${role}; ${query}`), /permission denied/);
  }
}
console.log('TASK-036 scanner ceiling, hourly claim, atomic seven-slot minute limiter with boundary proofs, 429 ledger and automatic Early Buyers allowance passed.');
