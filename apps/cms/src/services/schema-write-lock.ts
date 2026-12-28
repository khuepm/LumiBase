import { sql, type SQL } from 'drizzle-orm';
import type { Database } from '@lumibase/database';
import type { CacheProvider, QueueProvider } from '@lumibase/runtime';

/**
 * The per-site schema write lock (#1366).
 *
 * A backend template install re-checks the target schema fingerprint and then
 * writes collections, fields and relations in one transaction. It holds this
 * lock EXCLUSIVELY for that transaction; every ordinary `SchemaService` write
 * holds it SHARED for its own. So:
 *
 * - schema writes still run concurrently with each other (shared + shared);
 * - a schema write never commits inside an install's window: it waits for the
 *   install to commit or roll back, then sees the committed result;
 * - an install waits for in-flight schema writes, then fingerprints a schema
 *   no one else can change until it commits.
 *
 * The key is the installer's original one (`backend-template-install:<site>`,
 * hashed with `hashtext`), so a mixed-version rollout still serialises.
 * Transaction-scoped: released at commit or rollback.
 */
export const schemaWriteLockKey = (siteId: string): string => `backend-template-install:${siteId}`;

export function schemaWriteLockSql(siteId: string, mode: 'exclusive' | 'shared'): SQL {
  const key = schemaWriteLockKey(siteId);
  return mode === 'exclusive'
    ? sql`SELECT pg_advisory_xact_lock(hashtext(${key}))`
    : sql`SELECT pg_advisory_xact_lock_shared(hashtext(${key}))`;
}

type TxCapable = Database & {
  transaction?: <R>(callback: (tx: Database) => Promise<R>) => Promise<R>;
  execute?: (query: SQL) => Promise<unknown>;
};

/** Whether `db` can run a transaction and take an advisory lock (the D1/mock adapters may not). */
export function canTakeSchemaWriteLock(db: Database): boolean {
  try {
    const candidate = db as TxCapable;
    return typeof candidate.transaction === 'function' && typeof candidate.execute === 'function';
  } catch {
    // A stand-in whose every property throws (unit fakes) cannot lock either.
    return false;
  }
}

/**
 * Outward effects of a write that runs inside the lock's transaction.
 *
 * Cache invalidations (`delete`, `invalidateByTag`, `increment` of a version
 * counter) run as they always did AND again once the transaction ends, so a
 * reader that refilled the cache from the pre-commit state in between (or a
 * write that rolled back) cannot leave a stale entry behind. Queue nudges wait
 * for the commit: a dispatcher woken earlier would not see the outbox row yet.
 */
export class DeferredSchemaEffects {
  private readonly invalidations: Array<() => Promise<unknown>> = [];
  private readonly nudges: Array<() => Promise<unknown>> = [];

  readonly cache: CacheProvider | undefined;
  readonly queue: QueueProvider | undefined;

  constructor(cache: CacheProvider | undefined, queue: QueueProvider | undefined) {
    this.cache = cache ? this.wrapCache(cache) : undefined;
    this.queue = queue ? this.wrapQueue(queue) : undefined;
  }

  private wrapCache(cache: CacheProvider): CacheProvider {
    const invalidations = this.invalidations;
    return new Proxy(cache, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target) as unknown;
        if (typeof value !== 'function') return value;
        const fn = value as (...args: unknown[]) => unknown;
        if (prop === 'delete' || prop === 'invalidateByTag' || prop === 'increment') {
          return (...args: unknown[]) => {
            invalidations.push(async () => fn.apply(target, args));
            return fn.apply(target, args);
          };
        }
        return fn.bind(target);
      },
    });
  }

  private wrapQueue(queue: QueueProvider): QueueProvider {
    const nudges = this.nudges;
    return new Proxy(queue, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target) as unknown;
        if (typeof value !== 'function') return value;
        const fn = value as (...args: unknown[]) => unknown;
        if (prop === 'enqueue') {
          return (...args: unknown[]) => {
            nudges.push(async () => fn.apply(target, args));
            return Promise.resolve('');
          };
        }
        return fn.bind(target);
      },
    });
  }

  /** After the transaction: replay invalidations always, nudges only on commit. Never throws. */
  async settle(committed: boolean): Promise<void> {
    const work = committed ? [...this.invalidations, ...this.nudges] : this.invalidations;
    for (const run of work) {
      try {
        await run();
      } catch {
        // best-effort, like the effects themselves
      }
    }
  }
}
