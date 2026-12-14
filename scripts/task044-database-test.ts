// TASK-044: search-first mint-only Early Buyers discovery against a disposable PostgreSQL with every migration applied.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const url = process.env.WTFSCAN_LOCAL_DB_URL;
assert(url && ['127.0.0.1', 'localhost'].includes(new URL(url).hostname), 'Use a disposable local database');
const exec = promisify(execFile);
const sql = async (statement: string) =>
  (await exec('psql', ['-XqAt', '-v', 'ON_ERROR_STOP=1', url, '-c', statement])).stdout.trim();
const asService = (statement: string) => sql('set role service_role; ' + statement);
const fails = (statement: string) => sql(statement).then(() => false, () => true);
const mint = (n: number) => String.fromCharCode(65 + n).repeat(32);
const curve = 'C'.repeat(43);
const now = Math.floor(Date.now() / 1000);
const day = 86_400;
const enqueue = (method: number, demand: boolean, items: object[]) =>
  asService(`select public.m5d1b_enqueue(${method}, ${demand}, '${JSON.stringify(items)}'::jsonb)`).then(Number);
const claim = async () => JSON.parse(await asService('select public.m5d1b_claim(2)') || 'null');
const state = async (n: number) => JSON.parse(await asService(`select public.m7_early_state('${mint(n)}', 2)`) || 'null');
const row = async (n: number) => JSON.parse(await sql(`select to_jsonb(q) from public.early_buyers_queue q where mint = '${mint(n)}'`) || 'null');
const lease = (job: { mint: string; lease: string }) => `'${job.mint}', 2, '${job.lease}'`;
const finish = (job: { mint: string; lease: string }, status: string, reason: string, retry = false) =>
  asService(`select public.m5d1b_finish(${lease(job)}, '${status}', '${reason}', ${retry}, null, '{}', null, null, null)`);
const proof = (start: number) => JSON.stringify({ curve, trading_start: start, launch_slot: 5, launch_signature: 'S'.repeat(87),
  launch_wallet: 'W'.repeat(43), provenance: { provider: 'helius', commitment: 'finalized', discovery: 'oldest_curve_history' } });
const release = () => sql('update public.early_buyers_queue set lease = null, lease_until = null');

await sql('update public.early_buyers_worker_state set enabled = true');

// The original defect: a searched mint without launchpad metadata or a hint is accepted under V2 on demand.
assert.equal(await enqueue(2, true, [{ mint: mint(1) }]), 1);
assert.deepEqual(await state(1), { status: 'pending', reason: 'discovery_pending' });
const queued = await row(1);
assert.equal(queued.hint, null);
assert.equal(queued.curve_hint, null);
assert.equal(queued.on_demand, true);
assert(Date.parse(queued.next_at) <= Date.now() + 1000);
// Scanner (automatic) and V1 work still require a launch hint; malformed or half hints are rejected.
assert.equal(await enqueue(2, false, [{ mint: mint(2) }]), 0);
assert.equal(await enqueue(1, true, [{ mint: mint(2) }]), 0);
assert.equal(await enqueue(2, true, [{ mint: 'not-a-mint' }]), 0);
assert.equal(await enqueue(2, true, [{ mint: mint(2), curve_hint: curve }]), 0);
assert.equal(await enqueue(2, true, [{ mint: mint(2), hint: now - 61 * day, curve_hint: curve }]), 0);
// Schema: a hintless row is only an on-demand V2 row, and a half hint never exists.
assert(await fails(`insert into public.early_buyers_queue (mint, methodology, on_demand) values ('${mint(3)}', 2, false)`));
assert(await fails(`insert into public.early_buyers_queue (mint, methodology, hint, on_demand) values ('${mint(3)}', 2, ${now}, true)`));
// Duplicate searches keep one row and change nothing.
assert.equal(await enqueue(2, true, [{ mint: mint(1) }]), 0);
assert.equal(await sql(`select count(*) from public.early_buyers_queue where mint = '${mint(1)}'`), '1');
// A searched mint-only candidate outranks a Scanner candidate queued earlier with a higher score.
assert.equal(await enqueue(2, false, [{ mint: mint(4), hint: now - 900, curve_hint: curve, priority: 1000 }]), 1);
await sql(`update public.early_buyers_queue set next_at = clock_timestamp() - interval '1 minute' where mint = '${mint(4)}'`);

// Claim: the mint-only row first, fenced by one lease.
const first = await claim();
assert.equal(first.mint, mint(1));
assert.equal(first.hint, null);
assert.equal(await claim(), null);
// Discovery fills the missing hint and curve hint; verified-looking proofs outside the horizon are refused.
assert.equal(await asService(`select public.m5d1b_save_proof(${lease(first)}, '${proof(now - 61 * day)}')`), 'f');
assert.equal(await asService(`select public.m5d1b_save_proof(${lease(first)}, '${proof(now - 5 * day)}')`), 't');
assert.equal((await row(1)).hint, now - 5 * day);
assert.equal((await row(1)).curve_hint, curve);
assert.deepEqual(await state(1), { status: 'pending', reason: 'launch_identified' });
// A terminal discovery reason cannot replace an identified launch.
assert.equal(await finish(first, 'unsupported_launch', 'unsupported_launch'), 'f');

// Expired lease: the old lease is fenced out and the row can be reclaimed.
await sql(`update public.early_buyers_queue set lease_until = clock_timestamp() - interval '1 second' where mint = '${mint(1)}'`);
assert.equal(await finish(first, 'incomplete', 'stale'), 'f');
const again = await claim();
assert.equal(again.mint, mint(1));
assert.notEqual(again.lease, first.lease);
// Provider failure retries with a bounded delay, then a duplicate search during the retry stays a no-op.
assert.equal(await finish(again, 'provider_failure', 'request_failed', true), 't');
assert.deepEqual(await state(1), { status: 'provider_failure', reason: 'provider_failure' });
assert(Date.parse((await row(1)).next_at) > Date.now() + 4 * 60_000);
assert.equal(await enqueue(2, true, [{ mint: mint(1) }]), 0);
await sql(`delete from public.early_buyers_queue where mint = '${mint(4)}'`);

// Unsupported venue: terminal, no retry, and a negative cache for later searches.
assert.equal(await enqueue(2, true, [{ mint: mint(5) }]), 1);
const unsupported = await claim();
assert.equal(unsupported.mint, mint(5));
assert.equal(await finish(unsupported, 'unsupported_launch', 'unsupported_launch:raydium-clmm:1700000000', true), 't');
assert.equal((await row(5)).next_at, null);
assert.equal((await row(5)).reason, 'unsupported_launch:raydium-clmm:1700000000');
assert.deepEqual(await state(5), { status: 'unverified_launch', reason: 'unsupported_launch' });
assert.equal(await enqueue(2, true, [{ mint: mint(5) }]), 0);
assert.equal(await claim(), null);

// Old token: terminal outside the supported horizon.
assert.equal(await enqueue(2, true, [{ mint: mint(6) }]), 1);
const old = await claim();
assert.equal(await finish(old, 'outside_horizon', `launch_outside_horizon:${now - 90 * day}`, true), 't');
assert.deepEqual(await state(6), { status: 'unverified_launch', reason: 'outside_horizon' });
assert.equal(await enqueue(2, true, [{ mint: mint(6) }]), 0);

// Exhausted legacy counters remain visible while on-demand work is eligible.
assert.equal(await enqueue(2, true, [{ mint: mint(7) }]), 1);
await sql(`update public.early_buyers_queue set rpc_attempts = 8 where mint = '${mint(7)}'`);
const today = "(clock_timestamp() at time zone 'UTC')::date";
await sql(`insert into public.api_budget_counters values ('coingecko-operational:' || ${today}, 1000, now() + interval '1 day')
  on conflict (bucket) do update set amount = 1000`);
assert.equal(await asService('select public.m5d1b_ready()'), 't');
assert.deepEqual(await state(7), { status: 'pending', reason: 'discovery_pending' });
const aboveLegacyAllowance = await claim();
assert.equal(aboveLegacyAllowance.mint, mint(7));
assert.equal(aboveLegacyAllowance.rpc_attempts, 8);
assert.equal(aboveLegacyAllowance.usage_only, true);
await sql(`delete from public.api_budget_counters where bucket like 'coingecko-operational:%'`);
await release();

// Verified evidence is never re-queued or overwritten by a weaker candidate.
await sql(`insert into public.early_buyers_evidence (mint, methodology, curve, trading_start, launch_slot, launch_signature,
  launch_wallet, start_verified_at, status, wallets, checked_at, coverage) values ('${mint(10)}', 2, '${curve}', ${now - day}, 5,
  '${'A'.repeat(87)}', '${'W'.repeat(43)}', now(), 'verified', array['${'W'.repeat(43)}'], now(), 'complete_indexed')`);
assert.equal(await enqueue(2, true, [{ mint: mint(10) }]), 0);

// A mint-only row that never starts leaves the queue after a day.
await sql(`update public.early_buyers_queue set started_at = null, queued_at = clock_timestamp() - interval '2 days' where mint = '${mint(7)}'`);
await enqueue(2, true, [{ mint: mint(9) }]);
assert.equal(await row(7), null);

// Grants: only the service role reads discovery state.
assert(await fails(`set role anon; select public.m7_early_state('${mint(1)}', 2)`));
assert(await fails(`set role authenticated; select public.m7_eligible(null, 2, true, now())`));
console.log('TASK-044 database test passed');
