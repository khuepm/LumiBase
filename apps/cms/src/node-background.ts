import { formatSafeError } from '@lumibase/contracts/utils';
import type { Database } from '@lumibase/database';
import type { Job, QueueProvider, RuntimeContext } from '@lumibase/runtime';
import { forEachSweepTarget, siteJobDatabase } from './platform/database';
import { backgroundSeamContext } from './platform/request';

/**
 * Where the Node entry's background work (`serve.ts`: cron sweeps, queue
 * consumers) gets its database — the Node counterpart of what the Workers
 * entry does in `cloudflare.ts` (sweeps) and `cloudflare-queue-common.ts`
 * (queue consumers).
 *
 *  - No database resolver: one system db (the runtime's system connection),
 *    passed straight through. A sweep runs once on it and a consumer is
 *    registered once with it — exactly what `serve.ts` did before.
 *  - Resolver registered: a sweep runs once per valid target `targets()` lists
 *    (`forEachSweepTarget`), and each queue job is routed by the `siteId` it
 *    carries (`siteJobDatabase`). Nothing here reaches the runtime database.
 *
 * Connections: this module never opens one. A target's db is a drizzle wrapper
 * around the client `DatabaseTarget.connection()` returns, which the resolver
 * owns (and releases in `DatabaseResolver.close`, called on shutdown).
 */

/** Installs a consumer (`queue.process(...)`) whose work runs on `db`. */
export type RegisterOnDb = (db: Database, queue: QueueProvider) => void;

export interface NodeBackgroundDatabase {
  /** `true` when a database resolver is registered. */
  readonly routed: boolean;
  /**
   * Run scheduled work. Unrouted: once on the runtime system db; a rejection
   * reaches the caller, as before. Routed: once per target; a failing target
   * is logged and does not stop the others, and no target means no run.
   */
  sweep(work: (db: Database) => Promise<void>): Promise<void>;
  /**
   * Consume `queueName` with a consumer `register` installs. Unrouted: calls
   * `register` once with the runtime system db and `queue`. Routed: one
   * consumer on `queue` that resolves each job's db from its `siteId` and runs
   * the handler `register` installs for that db; a routing failure or a job
   * without a `siteId` fails the job (the queue retries it).
   */
  consumeSiteJobs(queue: QueueProvider, queueName: string, register: RegisterOnDb): void;
  /**
   * For jobs that carry no site (a "run the sweep now" job). Unrouted: as
   * `consumeSiteJobs`. Routed: each job runs the installed handler once per
   * target, like a sweep; every available target is visited, then the job
   * rejects (and the queue retries it) when `targets()` failed or listed a
   * malformed target, or the handler failed on any target.
   */
  consumeSweepJobs(queue: QueueProvider, queueName: string, register: RegisterOnDb): void;
}

/** Background work on one database, exactly as before the seam existed. */
export function runtimeBackgroundDatabase(db: Database): NodeBackgroundDatabase {
  return {
    routed: false,
    sweep: (work) => work(db),
    consumeSiteJobs: (queue, _queueName, register) => register(db, queue),
    consumeSweepJobs: (queue, _queueName, register) => register(db, queue),
  };
}

type Handler = (job: Job<unknown>) => Promise<void>;

/**
 * The handler `register` installs for `queueName` when given `db`, captured
 * instead of registered: `process` records it, `enqueue` / `getStatus` /
 * `supportsQueue` go to the real queue (handlers re-enqueue follow-ups).
 * Returns `null` when `register` installs nothing (a missing provider).
 */
function captureHandler(
  db: Database,
  queue: QueueProvider,
  queueName: string,
  register: RegisterOnDb,
): Handler | null {
  let handler: Handler | null = null;
  const capture: QueueProvider = {
    enqueue: (name, jobName, data, options) => queue.enqueue(name, jobName, data, options),
    getStatus: (name, jobId) => queue.getStatus(name, jobId),
    process: <T>(name: string, installed: (job: Job<T>) => Promise<void>) => {
      if (name !== queueName) {
        throw new Error(`routed consumer for ${queueName} tried to register a consumer for ${name}`);
      }
      handler = installed as Handler;
    },
  };
  const supportsQueue = queue.supportsQueue?.bind(queue);
  if (supportsQueue) capture.supportsQueue = supportsQueue;
  register(db, capture);
  return handler;
}

/**
 * A db that throws on any use. Given to `register` once at start to learn
 * whether it installs a consumer at all, without a target or a connection.
 */
const PROBE_DB = new Proxy(
  {},
  {
    get() {
      throw new Error('a consumer used its db while registering');
    },
  },
) as Database;

/** The site a queue job is for: its `data.siteId`, when that is a non-empty string. */
export function jobSiteId(data: unknown): string | null {
  if (!data || typeof data !== 'object') return null;
  const siteId = (data as { siteId?: unknown }).siteId;
  return typeof siteId === 'string' && siteId.length > 0 ? siteId : null;
}

/**
 * Background work routed by the registered database resolver. Never touches
 * the runtime database.
 */
export function routedBackgroundDatabase(runtime: RuntimeContext): NodeBackgroundDatabase {
  const ctx = () => backgroundSeamContext(runtime);

  // Whether `register` installs a consumer at all (it installs none when a
  // provider it needs is missing, e.g. no search for content indexing): then
  // nothing is registered, exactly as without a resolver. A `register` that
  // uses its db while registering cannot be probed; it is registered, and each
  // job surfaces whatever it does on the routed db.
  const installs = (queue: QueueProvider, queueName: string, register: RegisterOnDb): boolean => {
    try {
      return captureHandler(PROBE_DB, queue, queueName, register) !== null;
    } catch {
      return true;
    }
  };

  const handlerOn = (db: Database, queue: QueueProvider, queueName: string, register: RegisterOnDb): Handler => {
    const handler = captureHandler(db, queue, queueName, register);
    if (!handler) throw new Error(`no consumer for ${queueName}`);
    return handler;
  };

  return {
    routed: true,
    sweep: (work) => forEachSweepTarget(ctx(), (db) => work(db)),

    consumeSiteJobs(queue, queueName, register) {
      if (!installs(queue, queueName, register)) return;
      queue.process<unknown>(queueName, async (job) => {
        const siteId = jobSiteId(job.data);
        if (!siteId) {
          // Never log the body. The job fails and the queue retries it until
          // its attempts run out: it cannot be routed, and it is never run on
          // the runtime database.
          console.error('[lumibase-cms] queue job has no siteId; refused (a database resolver is registered)', {
            queue: queueName,
            jobId: job.id,
          });
          throw new Error(`${queueName} job ${job.id} has no siteId to route by`);
        }
        let db: Database;
        try {
          db = await siteJobDatabase(ctx(), siteId);
        } catch (err) {
          console.error('[lumibase-cms] queue job not routed; it will be retried', {
            queue: queueName,
            jobId: job.id,
            err: formatSafeError(err),
          });
          throw err;
        }
        await handlerOn(db, queue, queueName, register)(job);
      });
    },

    consumeSweepJobs(queue, queueName, register) {
      if (!installs(queue, queueName, register)) return;
      // Unlike the cron, a failure must reach the queue so the job is
      // retried: every available target is still visited, then the job
      // rejects when `targets()` failed or any target failed.
      queue.process<unknown>(queueName, async (job) => {
        await forEachSweepTarget(ctx(), (db) => handlerOn(db, queue, queueName, register)(job), {
          failOnError: true,
        });
      });
    },
  };
}
