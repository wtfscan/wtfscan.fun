import { attrs, fields, list, number, text, type Get } from './coingecko.ts';
import { address, iso, timestamp } from './trades.ts';

export const network = '/onchain/networks/solana';
export const include = 'base_token,quote_token,dex';
export const relationship = (row: unknown, name: string) => fields(fields(fields(row).relationships)[name]).data;

export function launch(data: unknown) {
  const details = fields(data);
  const reportedProgress = number(details.graduation_percentage);
  return {
    completed: typeof details.completed === 'boolean' ? details.completed : null,
    progress: reportedProgress !== null && reportedProgress >= 0 && reportedProgress <= 100 ? reportedProgress : null,
    reportedProgress,
    completedAt: timestamp(details.completed_at),
    destination: address(details.migrated_destination_pool_address),
  };
}

export function pool(row: unknown) {
  const a = attrs(row);
  return {
    address: address(a.address),
    base: address(text(fields(relationship(row, 'base_token')).id)?.replace(/^solana_/, '')),
    quote: address(text(fields(relationship(row, 'quote_token')).id)?.replace(/^solana_/, '')),
    dex: text(fields(relationship(row, 'dex')).id),
    createdAt: timestamp(a.pool_created_at),
    name: text(a.name),
    priceUsd: number(a.base_token_price_usd),
    liquidityUsd: number(a.reserve_in_usd),
    lastTradeAt: number(a.last_trade_timestamp) ?? timestamp(a.last_trade_timestamp),
    launch: launch(a.launchpad_details),
    windows: Object.fromEntries(['m5', 'm15', 'h1', 'h6', 'h24'].map((window) => {
      const transactions = fields(fields(a.transactions)[window]);
      const buys = number(transactions.buys);
      const sells = number(transactions.sells);
      return [window, {
        change: number(fields(a.price_change_percentage)[window]),
        volumeUsd: number(fields(a.volume_usd)[window]),
        trades: buys === null || sells === null ? null : buys + sells,
      }];
    })),
  };
}

export type Pool = ReturnType<typeof pool>;
export type Candidate = {
  stage: 'pre_graduation' | 'recent_graduation' | 'established_memecoin';
  mint: string;
  pool: Pool;
  launch: ReturnType<typeof launch>;
  source: string;
};

export function pools(rows: unknown[]) {
  return rows.map(pool).filter((item) => item.address !== null);
}

export async function discover(get: Get, now: number, perStage = 1) {
  const sources: { name: string; pools: Pool[]; response: string }[] = [];
  for (const [name, path, query] of [
    ['new', network + '/new_pools', { include, page: 1 }],
    ['new_page_2', network + '/new_pools', { include, page: 2 }],
    ['trending', network + '/trending_pools', { include, duration: '5m', page: 1 }],
    ['pump_fun', network + '/dexes/pump-fun/pools', { include, page: 1 }],
    ['pump_fun_page_2', network + '/dexes/pump-fun/pools', { include, page: 2 }],
    ['curve_megafilter', '/onchain/pools/megafilter', { include, networks: 'solana', dexes: 'pump-fun', sort: 'm5_trending' }],
    ['active_megafilter', '/onchain/pools/megafilter', { include, networks: 'solana', reserve_in_usd_min: 5_000, tx_count_min: 20, tx_count_duration: '5m', sort: 'm5_trending' }],
  ] as const) {
    const body = await get(name, path, query);
    sources.push({ name, pools: pools(list(body?.data)), response: Array.isArray(body?.data) ? 'pool_list' : 'unavailable' });
  }

  const markets = await get('solana_meme_markets', '/coins/markets', {
    vs_currency: 'usd', category: 'solana-meme-coins', order: 'market_cap_desc', per_page: 25, page: 1,
  });
  const memeIds = new Set(list(markets?.data).map((row) => text(fields(row).id)).filter(Boolean));
  const marketRows = list(markets?.data);
  const combined = sources.flatMap((source) => source.pools.map((pool) => ({ source: source.name, pool })));
  const movement = ({ pool }: { pool: Pool }) => Math.abs(pool.windows.m15.change ?? 0);
  if (perStage > 1) combined.sort((a, b) => movement(b) - movement(a));
  const mints = [...new Set(combined.flatMap(({ pool }) => pool.base ? [pool.base] : []))];
  const metadata = new Map<string, ReturnType<typeof attrs>>();
  for (let i = 0; i < mints.length; i += 50) {
    const batch = await get('discovery_token_batch', network + '/tokens/multi/' + mints.slice(i, i + 50).join(','), { include: 'top_pools' });
    for (const row of list(batch?.data)) {
      const data = attrs(row);
      const mint = address(data.address);
      if (mint) metadata.set(mint, data);
    }
  }

  const candidates: Candidate[] = [];
  const recent: Candidate[] = [];
  const assessed = new Set<string>();
  for (const { pool, source } of combined) {
    const mint = pool.base;
    if (!mint) continue;
    const fromToken = launch(metadata.get(mint)?.launchpad_details);
    const details = fromToken.completed === null ? pool.launch : fromToken;
    if (pool.dex === 'pump-fun' && details.completed === false && (pool.windows.m5.trades ?? 0) > 0
      && candidates.filter((item) => item.stage === 'pre_graduation').length < perStage
      && !candidates.some((item) => item.mint === mint)) {
      candidates.push({ stage: 'pre_graduation', mint, pool, launch: details, source });
    }
    if (details.completed !== true || details.completedAt === null || details.completedAt < now - 3 * 86_400
      || details.completedAt > now || assessed.has(mint)) continue;
    assessed.add(mint);
    recent.push({ stage: 'recent_graduation', mint, pool, launch: details, source });
  }

  recent.sort((a, b) => (perStage > 1 ? movement(b) - movement(a) : 0) || b.launch.completedAt! - a.launch.completedAt!);
  for (const item of recent.slice(0, perStage * 5)) {
    if (candidates.some((candidate) => candidate.mint === item.mint)) continue;
    const curve = combined.find(({ pool }) => pool.base === item.mint && pool.dex === 'pump-fun')?.pool;
    if (!curve) {
      const info = await get('graduated_candidate_info', network + '/tokens/' + item.mint + '/info');
      if (!list(attrs(info?.data).gt_category_ids).includes('pump-fun')) continue;
    }
    candidates.push({ ...item, pool: curve ?? item.pool });
    if (candidates.filter((candidate) => candidate.stage === 'recent_graduation').length >= perStage) break;
  }

  for (let index = 0; index < perStage; index++) {
    let activeEstablished = combined.find(({ pool }) =>
      pool.base && !candidates.some(({ mint }) => mint === pool.base)
      && memeIds.has(text(metadata.get(pool.base)?.coingecko_coin_id))
      && pool.createdAt !== null && pool.createdAt < now - 30 * 86_400
      && (pool.windows.m15.trades ?? 0) >= 20);
    if (!activeEstablished) {
      for (const row of marketRows.slice(0, 3)) {
        const id = text(fields(row).id);
        if (!id) continue;
        const coin = await get('listed_memecoin_platform', '/coins/' + encodeURIComponent(id),
          { localization: false, tickers: false, market_data: false, community_data: false, developer_data: false });
        const mint = address(fields(coin?.platforms).solana);
        if (!mint || candidates.some((item) => item.mint === mint)) continue;
        const body = await get('listed_memecoin_pools', network + '/tokens/' + mint + '/pools', { include, page: 1 });
        const active = pools(list(body?.data)).find((pool) =>
          pool.base === mint && pool.createdAt !== null && pool.createdAt < now - 30 * 86_400
          && (pool.windows.m15.trades ?? 0) >= 20);
        if (active) {
          activeEstablished = { source: 'listed_memecoin_pools', pool: active };
          break;
        }
      }
    }
    if (activeEstablished?.pool.base) {
      const { pool, source } = activeEstablished;
      candidates.push({ stage: 'established_memecoin', mint: activeEstablished.pool.base, pool, launch: launch(metadata.get(activeEstablished.pool.base)?.launchpad_details), source });
    }
  }

  return {
    candidates,
    summary: {
      at: iso(now),
      sources: sources.map(({ name, pools, response }) => ({ name, pools: pools.length, response })),
      listedMemecoins: marketRows.length,
      uniquePools: new Set(combined.map(({ pool }) => pool.address)).size,
      uniqueBaseMints: mints.length,
      batchedTokensReturned: metadata.size,
      recentGraduationCandidates: recent.length,
    },
  };
}
