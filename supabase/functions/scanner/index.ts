import { databaseConfig, scannerDatabase } from '../_shared/scanner-db.ts';
import { scannerHandler, scannerSettings } from './service.ts';

declare const EdgeRuntime: { waitUntil(task: Promise<unknown>): void };

const env = (name: string) => Deno.env.get(name);
Deno.serve(scannerHandler(scannerSettings(env), scannerDatabase(databaseConfig(env)), fetch, (task) => EdgeRuntime.waitUntil(task)));
