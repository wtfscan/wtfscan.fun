export const coinGeckoCredit = 'Powered by CoinGecko API';
export const coinGeckoApiUrl = 'https://www.coingecko.com/en/api/';
export const holderSolanaCredit = 'Solana evidence via Helius';

export function DataAttribution() {
  return <a className="provider-credit" href={coinGeckoApiUrl} target="_blank" rel="noreferrer">{coinGeckoCredit}</a>;
}
