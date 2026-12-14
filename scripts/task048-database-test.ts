import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const url = process.env.WTFSCAN_LOCAL_DB_URL;
assert(url && ['127.0.0.1', 'localhost'].includes(new URL(url).hostname), 'Use a disposable local database');
const exec = promisify(execFile);
const sql = async (statement: string) =>
  (await exec('psql', ['-XqAt', '-v', 'ON_ERROR_STOP=1', url, '-c', statement])).stdout.trim();
const mint = 'NV2RYH954cTJ3ckFUpvfqaQXU4ARqqDH3562nFSpump';

const claims = await Promise.all(Array.from({ length: 5 }, () =>
  sql(`set role service_role; select public.t48_claim('${mint}',true)`).then((row) => JSON.parse(row) as { lease?: string; status?: string })));
const lease = claims.find((row) => row.lease)?.lease;
assert(lease);
assert.equal(claims.filter((row) => row.status === 'loading').length, 4);
const reserve = (provider: string) => `public.t48_reserve('${mint}','${lease}','${provider}',6000)`;
assert.equal(await sql(`set role service_role; select count(*) from generate_series(1,101) where ${reserve('coin')}`), '100');
assert.equal(await sql(`set role service_role; select count(*) from generate_series(1,3) where ${reserve('helius')}`), '2');
assert.equal(await sql(`select string_agg(amount::text, ',' order by bucket) from public.api_budget_counters
  where bucket in ('coingecko:' || current_date, 'coingecko-on-demand:' || current_date, 'coingecko-holders:' || current_date)`),
'100,100,100');
await sql(`set role service_role; select public.t48_finish('${mint}','${lease}','{"status":"ready","count":30}',null,false)`);
assert.equal(JSON.parse(await sql(`set role service_role; select public.t48_read('${mint}')`)).working, true);
await sql(`set role service_role; select public.t48_finish('${mint}','${lease}','{"status":"ready","count":30}',null,true)`);
assert.deepEqual(JSON.parse(await sql(`set role service_role; select public.t48_claim('${mint}',true)`)), { status: 'ready', count: 30 });
assert.equal(await sql(`select expires_at > clock_timestamp() + interval '29 minutes' from public.holder_intelligence where mint = '${mint}'`), 't');
await assert.rejects(sql(`set role anon; select public.t48_read('${mint}')`), /permission denied/);
await assert.rejects(sql('set role anon; select * from public.holder_portfolios'), /permission denied/);

const more = 'HHUW3cWCeKFRZu754hpiL5K954pFLp3HXrmqhrypiTEB';
const { lease: second } = JSON.parse(await sql(`set role service_role; select public.t48_claim('${more}',true)`));
await sql(`insert into public.api_budget_counters values ('coingecko-holders:' || current_date, 1500, current_date + 7)
  on conflict (bucket) do update set amount = excluded.amount`);
assert.equal(await sql(`set role service_role; select public.t48_reserve('${more}','${second}','coin',6000)`), 'f');
assert.equal(await sql(`select amount from public.api_budget_counters where bucket = 'coingecko-on-demand:' || current_date`), '100');
await sql(`set role service_role; select public.t48_portfolio_write(jsonb_build_array(
  jsonb_build_object('wallet','${mint}','expires_at',clock_timestamp() + interval '59 minutes',
    'portfolio','{"complete":true,"positions":[]}'::jsonb)))`);
await sql(`set role service_role; select public.t48_portfolio_write(jsonb_build_array(
  jsonb_build_object('wallet','${mint}','expires_at',clock_timestamp() + interval '58 minutes',
    'portfolio','{"complete":true,"positions":[{}]}'::jsonb)))`);
assert.deepEqual(JSON.parse(await sql(`select portfolio from public.holder_portfolios where wallet = '${mint}'`)).positions, []);
console.log('TASK-048 PostgreSQL passed: concurrent claim, checkpoint, cache TTL, budget accounting, RLS and portfolio write ordering');

const claimV2 = (token: string) => `public.t48a_claim('${token}',false,2)`;
await assert.rejects(sql(`set role anon; select ${claimV2(mint)}`), /permission denied/);
assert.equal(JSON.parse(await sql(`set role service_role; select ${claimV2(more)}`)).status, 'loading');
const refreshed = await Promise.all(Array.from({ length: 4 }, () =>
  sql(`set role service_role; select ${claimV2(mint)}`).then((row) => JSON.parse(row) as { lease?: string; working?: boolean; stale?: boolean })));
const refreshedLease = refreshed.find((row) => row.lease)?.lease;
assert(refreshedLease);
assert.equal(refreshed.filter((row) => row.working && row.stale).length, 3);
assert.equal(await sql(`select lease = '${second}' from public.holder_intelligence where mint = '${more}'`), 't');
await sql(`set role service_role; select public.t48_finish('${mint}','${refreshedLease}','{"status":"ready","methodology":2,"count":30}',null,true)`);
assert.deepEqual(JSON.parse(await sql(`set role service_role; select ${claimV2(mint)}`)), { status: 'ready', methodology: 2, count: 30 });
console.log('TASK-048A PostgreSQL passed: targeted refresh, lease coalescing, current-version cache and RLS');

await sql("delete from public.api_budget_counters where bucket like 'coingecko-%' or bucket like 'coingecko:%'");
const claimV3 = `public.t48a_claim('${mint}',false,3)`;
const { lease: extendedLease } = JSON.parse(await sql(`set role service_role; select ${claimV3}`));
assert(extendedLease);
const extended = (missing: boolean) => `public.t48b_reserve('${mint}','${extendedLease}','coin',6000,${missing})`;
await assert.rejects(sql(`set role anon; select ${extended(true)}`), /permission denied/);
assert.equal(await sql(`set role service_role; select count(*) from generate_series(1,101) where ${extended(false)}`), '100');
assert.equal(await sql(`set role service_role; select count(*) from generate_series(1,51) where ${extended(true)}`), '50');
assert.equal(await sql(`select coin_attempts from public.holder_intelligence where mint = '${mint}'`), '150');
assert.equal(await sql(`select string_agg(amount::text, ',' order by bucket) from public.api_budget_counters
  where bucket in ('coingecko:' || current_date, 'coingecko-on-demand:' || current_date, 'coingecko-holders:' || current_date)`),
'150,150,150');
await sql(`update public.api_budget_counters set amount = 1500 where bucket = 'coingecko-holders:' || current_date`);
assert.equal(await sql(`set role service_role; select public.t48b_reserve('${more}','${second}','coin',6000,true)`), 'f');
console.log('TASK-048B PostgreSQL passed: 100 base, 150 evidence-only, unchanged shared ledgers and RLS');

const holderRead = (token: string) => `select public.t48_read('${token}')`;
const finish = (token: string, lock: string, result: object, final = true) =>
  sql(`set role service_role; select public.t48_finish('${token}','${lock}','${JSON.stringify(result)}',null,${final})`);
const original = { status: 'ready', methodology: 3, count: 30 };
await finish(mint, extendedLease, original);
assert.equal(await sql(`select retained_until - expires_at = interval '167 hours 30 minutes' from public.holder_intelligence where mint='${mint}'`), 't');
await sql(`update public.holder_intelligence set expires_at = now() - interval '1 second' where mint='${mint}'`);
assert.deepEqual(JSON.parse(await sql(holderRead(mint))), { ...original, stale: true });
const nextMint = '7upa3ZgctPL7QNaXfaZ3F73JJjekbHQo9xnSarPopump';
await sql(`select public.t48a_claim('${nextMint}',false,3)`);
assert.deepEqual(JSON.parse(await sql(holderRead(mint))), { ...original, stale: true });
const { lease: refreshLease } = JSON.parse(await sql(`select ${claimV3}`));
assert(refreshLease);
assert.deepEqual(JSON.parse(await sql(`select ${claimV3}`)), { ...original, stale: true, working: true });
await finish(mint, refreshLease, { ...original, count: 29 }, false);
assert.deepEqual(JSON.parse(await sql(holderRead(mint))), { ...original, count: 29, working: true });
await finish(mint, refreshLease, { status: 'ready', count: 0 });
assert.deepEqual(JSON.parse(await sql(holderRead(mint))), { ...original, stale: true });
assert.deepEqual(JSON.parse(await sql(`select ${claimV3}`)), { ...original, stale: true });
await sql(`update public.holder_intelligence set retained_until=now()-interval '1 second', expires_at=now()-interval '1 second', retry_after=now()-interval '1 second' where mint='${mint}'`);
assert.deepEqual(JSON.parse(await sql(holderRead(mint))), { status: 'unavailable' });
await sql(`select public.t48a_claim('${nextMint}',false,3)`);
assert.equal(await sql(`select count(*) from public.holder_intelligence where mint='${mint}'`), '1');
const fourth = '32CdQdBUxbCsLy5AUHWmyidfwhgGUr9N573NBUrDpump';
await sql(`select public.t48a_claim('${fourth}',false,3)`);
assert.equal(await sql(`select count(*) from public.holder_intelligence where mint='${mint}'`), '0');
console.log('TASK-048C PostgreSQL passed: freshness, retention, lease checkpoint, refresh failure and cleanup');

await sql(`insert into public.holder_intelligence (mint, result, expires_at, retained_until)
 values ('${mint}','{"status":"ready","methodology":3,"count":0}',now()+interval '10 minutes',now()+interval '7 days')`);
assert.deepEqual(JSON.parse(await sql(holderRead(mint))), { status: 'unavailable' });
const reclaimed = await Promise.all([sql(`select ${claimV3}`), sql(`select ${claimV3}`)]);
const repaired = reclaimed.map((row) => JSON.parse(row));
const emptyLease = repaired.find((row) => row.lease)?.lease;
assert(emptyLease);
assert.equal(repaired.filter((row) => row.status === 'loading').length, 1);
await finish(mint, emptyLease, { status: 'ready', count: 0 }, false);
assert.deepEqual(JSON.parse(await sql(holderRead(mint))), { status: 'loading' });
await finish(mint, emptyLease, { status: 'ready', count: 0 });
const empty = JSON.parse(await sql(holderRead(mint)));
assert.equal(empty.reason, 'no_verified_eligible_holders');
assert.equal(empty.status, 'unavailable');
assert(Date.parse(empty.retryAfter) > Date.now());
assert.equal(await sql(`select retained_until = '-infinity'::timestamptz from public.holder_intelligence where mint='${mint}'`), 't');
assert.deepEqual(JSON.parse(await sql(`select ${claimV3}`)), empty);
await sql(`update public.holder_intelligence set retry_after=now()-interval '1 second' where mint='${mint}'`);
assert(JSON.parse(await sql(`select ${claimV3}`)).lease);
console.log('TASK-048E PostgreSQL passed: targeted Top 0 recovery, empty checkpoint rejection, cooldown and coalescing');
