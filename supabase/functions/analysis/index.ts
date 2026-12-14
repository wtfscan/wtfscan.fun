import { settings } from './service.ts';
import { database } from './database.ts';
import { validationHandler } from './validation.ts';

declare const EdgeRuntime: { waitUntil(task: Promise<unknown>): void };

const config = settings((key) => Deno.env.get(key));
Deno.serve(validationHandler(config, database(config), (task) => EdgeRuntime.waitUntil(task)));
