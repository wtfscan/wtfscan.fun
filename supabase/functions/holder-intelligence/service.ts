import { walletHistory } from '../_shared/cohorts.ts';
import { attrs, client, fields, number, paginate, type Get, type PageResult, type Query } from '../_shared/coingecko.ts';
import { network } from '../_shared/discovery.ts';
import type { WalletProfile } from '../_shared/flow-cache.ts';
import { mintAddress } from '../_shared/mint.ts';
import { covering, decodeRows } from '../_shared/swap-cache.ts';
import { timestamp } from '../_shared/trades.ts';
import { tokenImageUrl } from '../_shared/token-image.ts';
import type { HolderDatabase } from './database.ts';
import { assessHolderTrades, circulatingSupply, currentHolding, estimatedPnl, holderDecision, holderMetrics,
  matchedPositionPurchase, minimumHolding, portfolioMetrics, purchasePrice, rankedPrice, verifiedCirculatingSupply, verifiedPositionPnl, type HolderResponse, type HolderUnavailableReason } from './metrics.ts';
import { portfolioMethodology, readPortfolio, unlistedMarket, wrappedSol, type Portfolio } from './portfolio.ts';
import { rankLimit, rankedPayload, readUniverse, rpcParams } from './universe.ts';

const validationMints = [
  'NV2RYH954cTJ3ckFUpvfqaQXU4ARqqDH3562nFSpump',
  '7upa3ZgctPL7QNaXfaZ3F73JJjekbHQo9xnSarPopump',
  '32CdQdBUxbCsLy5AUHWmyidfwhgGUr9N573NBUrDpump',
];
const day = 86_400;
const unavailable = { status: 'unavailable' } as const;
type Config = { key: string; helius: string; mode: 'public' | 'validation' | 'disabled' };
const walletPath = (wallet: string) => network + '/wallets/' + wallet;
const followUps = new Set(['recent_trades_followup', 'transfers_followup', 'position_history_followup', 'profile_followup']);
const assessmentEndpoints = new Set([...followUps, 'token_wallet_trades', 'position_transfers']);
type Assessment = { attempted: Set<string>; denied: string | null; cached: boolean; recent?: PageResult; transfers?: PageResult;
  history?: PageResult; holding?: ReturnType<typeof currentHolding>; minimum?: number | null };

async function continueEvidence(get: Get, label: string, path: string, query: Query, first: PageResult) {
  if (!first.nextCursor) return first;
  const next = await paginate(get, label, path, query, Infinity, { cursor: first.nextCursor });
  // Failed extensions do not invalidate already observed coverage.
  if (!next.pages) return first;
  return { ...next, rows: [...first.rows, ...next.rows], pages: first.pages + next.pages };
}

function publicResponse(result: HolderResponse) {
  if (result.status === 'ready' && (!Number.isInteger(result.count) || result.count <= 0)) return unavailable;
  // Validation captured an older valuation rule. Preserve its other metrics and omit those portfolios.
  return result.status === 'ready' && result.portfolioMethodology !== portfolioMethodology
    ? { ...result, ...portfolioMetrics(result.mint, new Map()) } : result;
}

export function handler(config: Config, db: HolderDatabase, background: (work: Promise<void>) => void, request = fetch) {
  return async (incoming: Request) => {
    const respond = (body: HolderResponse, status = 200) => Response.json(publicResponse(body), { status,
      headers: { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' } });
    if (!['GET', 'POST'].includes(incoming.method)) return respond(unavailable, 405);
    const mint = new URL(incoming.url).searchParams.get('mint');
    if (!mintAddress(mint)) return respond(unavailable, 400);
    if (config.mode === 'disabled' || !config.key || !config.helius) return respond(unavailable);
    if (config.mode === 'validation' && !validationMints.includes(mint)) return respond(unavailable);
    try {
      if (incoming.method === 'GET') return respond(await db.read(mint) ?? unavailable);
      const claim = await db.claim(mint, config.mode === 'validation');
      if (!claim || !('lease' in claim)) return respond(claim ?? unavailable);
      background(research(config, db, mint, claim.lease, request));
      return respond({ status: 'loading' }, 202);
    } catch {
      return respond(unavailable, 503);
    }
  };
}

async function research(config: Config, db: HolderDatabase, mint: string, lease: string, request: typeof fetch) {
  const started = Date.now();
  const deadline = started + 52_000;
  let heliusAttempts = 0;
  let evidenceRows = 0;
  let termination: string | null = null;
  // Bound rows processed during this invocation to protect Edge CPU and memory.
  const rowLimit = 21_000;
  const assessment = new Map<string, Assessment>();
  let coreMs: number | null = null;
  let response: HolderResponse = unavailable;
  const probes: Record<string, unknown> = {};
  const fail = (reason: HolderUnavailableReason) => {
    probes.failure = reason;
    response = { status: 'unavailable', reason };
  };
  let verificationFailure: HolderUnavailableReason | null = null;
  const diagnostics = () => {
    const { attempted, estimatedCredits, latencyMs, stop, attempts } = coin.report();
    const status: Record<string, number> = {};
    for (const attempt of attempts) {
      const key = attempt.endpoint + ':' + (attempt.status ?? 'network') + (attempt.error ? ':' + attempt.error : '');
      status[key] = (status[key] ?? 0) + 1;
    }
    return { policy: 'task050', elapsedMs: Date.now() - started, coreMs, heliusAttempts,
      estimatedHeliusCredits: heliusAttempts, termination: termination ?? stop, evidenceRows, probes,
      coin: { attempted, estimatedCredits, latencyMs, stop, status } };
  };
  const bounded: typeof fetch = (input, init) => request(input, { ...init, redirect: 'error',
    signal: AbortSignal.any([init?.signal ?? AbortSignal.timeout(4500),
      AbortSignal.timeout(Math.max(1, Math.min(6000, deadline - Date.now())))]) });
  const reserve = async (provider: 'coin' | 'helius') => {
    const delay = provider === 'coin' ? 1000 : 300;
    while (Date.now() + 1500 < deadline) {
      const status = await db.reserve(mint, lease, provider).catch(() => 'reservation_unavailable');
      if (status !== 'rate_limited' || Date.now() + delay + 1500 >= deadline) return status;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
    return 'worker_time_limit';
  };
  const coin = client(config.key, 0, async (label, path) => {
    if (termination) return false;
    const wallet = assessmentEndpoints.has(label) ? path.split('/').at(-2) : undefined;
    const evidence = wallet ? assessment.get(wallet) : undefined;
    const status = await reserve('coin');
    if (status === 'ok') evidence?.attempted.add(label);
    else {
      termination ??= status;
      if (evidence) evidence.denied = status;
    }
    return status === 'ok';
  }, async (input, init) => {
    const reply = await bounded(input, init);
    if (reply.status === 429) await db.noteRateLimit?.().catch(() => {});
    return reply;
  }, { maxAttempts: Infinity, spacingMs: 170, maxRetryDelayMs: 2500 });
  const get: Get = async (...args) => {
    const body = await coin.get(...args);
    const data = body?.data;
    const balances = attrs(data).balances;
    const rows = Array.isArray(data) ? data.length : Array.isArray(balances) ? balances.length : 0;
    if (evidenceRows + rows > rowLimit) {
      termination ??= 'evidence_cpu_row_limit';
      return;
    }
    evidenceRows += rows;
    return body;
  };
  const rpc = async (keys: string[], minSlot?: number) => {
    const url = new URL('https://mainnet.helius-rpc.com/');
    url.searchParams.set('api-key', config.helius);
    for (let retry = 0; retry <= 1; retry++) {
      const status = await reserve('helius');
      if (status !== 'ok') { termination ??= status; break; }
      heliusAttempts++;
      try {
        const response = await bounded(url, { method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getMultipleAccounts', params: rpcParams(keys, minSlot) }) });
        if (!response.ok) {
          await response.body?.cancel();
          if (response.status === 429 || response.status === 402) {
            termination ??= response.status === 429 ? 'helius_rate_limited' : 'helius_provider_quota';
            break;
          }
          if (response.status !== 408 && response.status < 500) break;
          continue;
        }
        const result = fields(await response.json());
        const code = fields(result.error).code;
        if (code === 429 || code === -32429) termination ??= 'helius_rate_limited';
        if (result.jsonrpc === '2.0' && result.id === 1 && !result.error && Array.isArray(fields(result.result).value)) return result.result;
        break;
      } catch { /* Retry a transient network failure once within the job deadline. */ }
    }
    verificationFailure = 'temporary_provider_failure';
    return null;
  };

  try {
    const tokenPath = network + '/tokens/' + mint;
    const metadata = db.metadata(mint).catch(() => undefined);
    const rankPath = tokenPath + '/top_holders';
    const rankQueries = [true, false];
    const rankEvidence: { pnl: boolean; outcome: string; candidates?: number; updated?: string | null }[] = [];
    probes.ranking = rankEvidence;
    let ranked: Awaited<ReturnType<Get>>;
    for (const pnl of rankQueries) {
      ranked = await get(pnl ? 'top_holders_pnl' : 'top_holders_fallback', rankPath, { holders: rankLimit, include_pnl_details: pnl });
      if (!ranked) {
        const stop = coin.report().stop;
        const reason = stop === 'reported_quota_exhausted' || stop === 'payment_or_quota'
          ? 'budget_exhausted' : 'temporary_provider_failure';
        rankEvidence.push({ pnl, outcome: reason });
        return fail(reason);
      }
      const parsed = rankedPayload(mint, ranked, Date.now() / 1000);
      if (!parsed) {
        rankEvidence.push({ pnl, outcome: 'invalid_ranked_response' });
        return fail('invalid_ranked_response');
      }
      rankEvidence.push({ pnl, outcome: parsed.rows.length ? 'ranked' : 'empty', candidates: parsed.rows.length,
        updated: Number.isFinite(parsed.updated) ? new Date(parsed.updated * 1000).toISOString() : null });
      if (parsed.rows.length) break;
      if (!pnl) {
        const launch = await db.launch(mint).catch(() => null);
        const age = launch === null ? null : Date.now() / 1000 - launch;
        probes.verifiedTradingAgeSeconds = age;
        return fail(age !== null && age >= 0 && age < day ? 'holders_not_indexed_yet' : 'empty_ranked_response');
      }
    }
    const universe = await readUniverse(mint, ranked!, rpc, Date.now() / 1000);
    if (!universe) return fail('invalid_ranked_response');
    probes.eligible = universe.holders.length;
    if (!universe.holders.length) return fail(verificationFailure ?? 'no_verified_eligible_holders');
    const { holders, decimals, capturedAt } = universe;
    const cutoff = Math.floor(Date.parse(capturedAt) / 1000);
    const wallets = holders.map(({ wallet }) => wallet);
    for (const wallet of wallets) assessment.set(wallet, { attempted: new Set(), denied: null, cached: false });

    const verdicts: ReturnType<typeof assessHolderTrades> = new Map();
    const profiles = new Map<string, WalletProfile>();
    const portfolios = new Map<string, Portfolio>();
    const continuity = new Map<string, number>();
    const acquisitions = new Set<string>();
    const price = rankedPrice(holders);
    const verifiedPnls: NonNullable<ReturnType<typeof verifiedPositionPnl>>[] = [];
    const providerPnls: NonNullable<ReturnType<typeof estimatedPnl>>[] = [];
    let launch: number | null = null, currentCirculation: number | null = null;
    const investigated = () => [...assessment.values()].filter((item) => item.cached || item.attempted.size > 0).length;
    const snapshot = () => {
      const positions = [...assessment.values()];
      const durations = positions.flatMap(({ holding }) => holding ? [holding.seconds] : []);
      const minimumDurations = positions.flatMap(({ holding, minimum }) => !holding && minimum != null ? [minimum] : []);
      return holderMetrics(universe, mint, portfolios, verdicts, profiles, durations, launch, verifiedPnls,
        { continuity, acquisitions, minimumDurations, estimatedPnls: providerPnls, currentCirculation, investigated: investigated() });
    };
    const publish = async () => {
      response = snapshot();
      await db.publish(mint, lease, response, null, false).catch(() => false);
    };
    await publish();
    coreMs = Date.now() - started;

    const from = cutoff - day + 1;
    const [cached, profileRows, opened, balances, tokenMetadata] = await Promise.all([
      db.swaps(mint, from, cutoff).catch(() => []),
      db.wallets(wallets, cutoff).catch(() => []),
      db.launch(mint).catch(() => null),
      db.portfolios(wallets).catch(() => new Map<string, Portfolio>()),
      metadata,
    ]);
    launch = opened !== null && opened > 0 && opened < cutoff ? opened : null;
    for (const profile of profileRows) profiles.set(profile.wallet, profile);
    for (const [wallet, portfolio] of balances) portfolios.set(wallet, portfolio);
    probes.portfolioCacheHits = balances.size;
    probes.verifiedTradingStart = launch;
    probes.profileCacheHits = profiles.size;
    const transferStart = Math.max(cutoff - 30 * day, launch ?? 0);
    const transferQuery = { token: mint, from: transferStart, to: cutoff };
    const recentQuery = { token: mint, from, to: cutoff };
    const cacheRows = covering(cached.map((part) => ({ ...part, rows: decodeRows(part.payload) })), from, cutoff, 10);
    if (cacheRows) {
      const rows = new Map<string, unknown[]>();
      for (const row of cacheRows) {
        const wallet = String(attrs(row).tx_from_address);
        if (!assessment.has(wallet)) continue;
        const existing = rows.get(wallet);
        if (existing) existing.push(row);
        else rows.set(wallet, [row]);
      }
      for (const wallet of wallets) {
        const item = assessment.get(wallet)!;
        const page = { rows: rows.get(wallet) ?? [], pages: 0, termination: 'last_page' as const };
        const verdict = assessHolderTrades(page, mint, new Set([wallet]), from, cutoff, true).get(wallet);
        if (!verdict) continue;
        item.cached = true;
        item.recent = page;
        verdicts.set(wallet, verdict);
      }
    }
    const updateRecent = (wallet: string, page: PageResult) => {
      const verdict = assessHolderTrades(page, mint, new Set([wallet]), from, cutoff).get(wallet);
      if (verdict) verdicts.set(wallet, verdict);
    };
    const updatePosition = (holder: typeof holders[number], item: Assessment) => {
      if (decimals === null || !item.transfers) return;
      item.holding = launch === transferStart ? currentHolding(item.transfers, holder, mint, decimals, transferStart, cutoff) : null;
      item.minimum = item.holding?.seconds ?? minimumHolding(item.transfers, holder, mint, decimals, transferStart, cutoff);
      if (item.minimum != null) continuity.set(holder.wallet, item.minimum);
      else continuity.delete(holder.wallet);
    };
    const decision = (holder: typeof holders[number]) => holderDecision(holder, verdicts.get(holder.wallet),
      profiles.get(holder.wallet), continuity.get(holder.wallet), acquisitions.has(holder.wallet));

    // Enqueue a recent-swap and a transfer attempt for every authority before any balance or enrichment request.
    await Promise.all(holders.map(async (holder) => {
      const { wallet } = holder;
      const item = assessment.get(wallet)!;
      const path = walletPath(wallet);
      const [recent, transfers] = await Promise.all([
        item.recent ?? paginate(get, 'token_wallet_trades', path + '/trades', recentQuery, 1, {}),
        paginate(get, 'position_transfers', path + '/transfers', transferQuery, 1, {}),
      ]);
      item.recent = recent;
      item.transfers = transfers;
      if (!item.cached) updateRecent(wallet, recent);
      updatePosition(holder, item);
    }));
    probes.initial = { investigated: investigated(), tradeLookups: wallets.filter((wallet) => assessment.get(wallet)!.attempted.has('token_wallet_trades')).length,
      transferLookups: wallets.filter((wallet) => assessment.get(wallet)!.attempted.has('position_transfers')).length,
      tradeCacheHits: wallets.filter((wallet) => assessment.get(wallet)!.cached).length };
    await publish();

    // Balance first pages may run alongside follow-ups. Defer extra pages and pool
    // checks until the worker has tried to close outstanding holder evidence gaps.
    let releaseExtras!: () => void;
    const extrasReady = new Promise<void>((resolve) => { releaseExtras = resolve; });
    const getBalances: Get = async (label, path, query) => {
      if (Number(query?.page) !== 1) await extrasReady;
      return get(label, path, query);
    };
    const markets = new Map<string, ReturnType<typeof unlistedMarket>>();
    const market = async (asset: string) => {
      await extrasReady;
      const cached = markets.get(asset);
      if (cached) return cached;
      const lookup = unlistedMarket(get, asset, Math.floor(Date.now() / 1000));
      markets.set(asset, lookup);
      return lookup;
    };
    const fetched = new Map<string, Portfolio>();
    const portfolioWork = Promise.all(wallets.filter((wallet) => !portfolios.has(wallet)).map(async (wallet) => {
      const portfolio = await readPortfolio(getBalances, wallet, Math.floor(Date.now() / 1000), market, mint);
      if (!portfolio) return;
      portfolios.set(wallet, portfolio);
      if (portfolio.complete) fetched.set(wallet, portfolio);
    }));
    const tokenFetchedAt = Date.parse(tokenMetadata?.fetched_at ?? '');
    const token = tokenMetadata?.data;
    const metadataAge = Date.now() - tokenFetchedAt;
    const freshMetadata = metadataAge >= -5000 && metadataAge <= 15 * 60_000;
    const circulationWork = async () => {
      if (!universe.supply) return;
      let implied: number | null;
      if (freshMetadata && token?.valuation) {
        if (token.valuation.kind !== 'market_cap') return;
        implied = circulatingSupply(token.valuation.usd, token.priceUsd, universe.supply);
      } else {
        const body = await get('entry_market_cap', tokenPath);
        const a = attrs(body?.data);
        const reportedTotal = number(a.normalized_total_supply);
        if (fields(body?.data).id !== 'solana_' + mint || a.address !== mint || reportedTotal === null
          || Math.abs(reportedTotal / universe.supply - 1) > 0.005) return;
        implied = circulatingSupply(a.market_cap_usd, a.price_usd, universe.supply);
      }
      if (implied === null) return;
      const supply = await get('entry_circulation', '/coins/solana/contract/' + mint);
      currentCirculation = verifiedCirculatingSupply(supply, mint, universe.supply, implied);
      if (currentCirculation !== null) probes.circulationSource = 'verified_solana_circulation';
    };
    const pnlCandidates = new Map(holders.flatMap((holder) => {
      const pnl = estimatedPnl(holder, price);
      return pnl ? [[holder.wallet, pnl] as const] : [];
    }));
    try {
      await circulationWork();
      await Promise.all(holders.map(async (holder) => {
        const { wallet } = holder;
        const item = assessment.get(wallet)!;
        const path = walletPath(wallet);
        if (decision(holder) === 'insufficient') {
          const [recent, transfers] = await Promise.all([
            item.recent?.nextCursor && continueEvidence(get, 'recent_trades_followup', path + '/trades', recentQuery, item.recent),
            item.transfers?.nextCursor
              && continueEvidence(get, 'transfers_followup', path + '/transfers', transferQuery, item.transfers),
          ]);
          if (recent) { item.recent = recent; updateRecent(wallet, recent); }
          if (transfers) { item.transfers = transfers; updatePosition(holder, item); }
        }
        const verdict = verdicts.get(wallet);
        const missingPurchase = decision(holder) === 'insufficient' && verdict && verdict !== 'uncertain'
          && purchasePrice(holder) === null && (item.minimum ?? 0) >= 2 * day;
        const needsPnlHistory = item.holding && !item.holding.outbound.size && holder.provider?.unrealized_pnl_usd != null;
        if ((missingPurchase || needsPnlHistory) && coin.remainingAttempts()) {
          // Read once for both acquisition matching and PnL. Recent evidence already
          // covers the whole continuous position for holdings younger than one day.
          item.history = item.minimum! < day && verdict ? item.recent
            : await paginate(get, 'position_history_followup', path + '/trades',
              { token: mint, from: cutoff - item.minimum!, to: cutoff }, Infinity);
          if (item.history && item.transfers && decimals !== null
            && matchedPositionPurchase(item.transfers, item.history, holder, mint, decimals, transferStart, cutoff, item.minimum!)) {
            acquisitions.add(wallet);
          }
        }
        if (decision(holder) === 'insufficient' && verdict === 'clear' && !profiles.get(wallet)?.conclusive && coin.remainingAttempts()) {
          const history = await walletHistory((_, path, query) => get('profile_followup', path, query), wallet, cutoff, 1);
          if (!history.conclusive) return;
          const profile = { ...history, wallet, checkedThrough: cutoff,
            expiresAt: Math.floor(Date.now() / 1000) + (history.qualified ? day : 3600) };
          profiles.set(wallet, profile);
          await db.putWallet(profile).catch(() => {});
        }
      }));
    } finally {
      releaseExtras();
    }
    for (const holder of holders) {
      const { wallet } = holder;
      const item = assessment.get(wallet)!;
      if (item.minimum == null || !item.transfers || decimals === null) continue;
      const { holding, history, minimum } = item;
      if (holding && history?.termination === 'last_page') {
        const verified = verifiedPositionPnl(holder, holding, history.rows, mint, decimals, price);
        if (verified) { verifiedPnls.push(verified); continue; }
      }
      const pnl = pnlCandidates.get(wallet);
      if (!pnl) continue;
      const extended = item.history?.termination === 'last_page' ? item.history : undefined;
      const recent = verdicts.has(wallet) ? item.recent : undefined;
      const tradeStart = extended ? cutoff - minimum : from;
      const signatures = new Set((extended ?? recent)?.rows.map(attrs)
        .filter((row) => row.to_token_address === mint && row.tx_from_address === wallet).map((row) => row.tx_hash));
      if (item.transfers.rows.some((row) => {
        const a = attrs(row);
        return a.direction === 'in' && a.from_address !== wallet
          && (timestamp(a.block_timestamp) ?? 0) >= tradeStart && !signatures.has(a.tx_hash);
      })) continue;
      providerPnls.push(pnl);
    }
    await portfolioWork;
    if (fetched.size) await db.savePortfolios(fetched).catch(() => {});
    const stop = coin.report().stop;
    const unresolved = holders.flatMap((holder) => {
      if (decision(holder) !== 'insufficient') return [];
      const item = assessment.get(holder.wallet)!;
      const verdict = verdicts.get(holder.wallet);
      const reasons: string[] = [];
      if (!verdict) reasons.push(item.recent?.termination === 'last_page' ? 'recent_swaps_invalid'
        : 'recent_swaps_' + (item.recent?.termination ?? 'not_reached'));
      if (verdict === 'uncertain') reasons.push('ambiguous_turnover');
      if (!holder.provider) reasons.push('authority_balance_unverified');
      else if (item.minimum == null) reasons.push(item.transfers?.termination === 'last_page' ? 'position_not_reconciled'
        : 'transfers_' + (item.transfers?.termination ?? 'not_reached'));
      else if (purchasePrice(holder) === null && !acquisitions.has(holder.wallet)) reasons.push('purchases_unverified');
      else if (item.minimum < 7 * day) reasons.push('continuity_below_threshold');
      if (verdict === 'clear' && !profiles.get(holder.wallet)?.conclusive) reasons.push('wallet_profile_inconclusive');
      if (item.denied) reasons.push(item.denied);
      else if (!item.cached && !item.attempted.size) reasons.push(stop ?? 'evidence_request_not_started');
      else if (!item.attempted.has('position_transfers') && stop) reasons.push('transfer_skipped_' + stop);
      else if (item.history?.termination === 'request_failed' && stop) reasons.push('history_stopped_' + stop);

      return [{ rank: holder.rank, reasons: reasons.length ? reasons : ['no_positive_classification_evidence'] }];
    });
    probes.investigated = investigated();
    probes.unresolved = unresolved;
    response = snapshot();
    const missingIcons = response.allocation.assets.filter(({ image, mint }) => !image && mint !== 'others');
    const assetMint = (id: string) => id === 'native:sol' ? wrappedSol : id;
    if (missingIcons.length) {
      const icons = await db.icons(missingIcons.map(({ mint }) => assetMint(mint))).catch(() => new Map());
      for (const asset of missingIcons) {
        const image = tokenImageUrl(icons.get(assetMint(asset.mint)));
        if (image && image.length <= 160) asset.image = image;
      }
    }
  } catch {
    if (response.status === 'unavailable' && !response.reason) fail('temporary_provider_failure');
    else probes.failure ??= 'holder_research_incomplete';
  } finally {
    const report = diagnostics();
    if (!await db.publish(mint, lease, response, report, true).catch(() => false)) {
      console.warn('holder_intelligence_publish_failed');
    }
  }
}
