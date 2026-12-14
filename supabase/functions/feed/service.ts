import { mintAddress } from '../_shared/mint.ts';
import { publicWindows, type PublicWindow } from '../_shared/public-windows.ts';
import { tokenImageUrl } from '../_shared/token-image.ts';
import type { Valuation } from '../_shared/valuation.ts';
import { cachedImage } from './image.ts';
import type { scannerDatabase } from '../_shared/scanner-db.ts';

const filters = ['all', 'pumping', 'dumping'] as const;
type Filter = typeof filters[number];
type Cursor = { high: number; hour: number; score: number; id: number };
type Page = { high: number; rows: { hour: number; score: number; id: number; event: Record<string, unknown>; snapshot_id?: string | null }[] };
type RecentRow = {
  mint: string; window: PublicWindow; analyzed_at: string; name: string | null; symbol: string | null;
  image_url: string | null; valuation_kind: Valuation['kind'] | null; valuation_usd: number | null;
  change_percent: number | null; observed_volume_usd?: number | null; summary?: RecentSummary | null;
  snapshot_id?: string | null;
};
export type RecentAnalysis = {
  token: { mint: string; name: string | null; symbol: string | null; imageUrl: string | null; valuation: Valuation | null };
  window: PublicWindow; analyzedAt: string; changePercent: number | null;
  /** Null for rows recorded before TASK-040 without a retained job to backfill from. */
  observedVolumeUsd: number | null; summary: RecentSummary | null;
  /** Immutable full presentation snapshot (TASK-041A); null when none was retained. */
  snapshotId: string | null;
};
/** Structured insight facts kept from a completed public analysis (no swaps or wallet addresses). */
export type RecentSummary = {
  version: 1; state: 'complete' | 'partial'; cutoff: string;
  price: { changePercent: number | null; coverage: string } | null;
  totals: { buyUsd: number; sellUsd: number; measurableTrades: number };
  coverage: Record<string, unknown> & { trades: 'complete_indexed' | 'partial' };
  activity: Record<'buy' | 'sell', { trades: number; volumeUsd: number; uniqueWallets: number; unattributedUsd: number;
    concentration: { size: number; wallets: number; share: number | null }[] }>
    & { imbalance: { buyToSell: number | null; sellToBuy: number | null } };
  insight: { kind: string; side?: 'buy' | 'sell' | null; text: string };
  enrichment: Record<string, unknown> | null;
};
const recentCursor = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|[+-]\d\d:\d\d))_([1-9A-HJ-NP-Za-km-z]{32,44})$/;
const finite = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : null;

const toRecent = (row: RecentRow): RecentAnalysis => ({
  token: { mint: row.mint, name: row.name, symbol: row.symbol, imageUrl: tokenImageUrl(row.image_url),
    valuation: row.valuation_kind && row.valuation_usd != null ? { kind: row.valuation_kind, usd: row.valuation_usd } : null },
  window: row.window, analyzedAt: row.analyzed_at, changePercent: row.change_percent,
  observedVolumeUsd: finite(row.observed_volume_usd),
  summary: row.summary?.version === 1 ? row.summary : null,
  snapshotId: row.snapshot_id ?? null,
});

async function recent(db: ReturnType<typeof scannerDatabase>, params: URLSearchParams) {
  const limit = params.get('limit') ?? '10';
  const rawCursor = params.get('cursor');
  const cursor = rawCursor === null ? null : recentCursor.exec(rawCursor);
  if ([...params.keys()].some((key) => !['limit', 'cursor'].includes(key) || params.getAll(key).length > 1)
    || !/^([1-9]|1\d|20)$/.test(limit) || (rawCursor !== null && (!cursor || !Number.isFinite(Date.parse(cursor[1]))))) {
    return null;
  }
  const rows = await db.rpc<RecentRow[]>('m8_recent', {
    p_limit: Number(limit) + 1, p_before_at: cursor?.[1] ?? null, p_before_mint: cursor?.[2] ?? null,
  });
  const page = rows.slice(0, Number(limit));
  const analyses = page.filter(({ mint, window }) => mintAddress(mint) && publicWindows.includes(window)).map(toRecent);
  const last = page.at(-1);
  return { analyses, nextCursor: last && rows.length > page.length ? last.analyzed_at + '_' + last.mint : null };
}

type CachedToken = { mint: string; image_url: string | null; pool: string | null; liquidity: number | null; fetched_at: string };
const cachedTokens = (db: ReturnType<typeof scannerDatabase>, mints: string[]) => mints.length
  ? db.read<CachedToken[]>('token_metadata_cache', new URLSearchParams({
    mint: 'in.(' + mints.join(',') + ')', select: 'mint,image_url:data->>imageUrl,pool:data->>pool,liquidity:data->liquidityUsd,fetched_at',
  })).catch(() => [] as CachedToken[])
  : Promise.resolve([] as CachedToken[]);

/**
 * A pool drained after the event: cached metadata for the same pool, read after the event, shows liquidity below
 * $100 or 5% of event-time liquidity. Only stored evidence is used; no provider requests.
 */
export function drainedAfterEvent(event: Record<string, unknown>, cached: CachedToken | undefined) {
  const pool = (event.pool as { address?: unknown } | undefined)?.address;
  const before = typeof event.liquidityUsd === 'number' ? event.liquidityUsd : null;
  const after = typeof cached?.liquidity === 'number' ? cached.liquidity : null;
  if (!cached || before === null || after === null || cached.pool !== pool) return false;
  return Date.parse(cached.fetched_at) > Date.parse(String(event.timestamp)) && after < Math.max(100, before * 0.05);
}

async function hydratedEvents(db: ReturnType<typeof scannerDatabase>, rows: Page['rows']) {
  const identities = rows.map(({ event }) => event.token as { mint?: unknown; imageUrl?: unknown } | undefined);
  const mints = [...new Set(identities.flatMap((token) => mintAddress(token?.mint) ? [token.mint] : []))];
  const cached = new Map((await cachedTokens(db, mints)).map((row) => [row.mint, row]));
  return rows.flatMap(({ id, event: body, snapshot_id }, index) => {
    const event = { ...body, snapshotId: snapshot_id ?? null };
    const identity = identities[index];
    if (!mintAddress(identity?.mint)) return [{ ...event, id }];
    const stored = cached.get(identity.mint);
    if (drainedAfterEvent(event, stored)) return [];
    const primary = tokenImageUrl(identity.imageUrl);
    const fallback = tokenImageUrl(stored?.image_url ?? null);
    return [{ ...event, id, token: { ...identity, imageUrl: primary ?? fallback,
      ...(primary && fallback && primary !== fallback && { imageFallbackUrl: fallback }) } }];
  });
}

/** Read-only retained snapshot: one discovery event, or the Latest Scans row recorded at that exact time. */
async function snapshot(db: ReturnType<typeof scannerDatabase>, params: URLSearchParams) {
  const keys = [...params.keys()];
  if (keys.some((key) => params.getAll(key).length > 1)) return null;
  const event = params.get('event');
  if (event !== null) {
    if (keys.length !== 1 || !/^[1-9]\d{0,15}$/.test(event)) return null;
    const rows = await db.read<{ id: number; event: Record<string, unknown>; published_at: string; snapshot_id: string | null }[]>('discovery_events',
      new URLSearchParams({ id: 'eq.' + event, select: 'id,event,published_at,snapshot_id', limit: '1' }));
    if (!rows[0]) return { status: 404 };
    const [hydrated] = await hydratedEvents(db, rows.map(({ id, event: body, snapshot_id }) => ({ id, hour: 0, score: 0, event: body, snapshot_id })));
    return { status: 200, body: { kind: 'event', publishedAt: rows[0].published_at, snapshotId: rows[0].snapshot_id ?? null,
      event: hydrated ?? { ...rows[0].event, id: rows[0].id, snapshotId: rows[0].snapshot_id ?? null }, drained: !hydrated } };
  }
  const mint = params.get('mint');
  const at = params.get('at');
  if (keys.length !== 2 || !mintAddress(mint) || !at || !Number.isFinite(Date.parse(at))) return null;
  const rows = await db.read<RecentRow[]>('recent_analyses', new URLSearchParams({
    mint: 'eq.' + mint, select: '*', limit: '1',
    analyzed_at: 'gt.' + new Date(Date.now() - 7 * 86_400_000).toISOString(),
  }));
  const row = rows[0];
  if (!row || Date.parse(row.analyzed_at) !== Date.parse(at) || !publicWindows.includes(row.window)) return { status: 404 };
  return { status: 200, body: { kind: 'scan', analysis: toRecent(row) } };
}

function fromCursor(value: string, filter: Filter): Cursor | null {
  const parts = value.split('.');
  if (parts.length !== 5 || parts[0] !== filter || parts.slice(1).some((part) => !/^\d{1,16}$/.test(part))) return null;
  const [high, hour, score, id] = parts.slice(1).map(Number);
  if (![high, hour, score, id].every(Number.isSafeInteger) || id < 1 || id > high || score > 2_147_483_647) return null;
  return { high, hour, score, id };
}

export function feedHandler(db: ReturnType<typeof scannerDatabase>, requestImage: typeof fetch = fetch) {
  const headers = {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, OPTIONS',
    'access-control-allow-headers': 'apikey, authorization, x-client-info',
  };
  const reply = (body: unknown, status = 200) => Response.json(body, {
    status, headers: { ...headers, 'cache-control': status === 200 ? 'public, max-age=15' : 'no-store' },
  });
  return async (request: Request) => {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });
    if (request.method !== 'GET') return reply({ error: 'method_not_allowed' }, 405);
    const { pathname, searchParams } = new URL(request.url);
    const route = pathname.replace(/^\/(?:functions\/v1\/)?feed(?=\/|$)/, '');
    if (route === '/image') return await cachedImage(db, searchParams, requestImage, headers);
    if (route === '/recent') {
      try {
        const page = await recent(db, searchParams);
        return page ? reply(page) : reply({ error: 'invalid_input' }, 400);
      } catch {
        return reply({ error: 'recent_unavailable' }, 503);
      }
    }
    if (route === '/snapshot') {
      try {
        const found = await snapshot(db, searchParams);
        if (!found) return reply({ error: 'invalid_input' }, 400);
        return found.status === 404 ? reply({ error: 'snapshot_unavailable' }, 404) : reply(found.body);
      } catch {
        return reply({ error: 'snapshot_unavailable' }, 503);
      }
    }
    if (route !== '' && route !== '/') return reply({ error: 'not_found' }, 404);
    const filter = (searchParams.get('filter') ?? 'all').toLowerCase() as Filter;
    const limit = searchParams.get('limit') ?? '20';
    const rawCursor = searchParams.get('cursor');
    const cursor = rawCursor === null ? null : fromCursor(rawCursor, filter);
    if ([...searchParams.keys()].some((name) => !['filter', 'limit', 'cursor'].includes(name) || searchParams.getAll(name).length !== 1)
      || !filters.includes(filter) || !/^[1-9]\d?$/.test(limit) || Number(limit) > 50 || (rawCursor !== null && !cursor)) {
      return reply({ error: 'invalid_input' }, 400);
    }
    try {
      const page = await db.rpc<Page>('m7_feed', {
        p_direction: filter === 'all' ? null : filter,
        p_high: cursor?.high ?? null, p_hour: cursor?.hour ?? null, p_score: cursor?.score ?? null, p_id: cursor?.id ?? null,
        p_limit: Number(limit) + 1,
      });
      const rows = page.rows.slice(0, Number(limit));
      const last = rows.at(-1);
      return reply({
        events: await hydratedEvents(db, rows),
        nextCursor: last && page.rows.length > rows.length ? [filter, page.high, last.hour, last.score, last.id].join('.') : null,
        filter, scope: 'curated_solana_pools', freshness: 'last_24_hours',
      });
    } catch {
      return reply({ error: 'feed_unavailable' }, 503);
    }
  };
}
