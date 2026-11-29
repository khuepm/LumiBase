import type { Database } from '@lumibase/database';
import { createCloudflareRuntime, type RuntimeContext } from '@lumibase/runtime';
import { z } from 'zod';
import { createCloudflareSystemDb } from './cloudflare-system-db';
import type { Bindings } from './env';
import { databaseForRoute, databaseSeamEnabled, routeForSite } from './platform/database';
import { backgroundSeamContext } from './platform/request';

/**
 * Shared pieces of the Cloudflare Worker queue consumers (B10, B118).
 *
 * Every consumer builds its database and runtime outside a request, from the
 * Worker env, with the same provider set the Docker/Node workers in `serve.ts`
 * get. Workers-only: never import from the Node path.
 */

const id = z.string().min(1);

/** `AuthenticatedPrincipalRef` envelope shape (a reference, never capabilities). */
export const principalRefSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('user'), siteId: id, userId: id }),
  z.object({ type: z.literal('api_key'), siteId: id, apiKeyId: id }),
  z.object({ type: z.literal('dev'), siteId: id, roles: z.array(z.string()) }),
]);

const healthSchema = z.object({ id, jobName: z.literal('health_check'), data: z.object({ ts: z.number() }) });

/**
 * Ack the generic health probe and return the remaining messages. The probe
 * (`routes/health.ts`) targets the first configured queue binding, so any
 * consumer can receive it; it needs no database or job execution.
 */
export function ackHealthProbes<T extends Message<unknown>>(messages: readonly T[]): T[] {
  return messages.filter((message) => {
    if (!healthSchema.safeParse(message.body).success) return true;
    message.ack();
    return false;
  });
}

export interface WorkerQueueResources {
  /**
   * The batch-wide system db, as before. `null` when a database resolver is
   * registered: every message then gets its own db from {@link dbForSite}.
   */
  db: Database | null;
  /**
   * The db for a message's site. Without a resolver: the batch-wide db. With
   * one: the system db of the target the resolver names for `siteId`, guarded
   * for that site when the route asks for it. Rejects with
   * `DatabaseUnavailable` (the message is retried); never the runtime db.
   */
  dbForSite(siteId: string): Promise<Database>;
  runtime: RuntimeContext;
  /** String-typed env vars only (provider config); never Worker bindings. */
  workerEnv: Record<string, string | undefined>;
}

/**
 * Database (system role, B130), runtime and provider env for one batch. Throws
 * before any message is claimed when no database is configured, so Cloudflare
 * retries the batch.
 *
 * With a database resolver registered, no batch-wide db is opened: a message
 * is routed by the `siteId` it carries (`dbForSite`).
 */
export function openWorkerQueueResources(env: Bindings, label: string): WorkerQueueResources {
  const runtime = createCloudflareRuntime({ ...env });
  // LLM/decision configuration contains strings only; never cast Worker bindings to env strings.
  const workerEnv: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === 'string') workerEnv[key] = value;
  }

  if (databaseSeamEnabled()) {
    const ctx = backgroundSeamContext(runtime);
    const dbForSite = async (siteId: string): Promise<Database> => {
      const route = await routeForSite(ctx, siteId);
      return databaseForRoute(route, 'system', siteId, null);
    };
    return { db: null, dbForSite, runtime, workerEnv };
  }

  // System connection (B130): a batch can carry jobs of several sites, and the
  // workers claim and settle rows without a request scope.
  const system = createCloudflareSystemDb(env);
  if (!system.db) {
    throw new Error(`${label}: ${system.error}`);
  }
  const db = system.db;
  return { db, dbForSite: () => Promise.resolve(db), runtime, workerEnv };
}

/** A parsed queue job whose payload names its site. */
export interface SiteJob {
  id: string;
  jobName: string;
  data: { siteId: string };
}

/**
 * Drain messages through a registered queue handler. `register(db)` installs
 * the consumer with a db: once for the batch without a resolver (as before),
 * or before each message with the db of that message's site when a resolver
 * is registered (the Cloudflare queue provider keeps one handler per queue, so
 * re-registering replaces it; messages are handled one at a time).
 */
export async function drainSiteJobs(
  batch: MessageBatch<unknown>,
  messages: readonly Message<unknown>[],
  resources: WorkerQueueResources,
  register: (db: Database) => void,
  handle: (job: SiteJob) => Promise<void>,
  parse: (body: unknown) => SiteJob,
  tag: string,
): Promise<void> {
  if (resources.db) register(resources.db);
  for (const message of messages) {
    try {
      const job = parse(message.body);
      if (!resources.db) register(await resources.dbForSite(job.data.siteId));
      await handle(job);
      message.ack();
    } catch {
      // Never log bodies (flow input, chat message, item field values) or
      // provider credentials. Poison jobs exhaust bounded retries into the DLQ.
      console.error(`[${tag}] message failed`, { queue: batch.queue, messageId: message.id });
      message.retry({ delaySeconds: 30 });
    }
  }
}
