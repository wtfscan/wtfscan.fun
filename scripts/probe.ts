import { mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { client, number, text } from '../supabase/functions/_shared/coingecko.ts';
import { discover } from '../supabase/functions/_shared/discovery.ts';
import { inspectToken } from '../supabase/functions/_shared/inspect.ts';

const directory = '.wtfscan';
const evidencePath = directory + '/probe.json';
const ledgerPath = directory + '/attempts.log';
const lockPath = directory + '/probe.lock';

async function saveReport(path: string, report: unknown, key?: string) {
  // Retain curated fields only. Provider bodies, cursors, URLs and headers stay out of the report.
  const evidence = JSON.stringify(report, (_name, value: unknown) =>
    key && typeof value === 'string' ? value.replaceAll(key, '[redacted]') : value, 2);
  const temporary = path + '.' + process.pid + '.tmp';
  await writeFile(temporary, evidence + '\n', { mode: 0o600 });
  await rename(temporary, path);
}

async function run(key: string) {
  const lock = await open(lockPath, 'wx', 0o600);
  try {
    const ledger = await open(ledgerPath, 'a+', 0o600);
    try {
      const spent = (await readFile(ledgerPath)).byteLength;
      const api = client(key, spent, async () => {
        await ledger.write('1');
        await ledger.sync();
      });
      const usage = async (label: string) => {
        const data = await api.get(label, '/key');
        return data ? {
          plan: text(data.plan),
          remaining: number(data.current_remaining_monthly_calls),
          perMinute: number(data.rate_limit_request_per_minute),
          perKeyMinute: number(data.api_key_rate_limit_request_per_minute),
          monthlyCredits: number(data.monthly_call_credit),
        } : null;
      };
      const startedAt = new Date();
      const before = await usage('usage_before');
      const limits = [before?.perMinute, before?.perKeyMinute].filter((limit): limit is number => typeof limit === 'number' && limit > 0);
      if (limits.length) api.setRateLimit(Math.min(...limits));
      if (before?.remaining !== null && before?.remaining !== undefined) api.setRemainingCredits(before.remaining);
      const now = Math.floor(Date.now() / 1_000);
      const discovery = await discover(api.get, now);
      const tokens = [];
      for (const candidate of discovery.candidates) tokens.push(await inspectToken(api.get, candidate, now));
      const after = await usage('usage_after');
      const requests = api.report();
      const issues: string[] = [];
      for (const stage of ['pre_graduation', 'recent_graduation', 'established_memecoin']) {
        if (!tokens.some((token) => token.stage === stage)) issues.push('missing_discovery:' + stage);
      }
      for (const token of tokens) {
        const checks = {
          identity: token.identity.marketMint === token.mint && token.identity.metadataMint === token.mint,
          pool: !!token.market.primaryPool && token.reportedPools.some((pool) =>
            pool.address === token.market.primaryPool && (pool.base === token.mint || pool.quote === token.mint)),
          fiveMinuteTrades: (token.recentWindows.find((window) => window.window === '5M')?.tradeCount ?? 0) > 0,
          usableTradeFields: token.recentWindows.some((window) => window.samples.some((trade) =>
            trade.wallet && trade.signature && trade.direction && trade.usd !== null)),
          history: token.recentWindows.every((window) => window.termination === 'last_page'),
          charts: token.tokenChart.count > 0 && (token.poolChart?.count ?? 0) > 0,
          holders: token.holders.rows.some((holder) => holder.address && holder.percentage !== null),
          market: token.market.poolWindowMetrics?.m5.change != null && token.market.poolWindowMetrics?.m15.volumeUsd != null,
          wallets: token.wallets.length > 0 && token.wallets.every((wallet) => wallet.histories.every((history) => history.pages > 0)),
          launchSample: (token.initialTrades?.tradeCount ?? 0) > 0 || (token.initialTrades?.poolFallback?.tradeCount ?? 0) > 0,
          pumpStage: token.stage === 'established_memecoin' || token.launchpad.completed === (token.stage === 'recent_graduation'),
          migration: token.stage !== 'recent_graduation' || (token.migration?.lastCurve != null && token.migration.firstDestination != null
            && [token.migration.tokenRange, token.migration.curveRange, token.migration.destinationRange]
              .every((range) => range?.termination === 'last_page')),
        };
        for (const [check, passed] of Object.entries(checks)) if (!passed) issues.push(token.stage + ':' + check);
      }
      if (requests.stop) issues.push(requests.stop);
      if (!before || !after) issues.push('usage_endpoint_unavailable');
      const recovered = new Set(requests.attempts.filter((attempt) => !attempt.error).map((attempt) => attempt.endpoint));
      for (const endpoint of new Set(requests.attempts.flatMap((attempt) => attempt.error ? [attempt.endpoint] : []))) {
        if (!recovered.has(endpoint)) issues.push('endpoint_failed:' + endpoint);
      }
      const report = {
        status: issues.length ? 'PARTIAL_LIVE' : 'LIVE_PROBED',
        startedAt: startedAt.toISOString(),
        finishedAt: new Date().toISOString(),
        requests,
        usage: { before, after },
        discovery: discovery.summary,
        issues,
        tokens,
      };
      await saveReport(evidencePath, report, key);
      return report;
    } finally {
      await ledger.close();
    }
  } finally {
    await lock.close();
    await rm(lockPath);
  }
}

try {
  const key = process.env.COINGECKO_API_KEY?.trim();
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const report = key ? await run(key) : {
    status: 'BLOCKED_LIVE',
    recordedAt: new Date().toISOString(),
    reason: 'COINGECKO_API_KEY is unavailable',
    requests: { attempted: 0, estimatedCredits: 0 },
    tokens: [],
  };
  const target = key ? evidencePath : directory + '/blocked.json';
  if (!key) await saveReport(target, report);
  console.log(report.status + ' · ' + report.requests.attempted + ' attempted requests · ' + target);
  process.exitCode = report.status === 'BLOCKED_LIVE' ? 2 : report.status === 'PARTIAL_LIVE' ? 3 : 0;
} catch {
  console.error('Probe failed locally. Check workspace permissions and whether another probe holds .wtfscan/probe.lock.');
  process.exitCode = 1;
}
