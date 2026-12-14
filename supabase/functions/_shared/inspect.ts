import { attrs, fields, list, number, paginate, text, type Get } from './coingecko.ts';
import { include, launch, network, pools, type Candidate } from './discovery.ts';
import { address, iso, summarizeTrades, swapFingerprint, timestamp, windows } from './trades.ts';

type Trade = ReturnType<typeof summarizeTrades>['trades'][number];

export function holderSnapshot(body: unknown, poolAddresses: (string | null)[]) {
  const holderData = attrs(fields(body).data);
  const state = Array.isArray(holderData.holders) ? (holderData.holders.length ? 'returned' : 'empty') : 'unavailable';
  const rows = list(holderData.holders).map((row) => {
    const data = fields(row);
    const holder = address(data.address);
    return {
      rank: number(data.rank), address: holder, percentage: number(data.percentage),
      label: text(data.label), matchesKnownPool: holder !== null && poolAddresses.includes(holder),
    };
  });
  return { state, lastUpdatedAt: iso(timestamp(holderData.last_updated_at)), requested: 40, received: rows.length, rows };
}

function compareTrades(left: Trade[], right: Trade[]) {
  const counts = (trades: Trade[]) => {
    const byFingerprint = new Map<string, number>();
    for (const trade of trades) {
      const key = swapFingerprint(trade);
      if (key) byFingerprint.set(key, (byFingerprint.get(key) ?? 0) + 1);
    }
    return byFingerprint;
  };
  const rightIds = new Set(right.map(({ id }) => id));
  const leftSignatures = new Set(left.flatMap(({ signature }) => signature ? [signature] : []));
  const rightSignatures = new Set(right.flatMap(({ signature }) => signature ? [signature] : []));
  const leftCounts = counts(left);
  const rightCounts = counts(right);
  return {
    exactlyMatchingIds: left.filter(({ id }) => rightIds.has(id)).length,
    sharedTransactionSignatures: [...leftSignatures].filter((signature) => rightSignatures.has(signature)).length,
    comparableRows: [leftCounts, rightCounts].map((index) => [...index.values()].reduce((sum, value) => sum + value, 0)),
    uniquelyMatchingFingerprints: [...leftCounts].filter(([key, count]) => count === 1 && rightCounts.get(key) === 1).length,
    nonUniqueSharedFingerprints: [...leftCounts].filter(([key, count]) => rightCounts.has(key) && (count > 1 || rightCounts.get(key)! > 1)).length,
  };
}

function candles(body: unknown, closedMinute: number) {
  const raw = fields(attrs(fields(body).data)).ohlcv_list;
  const rows = list(raw).filter((row): row is number[] => Array.isArray(row) && row.length === 6 && row.every(Number.isFinite));
  const times = rows.map(([time]) => time).sort((a, b) => a - b);
  const minutes = new Map(rows.map(([time, , , , , volume]) => [time, volume]));
  const baseline = [5, 15].map((size) => {
    const volume = (end: number) => {
      const samples = Array.from({ length: size }, (_, index) => minutes.get(end - (index + 1) * 60));
      return samples.every((sample) => sample !== undefined) ? samples.reduce((sum, sample) => sum + sample!, 0) : null;
    };
    const current = volume(closedMinute);
    const preceding = volume(closedMinute - size * 60);
    return { minutes: size, current, preceding, multiple: current !== null && preceding !== null && preceding > 0 ? current / preceding : null };
  });
  return {
    returned: Array.isArray(raw),
    count: rows.length,
    invalid: list(raw).length - rows.length,
    earliest: iso(times[0] ?? null),
    latest: iso(times.at(-1) ?? null),
    latestCandle: [...rows].sort((a, b) => b[0] - a[0])[0] ?? null,
    responseToken: address(fields(fields(fields(body).meta).base).address),
    comparableVolumeWindows: baseline,
  };
}

async function walletEvidence(get: Get, wallet: string, now: number) {
  const path = network + '/wallets/' + wallet;
  const query = { from: now - 30 * 86_400, to: now };
  const histories = [];
  for (const endpoint of ['trades', 'transfers']) {
    const page = await paginate(get, 'wallet_' + endpoint, path + '/' + endpoint, query, 2);
    const byId = new Map(page.rows.flatMap((row) => {
      const id = text(fields(row).id);
      return id ? [[id, row] as const] : [];
    }));
    const times = [...byId.values()].flatMap((row) => {
      const time = timestamp(attrs(row).block_timestamp);
      return time === null || time < query.from || time > query.to ? [] : [time];
    }).sort((a, b) => a - b);
    const earliest = times[0] ?? null;
    const latest = times.at(-1) ?? null;
    const days = new Set(times.map((time) => iso(time)?.slice(0, 10))).size;
    const sample = page.rows.slice(0, 1).map((row) => {
      const a = attrs(row);
      return { id: text(fields(row).id), time: iso(timestamp(a.block_timestamp)), signature: text(a.tx_hash) };
    });
    histories.push({
      endpoint,
      pages: page.pages,
      termination: page.termination,
      rawRows: page.rows.length,
      distinctTimedEventsInRange: times.length,
      rowsWithoutId: page.rows.filter((row) => text(fields(row).id) === null).length,
      rowsWithoutTimestamp: page.rows.filter((row) => timestamp(attrs(row).block_timestamp) === null).length,
      earliest: iso(earliest),
      latest: iso(latest),
      distinctUtcActiveDays: days,
      experiencedThresholdObserved: endpoint === 'trades' && earliest !== null && latest !== null
        ? times.length >= 50 && days >= 5 && latest - earliest >= 14 * 86_400 : null,
      sample,
    });
  }
  return {
    wallet, requested: { from: iso(query.from), to: iso(query.to) }, histories,
    firstOnchainActivityVerified: false,
    estimatedEnrichmentCredits: {
      firstPageEach: 2,
      observedPages: histories.reduce((sum, history) => sum + history.pages, 0),
      allPagesMeasured: histories.every((history) => history.termination === 'last_page'),
    },
  };
}

export async function inspectToken(get: Get, candidate: Candidate, now: number) {
  const { stage, mint } = candidate;
  const token = network + '/tokens/' + mint;
  const single = await get('token_market', token, { include: 'top_pools', include_inactive_source: true });
  const info = await get('token_info', token + '/info');
  const poolList = await get('token_pools', token + '/pools', { include, page: 1 });
  const market = attrs(single?.data);
  const metadata = attrs(info?.data);
  const knownPools = pools(list(poolList?.data));
  if (stage === 'recent_graduation' && ![candidate.pool, ...knownPools].some((pool) => pool.dex === 'pump-fun' && pool.base === mint)) {
    const search = await get('migration_pool_search', '/onchain/search/pools', { query: mint, network: 'solana', include, page: 1 });
    knownPools.push(...pools(list(search?.data)));
  }
  const curve = [candidate.pool, ...knownPools].find(({ dex, base }) => dex === 'pump-fun' && base === mint);
  const metadataLaunch = launch(metadata.launchpad_details ?? market.launchpad_details);
  const lifecycle = metadataLaunch.completed === null ? candidate.launch : metadataLaunch;
  const destination = lifecycle.destination;
  const selectedPool = stage === 'pre_graduation' ? curve?.address : stage === 'recent_graduation' ? destination : null;
  const primaryPool = selectedPool ?? knownPools[0]?.address ?? candidate.pool.address;
  const poolAddresses = [...new Set([primaryPool, curve?.address, candidate.pool.address])].filter((value): value is string => !!value);
  const batch = poolAddresses.length
    ? await get('pool_market_batch', network + '/pools/multi/' + poolAddresses.join(','), { include }) : undefined;
  const batchPools = pools(list(batch?.data));
  const observedPools = [...new Map([...knownPools, candidate.pool, ...batchPools].map((pool) => [pool.address, pool])).values()];
  const activePool = observedPools.find((pool) => pool.address === primaryPool);
  const recent = await get('recent_token_trades', token + '/trades', { trading_period: '1d', per_page: 10 });
  const closedMinute = Math.floor(now / 60) * 60;
  const chartQuery = { aggregate: 1, limit: 40, currency: 'usd', before_timestamp: closedMinute - 1, include_empty_intervals: true };
  const tokenChart = candles(await get('token_ohlcv', token + '/ohlcv/minute', chartQuery), closedMinute);
  const poolChart = primaryPool
    ? candles(await get('pool_ohlcv', network + '/pools/' + primaryPool + '/ohlcv/minute', { ...chartQuery, token: mint }), closedMinute) : null;
  const holderBody = await get('holders', token + '/top_holders', { holders: 40 });
  const holders = holderSnapshot(holderBody, observedPools.map((pool) => pool.address));

  const recentWindows = [];
  const representatives = new Set<string>();
  for (const [window, seconds] of Object.entries(windows)) {
    const from = now - seconds;
    const page = await paginate(get, 'token_range_' + window, token + '/trades/range', { from, to: now }, 4);
    const result = summarizeTrades(page, mint, from, now);
    result.summary.topWallets.forEach(({ wallet }) => representatives.add(wallet));
    recentWindows.push({ window, ...result.summary });
  }

  const launchPool = curve ?? observedPools.filter(({ createdAt }) => createdAt !== null)
    .sort((a, b) => a.createdAt! - b.createdAt!)[0];
  let initialTrades;
  if (launchPool?.createdAt !== null && launchPool?.createdAt !== undefined && launchPool.createdAt <= now) {
    const from = Math.floor(launchPool.createdAt);
    const to = Math.min(from + 300, now);
    const page = await paginate(get, 'launch_token_range', token + '/trades/range', { from, to }, 3);
    const result = summarizeTrades(page, mint, from, to);
    const purchaseWallets = new Set(result.trades.flatMap((trade) =>
      trade.direction === 'buy' && trade.wallet ? [trade.wallet] : []));
    initialTrades = {
      anchor: curve ? 'bonding_curve_pool_creation' : 'oldest_discovered_pool_creation',
      pool: launchPool.address, firstTradingTimeVerified: false,
      distinctPotentialEarlyBuyers: purchaseWallets.size,
      ...result.summary,
      poolFallback: result.trades.length === 0 && launchPool.address
        ? summarizeTrades(await paginate(get, 'launch_pool_range', network + '/pools/' + launchPool.address + '/trades/range',
          { from, to, token: mint }, 2), mint, from, to, launchPool.address).summary
        : null,
    };
  }

  let migration;
  if (stage === 'recent_graduation' && lifecycle.completedAt !== null && lifecycle.completedAt <= now) {
    const at = lifecycle.completedAt;
    const from = Math.floor(at) - 600;
    const to = Math.min(Math.ceil(at) + 600, now);
    const tokenPage = await paginate(get, 'migration_token_range', token + '/trades/range', { from, to }, 3);
    const allPools = summarizeTrades(tokenPage, mint, from, to);
    const samplePool = async (pool: string | null | undefined, label: string) => {
      if (!pool) return null;
      const page = await paginate(get, label, network + '/pools/' + pool + '/trades/range', { from, to, token: mint }, 3);
      return summarizeTrades(page, mint, from, to, pool);
    };
    const before = await samplePool(curve?.address, 'migration_curve_range');
    const after = await samplePool(destination, 'migration_destination_range');
    const curveTrades = before?.trades ?? [];
    const destinationTrades = after?.trades ?? [];
    const curveTimes = curveTrades.flatMap(({ timestamp }) => timestamp === null ? [] : [timestamp]);
    const destinationTimes = destinationTrades.flatMap(({ timestamp }) => timestamp === null ? [] : [timestamp]);
    const lastCurve = curveTimes.length ? Math.max(...curveTimes) : null;
    const firstDestination = destinationTimes.length ? Math.min(...destinationTimes) : null;
    migration = {
      completedAt: iso(at),
      curve: curve?.address ?? null,
      destination,
      tokenRange: allPools.summary,
      curveRange: before?.summary ?? null,
      destinationRange: after?.summary ?? null,
      lastCurve: iso(lastCurve),
      firstDestination: iso(firstDestination),
      secondsBetweenObservedTrades: lastCurve !== null && firstDestination !== null ? firstDestination - lastCurve : null,
      curveTradesAfterGraduation: curveTimes.filter((time) => time > at).length,
      destinationTradesBeforeGraduation: destinationTimes.filter((time) => time < at).length,
      curveVsDestination: compareTrades(curveTrades, destinationTrades),
      tokenVsCurve: compareTrades(allPools.trades.filter((trade) => trade.pool === curve?.address), curveTrades),
      tokenVsDestination: compareTrades(allPools.trades.filter((trade) => trade.pool === destination), destinationTrades),
    };
  }

  const wallets = [];
  for (const wallet of [...representatives].slice(0, 2)) wallets.push(await walletEvidence(get, wallet, now));
  const lastTrade = number(market.last_trade_timestamp);
  return {
    stage, mint, discoverySource: candidate.source,
    identity: { marketMint: address(market.address), metadataMint: address(metadata.address), name: text(metadata.name ?? market.name), symbol: text(metadata.symbol ?? market.symbol) },
    launchpad: { ...lifecycle, completedAt: iso(lifecycle.completedAt), curvePool: curve?.address ?? null },
    reportedPools: observedPools.map(({ address, base, quote, dex, createdAt }) => ({ address, base, quote, dex, createdAt: iso(createdAt) })),
    market: {
      primaryPool, tokenPriceUsd: number(market.price_usd), priceBaseMint: activePool?.base,
      poolWindowMetrics: activePool?.windows ?? null, liquidityUsd: activePool?.liquidityUsd ?? null,
      lastTradeAt: iso(lastTrade), lastTradeAgeSeconds: lastTrade === null ? null : now - lastTrade,
    },
    recentTradeSampleCount: list(recent?.data).length,
    recentWindows,
    tokenChart, poolChart,
    holders,
    initialTrades, migration, wallets,
  };
}
