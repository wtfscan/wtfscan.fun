import { attrs, fields } from './coingecko.ts';
import { timestamp } from './trades.ts';

/**
 * TASK-046 persistent swap-history cache. A segment proves that every indexed swap of at least `minUsd` inside the
 * inclusive whole-second bounds [from, to] was returned by the provider. A segment never proves anything below its own
 * threshold, so a $250 segment is never $10 coverage. Rows keep the provider's id, so identity, direction, timestamp and
 * wallet attribution are exact.
 */
export type Segment = { minUsd: number; from: number; to: number; rows: unknown[] };
export interface SwapStore {
  read(mint: string, from: number, to: number): Promise<Segment[]>;
  write(mint: string, segments: Segment[], provenance: Record<string, unknown>): Promise<void>;
}

const keys = ['block_number', 'block_timestamp', 'tx_hash', 'tx_from_address', 'pool_address', 'pool_dex', 'kind',
  'from_token_address', 'to_token_address', 'from_token_amount', 'to_token_amount', 'volume_in_usd'] as const;
const numeric = new Set(['from_token_amount', 'to_token_amount', 'volume_in_usd']);

/**
 * The fields the analysis reads, in a fixed order, with numeric strings in their shortest exact form. Applied to every
 * fetched row when a store is used, so a cached and a freshly fetched copy of one swap are byte-identical.
 */
export function canonicalRow(row: unknown) {
  const source = attrs(row);
  const attributes: Record<string, unknown> = {};
  for (const key of keys) {
    let value = source[key] ?? null;
    if (numeric.has(key) && typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) value = String(Number(value));
    if (key === 'block_timestamp' && typeof value === 'string') {
      const time = timestamp(value);
      if (time !== null && Number.isInteger(time)) value = isoSecond(time);
    }
    attributes[key] = value;
  }
  return { id: fields(row).id ?? null, attributes };
}
const isoSecond = (time: number) => new Date(time * 1000).toISOString().replace('.000Z', 'Z');

/** Compact segment payload: a string dictionary and one tuple per swap. Ids derivable from block and hash keep only the suffix. */
export function encodeRows(rows: unknown[]) {
  const dictionary: string[] = [];
  const index = new Map<string, number>();
  const ref = (value: unknown) => {
    if (value === null || value === undefined) return -1;
    if (typeof value !== 'string') return [value];
    let at = index.get(value);
    if (at === undefined) { at = dictionary.push(value) - 1; index.set(value, at); }
    return at;
  };
  const tuples = rows.map((row) => {
    const { id, attributes: a } = canonicalRow(row);
    const prefix = 'solana_' + a.block_number + '_' + a.tx_hash + '_';
    const time = typeof a.block_timestamp === 'string' ? timestamp(a.block_timestamp) : null;
    return [
      typeof id === 'string' && typeof a.tx_hash === 'string' && id.startsWith(prefix) ? id.slice(prefix.length) : id === null ? null : '!' + id,
      a.block_number, time !== null && Number.isInteger(time) && a.block_timestamp === isoSecond(time) ? time : a.block_timestamp,
      a.tx_hash, ref(a.tx_from_address), ref(a.pool_address), ref(a.pool_dex), ref(a.kind),
      ref(a.from_token_address), ref(a.to_token_address), a.from_token_amount, a.to_token_amount, a.volume_in_usd,
    ];
  });
  return { v: 1, d: dictionary, r: tuples };
}

export function decodeRows(payload: unknown): unknown[] {
  const { v, d, r } = fields(payload);
  if (v !== 1 || !Array.isArray(d) || !Array.isArray(r)) throw new Error('swap_cache_format');
  const deref = (value: unknown) => Array.isArray(value) ? value[0] : value === -1 ? null : d[value as number] ?? null;
  return r.map((tuple: unknown[]) => {
    const [suffix, block, time, hash, wallet, pool, dex, kind, from, to, fromAmount, toAmount, usd] = tuple;
    const id = suffix === null ? null : String(suffix).startsWith('!') ? String(suffix).slice(1) : 'solana_' + block + '_' + hash + '_' + suffix;
    const values = [block, typeof time === 'number' ? isoSecond(time) : time, hash, deref(wallet), deref(pool), deref(dex), deref(kind),
      deref(from), deref(to), fromAmount, toAmount, usd];
    return { id, attributes: Object.fromEntries(keys.map((key, at) => [key, values[at] ?? null])) };
  });
}

/** Rows of the union of segments with threshold at most `min` covering [from, to] entirely, or undefined. */
export function covering(segments: readonly Segment[], from: number, to: number, min: number) {
  const usable = segments.filter((segment) => segment.minUsd <= min && segment.to >= from && segment.from <= to)
    .sort((a, b) => a.from - b.from);
  let reached = from - 1;
  for (const segment of usable) {
    if (segment.from > reached + 1) break;
    reached = Math.max(reached, segment.to);
  }
  if (reached < to) return undefined;
  const rows = new Map<string, unknown>();
  const anonymous: unknown[] = [];
  for (const segment of usable) {
    for (const row of segment.rows) {
      const time = timestamp(attrs(row).block_timestamp);
      if (time === null || time < from || time > to) continue;
      const usd = Number(attrs(row).volume_in_usd);
      if (attrs(row).volume_in_usd !== null && Number.isFinite(usd) && usd < min) continue;
      const id = fields(row).id;
      if (typeof id === 'string') rows.set(id, row); else anonymous.push(row);
    }
  }
  return [...rows.values(), ...anonymous];
}

/** Splits segments into chunks of at most `limit` rows at whole-second boundaries, so each chunk is itself exact. */
export function chunkSegments(segments: readonly Segment[], limit = 4_000): Segment[] {
  const chunks: Segment[] = [];
  for (const segment of segments) {
    const rows = [...segment.rows].map((row) => ({ row, time: timestamp(attrs(row).block_timestamp)! }))
      .sort((a, b) => a.time - b.time);
    let start = segment.from, part: unknown[] = [];
    for (let index = 0; index < rows.length; index++) {
      part.push(rows[index].row);
      const next = rows[index + 1];
      if (part.length >= limit && next && next.time > rows[index].time) {
        chunks.push({ minUsd: segment.minUsd, from: start, to: rows[index].time, rows: part });
        start = rows[index].time + 1;
        part = [];
      }
    }
    chunks.push({ minUsd: segment.minUsd, from: start, to: segment.to, rows: part });
  }
  return chunks;
}

/** Persistent store over the service database. Unreadable segments are skipped (a miss), never treated as empty history. */
export function databaseStore(db: {
  swapRead(mint: string, from: number, to: number): Promise<Array<{ minUsd: number; from: number; to: number; payload: unknown }>>;
  swapWrite(mint: string, segment: { minUsd: number; from: number; to: number; rows: number; payload: unknown }, provenance: unknown): Promise<string>;
}, stats = { readSegments: 0, readRows: 0, written: 0, writtenRows: 0, writtenBytes: 0, skipped: 0, failed: 0 }) {
  const store: SwapStore & { stats: typeof stats } = {
    stats,
    async read(mint, from, to) {
      const found = await db.swapRead(mint, from, to);
      return found.flatMap((segment) => {
        try {
          const rows = decodeRows(segment.payload);
          stats.readSegments++;
          stats.readRows += rows.length;
          return [{ minUsd: Number(segment.minUsd), from: Number(segment.from), to: Number(segment.to), rows }];
        } catch { return []; }
      });
    },
    async write(mint, segments, provenance) {
      for (const chunk of chunkSegments(segments)) {
        if (chunk.from > chunk.to) continue;
        const payload = encodeRows(chunk.rows);
        try {
          const outcome = await db.swapWrite(mint, { minUsd: chunk.minUsd, from: chunk.from, to: chunk.to, rows: chunk.rows.length, payload }, provenance);
          if (outcome === 'ok') { stats.written++; stats.writtenRows += chunk.rows.length; stats.writtenBytes += JSON.stringify(payload).length; }
          else stats.skipped++;
        } catch { stats.failed++; }
      }
    },
  };
  return store;
}
