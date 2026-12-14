import { databaseConfig, scannerDatabase } from '../_shared/scanner-db.ts';
import { feedHandler } from './service.ts';

Deno.serve(feedHandler(scannerDatabase(databaseConfig((name) => Deno.env.get(name)))));
