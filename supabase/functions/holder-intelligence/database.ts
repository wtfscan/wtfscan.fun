import { database, databaseRequest, type Metadata } from '../analysis/database.ts';
import { holderMethodology, type HolderResponse } from './metrics.ts';
import { portfolioMethodology, type Portfolio } from './portfolio.ts';

export function holderDatabase(config: { url: string; secret: string }, request = fetch) {
  const call = databaseRequest(config, request);
  const shared = database(config, request);
  return {
    read: (mint: string) => call<HolderResponse | null>('rpc/t48_read', { p_mint: mint }),
    claim: (mint: string, validation: boolean) => call<HolderResponse | { lease: string } | null>('rpc/t48a_claim',
      { p_mint: mint, p_validation: validation, p_methodology: holderMethodology }),
    reserve: (mint: string, lease: string, provider: 'coin' | 'helius') =>
      call<string>('rpc/t50_holder_reserve', { p_mint: mint, p_lease: lease, p_provider: provider }),
    noteRateLimit: shared.noteRateLimit,
    publish: (mint: string, lease: string, result: HolderResponse, diagnostics: unknown, final: boolean) =>
      call<boolean>('rpc/t48_finish', { p_mint: mint, p_lease: lease, p_result: result, p_diagnostics: diagnostics, p_final: final }),
    launch: (mint: string) => call<number | null>('rpc/t48_launch', { p_mint: mint }),
    metadata: shared.metadata,
    icons: async (mints: string[]) => {
      const query = new URLSearchParams({ mint: 'in.(' + mints.join(',') + ')', select: 'mint,data' });
      const rows = await call<{ mint: string; data: Metadata['data'] }[]>('token_metadata_cache?' + query);
      return new Map(rows.map(({ mint, data }) => [mint, data.imageUrl]));
    },
    wallets: shared.wallets,
    putWallet: shared.putWallet,
    portfolios: async (wallets: string[]) => {
      const query = new URLSearchParams({ select: 'wallet,portfolio', wallet: 'in.(' + wallets.join(',') + ')',
        expires_at: 'gt.' + new Date().toISOString() });
      const rows = await call<{ wallet: string; portfolio: Portfolio }[]>('holder_portfolios?' + query);
      return new Map(rows.filter(({ portfolio }) => portfolio.version === portfolioMethodology)
        .map(({ wallet, portfolio }) => [wallet, portfolio]));
    },
    savePortfolios: (portfolios: ReadonlyMap<string, Portfolio>) => call('rpc/t48_portfolio_write', {
      p_rows: [...portfolios].map(([wallet, portfolio]) => ({
        wallet, portfolio, expires_at: new Date((portfolio.observedAt + 3600) * 1000).toISOString(),
      })),
    }),
    swaps: (mint: string, from: number, to: number) =>
      call<{ minUsd: number; from: number; to: number; payload: unknown }[]>('rpc/t48_swaps',
        { p_mint: mint, p_from: from, p_to: to }),
  };
}
export type HolderDatabase = ReturnType<typeof holderDatabase>;
