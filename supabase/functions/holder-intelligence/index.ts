import { settings } from '../analysis/service.ts';
import { holderDatabase } from './database.ts';
import { handler } from './service.ts';

declare const EdgeRuntime: { waitUntil(task: Promise<unknown>): void };

const config = settings((key) => Deno.env.get(key));
const flag = Deno.env.get('WTFSCAN_HOLDER_MODE');
const mode = config.daily === 0 ? 'disabled' : flag === 'public' || flag === 'disabled' ? flag : 'validation';
Deno.serve(handler({ ...config, helius: Deno.env.get('HELIUS_API_KEY') ?? '', mode },
  holderDatabase(config), (task) => EdgeRuntime.waitUntil(task)));
