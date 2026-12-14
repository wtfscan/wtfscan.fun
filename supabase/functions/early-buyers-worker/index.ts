import { databaseConfig, scannerDatabase } from '../_shared/scanner-db.ts';
import { workerHandler } from './service.ts';

const env = (name: string) => Deno.env.get(name);
Deno.serve(workerHandler({
  key: env('HELIUS_API_KEY') ?? '',
  coin: env('COINGECKO_API_KEY') ?? '',
  token: env('WTFSCAN_EARLY_BUYERS_TOKEN') ?? '',
}, scannerDatabase(databaseConfig(env))));
