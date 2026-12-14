import { mkdir, open, rm } from 'node:fs/promises';
import { client } from '../supabase/functions/_shared/coingecko.ts';
import { discover } from '../supabase/functions/_shared/discovery.ts';
import { address, iso, windows } from '../supabase/functions/_shared/trades.ts';
import { createFlowEngine, type AnalysisWindow } from '../supabase/functions/_shared/capital-flow.ts';

async function main() {
  const [target, ...requestedWindows] = process.argv.slice(2);
  const recovery = target === '--discover-recovery';
  const discovering = recovery || target === '--discover';
  const ledgerName = recovery ? 'm1.1' : 'm1';
  const selected = requestedWindows.length ? requestedWindows : ['15M'];
  if (!(discovering || address(target)) || selected.some((window) => !Object.hasOwn(windows, window))) {
    throw new Error('Usage: npm run analyze -- <mint|--discover|--discover-recovery> [5M|15M|1H|4H|6H|24H ...]');
  }
  const key = process.env.COINGECKO_API_KEY?.trim();
  if (!key) throw new Error('COINGECKO_API_KEY is missing');
  const runLimit = Number(process.env.WTFSCAN_M1_REQUEST_LIMIT ?? 300);
  if (!Number.isSafeInteger(runLimit) || runLimit < 1 || runLimit > 300) throw new Error('WTFSCAN_M1_REQUEST_LIMIT must be 1–300');

  await mkdir('.wtfscan', { recursive: true, mode: 0o700 });
  const lockPath = '.wtfscan/' + ledgerName + '.lock';
  const lock = await open(lockPath, 'wx', 0o600);
  try {
    const ledger = await open('.wtfscan/' + ledgerName + '-attempts.log', 'a+', 0o600);
    try {
      let spent = (await ledger.stat()).size;
      const initial = spent;
      const recordAttempt = async () => {
        if (spent >= runLimit) return false;
        await ledger.write('1');
        spent++;
        await ledger.sync();
        return true;
      };
      const walletLimit = Number(process.env.WTFSCAN_M1_WALLET_LIMIT ?? (recovery ? 6 : 30));
      const engine = createFlowEngine({ apiKey: key, recordAttempt, limits: { walletLimit } });
      const discoveryApi = client(key, 0, recordAttempt, fetch, { maxAttempts: 25, spacingMs: 150 });
      const discovery = discovering ? await discover(discoveryApi.get, Math.floor(Date.now() / 1_000), recovery ? 2 : 1) : undefined;
      const asOf = Math.floor(Date.now() / 1_000);
      const tokens = discovery ? discovery.candidates : [{ mint: target, stage: 'requested', pool: null, launch: null }];
      const analyses = [];
      for (const window of selected as AnalysisWindow[]) {
        for (const { mint, stage, pool, launch } of tokens) {
          const run = await engine.begin({ mint, window, asOf,
            evidence: { poolOrProgramAccounts: new Set([pool?.address, launch?.destination].filter((id): id is string => !!id)) } });
          const result = await run.enrich();
          const { wallets, topWallets, activity, ...compact } = result;
          analyses.push({ stage, pool: pool?.address ?? null, poolCreatedAt: iso(pool?.createdAt ?? null),
            graduatedAt: iso(launch?.completedAt ?? null), priceChange15m: pool?.windows.m15.change ?? null,
            initialRequests: run.initial.requestCount, ...compact,
            ...(discovery ? {} : { wallets, topWallets, activity }) });
        }
      }
      const report = { asOf: iso(asOf), discovery: discovery?.summary, discoveryRequests: discoveryApi.report().attempted,
        runAttempts: spent - initial, cumulativeAttempts: spent, runLimit, analyses };
      console.log(JSON.stringify(report, (_name, value: unknown) => typeof value === 'string' ? value.replaceAll(key, '[redacted]') : value, 2));
      if (tokens.length < (recovery ? 6 : discovery ? 3 : 1) || analyses.some(({ coverage }) => coverage.trades === 'unavailable')) process.exitCode = 2;
    } finally {
      await ledger.close();
    }
  } finally {
    await lock.close();
    await rm(lockPath);
  }
}

try {
  await main();
} catch {
  console.error('Analysis failed. Check the mint/window, local key, M1 request limit, and whether another analysis holds the milestone lock.');
  process.exitCode = 1;
}
