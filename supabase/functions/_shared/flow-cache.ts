import type { WalletReason } from './cohorts.ts';
import type { PageResult } from './coingecko.ts';

export interface TradeSnapshot {
  mint: string;
  /** Inclusive USD floor the rows were collected at; absent for unfiltered datasets. */
  minUsd?: number;
  from: number;
  to: number;
  expiresAt: number;
  page: PageResult;
}

export interface WalletProfile {
  wallet: string;
  checkedThrough: number;
  expiresAt: number;
  earliest: number | null;
  qualified: boolean;
  conclusive: boolean;
  baselineQualified: boolean;
  reason: WalletReason;
  shortfalls: string[];
}

export interface FlowCache {
  getSnapshot(mint: string, from: number, to: number, now: number): Promise<TradeSnapshot | undefined>;
  putSnapshot(snapshot: TradeSnapshot): Promise<void>;
  getWallet(wallet: string): Promise<WalletProfile | undefined>;
  getWallets?(wallets: string[], cutoff: number): Promise<Map<string, WalletProfile>>;
  putWallet(profile: WalletProfile): Promise<void>;
}

function putBounded<T>(map: Map<string, T>, key: string, value: T, limit: number) {
  map.delete(key);
  map.set(key, value);
  if (map.size > limit) map.delete(map.keys().next().value!);
}

export function memoryFlowCache(): FlowCache {
  const snapshots = new Map<string, TradeSnapshot>();
  const wallets = new Map<string, WalletProfile>();
  return {
    async getSnapshot(mint, from, to, now) {
      let best: TradeSnapshot | undefined;
      for (const snapshot of snapshots.values()) {
        if (snapshot.mint !== mint || snapshot.expiresAt <= now || snapshot.page.termination !== 'last_page'
          || snapshot.from > from || snapshot.to < to) continue;
        if (!best || snapshot.to - snapshot.from < best.to - best.from) best = snapshot;
      }
      return best;
    },
    async putSnapshot(snapshot) {
      putBounded(snapshots, [snapshot.mint, snapshot.from, snapshot.to].join(':'), snapshot, 100);
    },
    async getWallet(wallet) { return wallets.get(wallet); },
    async putWallet(profile) { putBounded(wallets, profile.wallet, profile, 2_000); },
  };
}
