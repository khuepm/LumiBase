import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseResolver, DatabaseRoute, DatabaseTarget } from '@lumibase/contracts/platform';
import type { Database } from '@lumibase/database';
import type { Job, QueueProvider, RuntimeContext } from '@lumibase/runtime';
import { dbClientOf } from '../middleware/db';
import { AUDIT_LOG_QUEUE, getAuditLogQueue, setAuditLogQueue, writeAuditQueueJob, type AuditQueueJob } from '../modules/audit/worker';
import { routedBackgroundDatabase, runtimeBackgroundDatabase } from '../node-background';
import { closeDatabaseResolver, setDatabaseResolveTimeoutForTests } from '../platform/database';
import { registerPlatformSeams, resetPlatformSeamsForTests } from '../platform/registry';
import { CONTENT_INDEXING_QUEUE, registerContentIndexingWorker } from '../services/content-indexing-worker';

/**
 * Node background work (`serve.ts` via `node-background.ts`) and the database
 * resolver seam.
 *
 *  - Without a resolver: the one system db and the real queue are passed
 *    straight through, once, exactly as `serve.ts` did before.
 *  - With a resolver: sweeps run once per valid target (dedup, empty, throw,
 *    one failing target), queue jobs are routed by their `siteId`, and the
 *    runtime database is never asked for a connection.
 *
 * Every connection is a recording fake postgres.js client; nothing connects.
 * No Redis/BullMQ either: the queue is a fake that keeps the registered handlers.
 */

type Sql = ((strings: TemplateStringsArray, ...values: unknown[]) => PromiseLike<unknown>) & {
  label: string;
  statements: string[];
  unsafe: (text: string) => PromiseLike<unknown>;
  options: { parsers: Record<string, unknown>; serializers: Record<string, unknown> };
};

function fakeSql(label: string): Sql {
  const statements: string[] = [];
  const lazy = (text: string) => {
    let p: Promise<unknown> | undefined;
    const run = () => (p ??= Promise.resolve().then(() => {
      statements.push(text);
      return [];
    }));
    const q = { values: () => q, then: (a?: (v: unknown) => unknown, b?: (e: unknown) => unknown) => run().then(a, b) };
    return q;
  };
  const sql = ((strings: TemplateStringsArray) => lazy(strings.join('?'))) as unknown as Sql;
  sql.label = label;
  sql.statements = statements;
  sql.unsafe = (text: string) => lazy(text) as unknown as PromiseLike<unknown>;
  sql.options = { parsers: {}, serializers: {} };
  return sql;
}

function fakeTarget(id: string) {
  const app = fakeSql(`${id}-app`);
  const sys = fakeSql(`${id}-sys`);
  const target: DatabaseTarget = { id, connection: (role) => (role === 'system' ? sys : app), hasSystemConnection: () => true };
  return { target, app, sys };
}

/** A runtime whose own database counts every connection request. */
function fakeRuntime() {
  const calls = { connection: 0 };
  const runtime = {
    database: {
      getConnection: () => {
        calls.connection += 1;
        return fakeSql('runtime-app');
      },
      getSystemConnection: () => {
        calls.connection += 1;
        return fakeSql('runtime-sys');
      },
      hasSystemConnection: () => true,
    },
  } as unknown as RuntimeContext;
  return { runtime, calls };
}

/** A queue that keeps handlers instead of starting workers (no Redis). */
function fakeQueue() {
  const handlers = new Map<string, (job: Job<unknown>) => Promise<void>>();
  const queue: QueueProvider & { handlers: typeof handlers } = {
    handlers,
    enqueue: vi.fn(async () => 'job-id'),
    getStatus: vi.fn(async () => null),
    process: vi.fn(<T>(name: string, handler: (job: Job<T>) => Promise<void>) => {
      handlers.set(name, handler as (job: Job<unknown>) => Promise<void>);
    }),
  };
  const run = (name: string, data: unknown, id = 'j1') => {
    const handler = handlers.get(name);
    if (!handler) throw new Error(`no handler for ${name}`);
    return handler({ id, name: 'job', data, status: 'active' });
  };
  return { queue, run };
}

const labelOf = (db: Database) => (dbClientOf(db) as Sql).label;

let A: ReturnType<typeof fakeTarget>;
let B: ReturnType<typeof fakeTarget>;

beforeEach(() => {
  A = fakeTarget('target-a');
  B = fakeTarget('target-b');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  resetPlatformSeamsForTests();
  setDatabaseResolveTimeoutForTests();
  setAuditLogQueue(undefined);
  vi.restoreAllMocks();
});

function register(resolver: Partial<DatabaseResolver<RuntimeContext>>) {
  const resolve = vi.fn(async (_ctx: unknown, tenant: { siteId: string | null }): Promise<DatabaseRoute> => ({
    target: tenant.siteId === 'site-b' ? B.target : A.target,
    generation: 3,
    fencing: 'none',
  }));
  const full: DatabaseResolver<RuntimeContext> = { resolve, targets: async () => [A.target, B.target], ...resolver };
  registerPlatformSeams({ database: full });
  return { resolve };
}

// ── No resolver: unchanged ──────────────────────────────────────────────────

describe('without a resolver (unchanged behaviour)', () => {
  const runtimeDb = { marker: 'runtime-system-db' } as unknown as Database;

  it('sweep runs the work once on the runtime system db, and a rejection reaches the caller', async () => {
    const background = runtimeBackgroundDatabase(runtimeDb);
    const work = vi.fn(async (_db: Database) => {});
    await background.sweep(work);
    expect(work).toHaveBeenCalledTimes(1);
    expect(work.mock.calls[0]![0]).toBe(runtimeDb);
    await expect(background.sweep(async () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    expect(background.routed).toBe(false);
  });

  it('a consumer is registered once, at start, with the runtime db and the real queue', () => {
    const background = runtimeBackgroundDatabase(runtimeDb);
    const { queue } = fakeQueue();
    const handler = vi.fn(async () => {});
    const reg = vi.fn((db: Database, q: QueueProvider) => q.process('q1', handler));
    background.consumeSiteJobs(queue, 'q1', reg);
    background.consumeSweepJobs(queue, 'q2', (db, q) => q.process('q2', handler));
    expect(reg).toHaveBeenCalledTimes(1);
    expect(reg.mock.calls[0]![0]).toBe(runtimeDb);
    expect(reg.mock.calls[0]![1]).toBe(queue);
    // The handler itself is on the queue: no routing wrapper in between.
    expect(vi.mocked(queue.process).mock.calls.map((c) => [c[0], c[1]])).toEqual([['q1', handler], ['q2', handler]]);
  });
});

// ── Resolver registered: sweeps ─────────────────────────────────────────────

describe('with a resolver: cron sweeps run per target', () => {
  it('runs once per target, deduplicated by id, on each target system connection', async () => {
    register({ targets: async () => [A.target, A.target, B.target] });
    const { runtime, calls } = fakeRuntime();
    const seen: string[] = [];
    await routedBackgroundDatabase(runtime).sweep(async (db) => {
      seen.push(labelOf(db));
    });
    expect(seen).toEqual(['target-a-sys', 'target-b-sys']);
    expect(calls.connection).toBe(0);
  });

  it('skips malformed targets', async () => {
    register({ targets: async () => [{ id: 'broken' } as unknown as DatabaseTarget, B.target] });
    const { runtime } = fakeRuntime();
    const seen: string[] = [];
    await routedBackgroundDatabase(runtime).sweep(async (db) => {
      seen.push(labelOf(db));
    });
    expect(seen).toEqual(['target-b-sys']);
  });

  it('an empty list sweeps nothing, logs, and never falls back to the runtime db', async () => {
    register({ targets: async () => [] });
    const { runtime, calls } = fakeRuntime();
    const work = vi.fn(async () => {});
    await routedBackgroundDatabase(runtime).sweep(work);
    expect(work).not.toHaveBeenCalled();
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('listed no target'), expect.anything());
    expect(calls.connection).toBe(0);
  });

  it('a throwing targets() sweeps nothing, logs, and never falls back to the runtime db', async () => {
    register({ targets: () => Promise.reject(new Error('catalog down')) });
    const { runtime, calls } = fakeRuntime();
    const work = vi.fn(async () => {});
    await routedBackgroundDatabase(runtime).sweep(work);
    expect(work).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('database resolver failed'), expect.anything());
    expect(calls.connection).toBe(0);
  });

  it('a timing-out targets() sweeps nothing', async () => {
    setDatabaseResolveTimeoutForTests(10);
    register({ targets: () => new Promise<readonly DatabaseTarget[]>(() => {}) });
    const { runtime } = fakeRuntime();
    const work = vi.fn(async () => {});
    await routedBackgroundDatabase(runtime).sweep(work);
    expect(work).not.toHaveBeenCalled();
  });

  it('one failing target does not stop the others', async () => {
    register({});
    const { runtime } = fakeRuntime();
    const seen: string[] = [];
    await routedBackgroundDatabase(runtime).sweep(async (db) => {
      const label = labelOf(db);
      if (label === 'target-a-sys') throw new Error('target a is down');
      seen.push(label);
    });
    expect(seen).toEqual(['target-b-sys']);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('scheduled work failed on a database target'),
      expect.objectContaining({ target: 'target-a' }),
    );
  });
});

// ── Resolver registered: queue jobs ─────────────────────────────────────────

/** The audit-log consumer exactly as `serve.ts` registers it under a resolver. */
const routedAuditConsumer = (db: Database, queue: QueueProvider) => {
  queue.process<AuditQueueJob>(AUDIT_LOG_QUEUE, (job) => writeAuditQueueJob(db, job.data));
};
const auditJob = (siteId: string): AuditQueueJob => ({
  kind: 'audit',
  siteId,
  entry: { event: 'login_success', metadata: {} } as Extract<AuditQueueJob, { kind: 'audit' }>['entry'],
});

describe('with a resolver: queue jobs are routed by their siteId', () => {
  it('audit-log: each job is written on the system connection of its own site target', async () => {
    const { resolve } = register({});
    const { runtime, calls } = fakeRuntime();
    const { queue, run } = fakeQueue();
    routedBackgroundDatabase(runtime).consumeSiteJobs(queue, AUDIT_LOG_QUEUE, routedAuditConsumer);

    await run(AUDIT_LOG_QUEUE, auditJob('site-a'), 'j1');
    await run(AUDIT_LOG_QUEUE, auditJob('site-b'), 'j2');

    expect(A.sys.statements).toHaveLength(1);
    expect(A.sys.statements[0]).toMatch(/insert into "lumibase_audit_log"/i);
    expect(B.sys.statements).toHaveLength(1);
    expect(B.sys.statements[0]).toMatch(/insert into "lumibase_audit_log"/i);
    expect(A.app.statements).toEqual([]);
    expect(resolve.mock.calls.map((c) => c[1])).toEqual([
      { siteId: 'site-a', organizationId: null },
      { siteId: 'site-b', organizationId: null },
    ]);
    expect(calls.connection).toBe(0);
    // Workers parity: the shared audit queue is not wired, so AuditLogger
    // writes synchronously on the (routed) db it is given.
    expect(getAuditLogQueue()).toBeUndefined();
  });

  it('a routing failure fails the job (the queue retries it) and never falls back', async () => {
    register({ resolve: () => Promise.reject(new Error('catalog down')) });
    const { runtime, calls } = fakeRuntime();
    const { queue, run } = fakeQueue();
    routedBackgroundDatabase(runtime).consumeSiteJobs(queue, AUDIT_LOG_QUEUE, routedAuditConsumer);

    await expect(run(AUDIT_LOG_QUEUE, auditJob('site-a'))).rejects.toMatchObject({ code: 'DATABASE_UNAVAILABLE' });
    expect(A.sys.statements).toEqual([]);
    expect(B.sys.statements).toEqual([]);
    expect(calls.connection).toBe(0);
  });

  it('a job without a siteId is refused, without asking the resolver', async () => {
    const { resolve } = register({});
    const { runtime, calls } = fakeRuntime();
    const { queue, run } = fakeQueue();
    routedBackgroundDatabase(runtime).consumeSiteJobs(queue, AUDIT_LOG_QUEUE, routedAuditConsumer);

    await expect(run(AUDIT_LOG_QUEUE, { kind: 'audit', entry: {} })).rejects.toThrow(/no siteId/);
    expect(resolve).not.toHaveBeenCalled();
    expect(calls.connection).toBe(0);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('has no siteId'),
      { queue: AUDIT_LOG_QUEUE, jobId: 'j1' },
    );
  });

  it('the handler re-enqueues through the real queue', async () => {
    register({});
    const { runtime } = fakeRuntime();
    const { queue, run } = fakeQueue();
    routedBackgroundDatabase(runtime).consumeSiteJobs(queue, 'q1', (_db, q) => {
      q.process('q1', async () => {
        await q.enqueue('q1', 'again', { siteId: 'site-a' });
      });
    });
    await run('q1', { siteId: 'site-a' });
    expect(queue.enqueue).toHaveBeenCalledWith('q1', 'again', { siteId: 'site-a' }, undefined);
  });

  it('a consumer that installs nothing (no search provider) is not registered, as without a resolver', () => {
    register({});
    const { runtime } = fakeRuntime();
    const { queue } = fakeQueue();
    routedBackgroundDatabase(runtime).consumeSiteJobs(queue, CONTENT_INDEXING_QUEUE, (db, q) => {
      registerContentIndexingWorker({ db, queue: q });
    });
    expect(queue.process).not.toHaveBeenCalled();
  });

  it('a site-less job (consumeSweepJobs) runs once per target', async () => {
    register({});
    const { runtime, calls } = fakeRuntime();
    const { queue, run } = fakeQueue();
    const seen: string[] = [];
    routedBackgroundDatabase(runtime).consumeSweepJobs(queue, 'tick', (db, q) => {
      q.process('tick', async () => {
        seen.push(labelOf(db));
      });
    });
    await run('tick', {});
    expect(seen).toEqual(['target-a-sys', 'target-b-sys']);
    expect(calls.connection).toBe(0);
  });

  it('a site-less job rejects (so the queue retries it) when targets() throws', async () => {
    register({ targets: async () => Promise.reject(new Error('catalog down')) });
    const { runtime } = fakeRuntime();
    const { queue, run } = fakeQueue();
    const handler = vi.fn(async () => undefined);
    routedBackgroundDatabase(runtime).consumeSweepJobs(queue, 'tick', (_db, q) => q.process('tick', handler));
    await expect(run('tick', {})).rejects.toMatchObject({ name: 'SweepIncomplete' });
    expect(handler).not.toHaveBeenCalled();
  });

  it('a site-less job still runs on the other targets when one fails, then rejects', async () => {
    register({});
    const { runtime } = fakeRuntime();
    const { queue, run } = fakeQueue();
    const seen: string[] = [];
    let current = '';
    routedBackgroundDatabase(runtime).consumeSweepJobs(queue, 'tick', (db, q) => {
      q.process('tick', async () => {
        current = labelOf(db);
        seen.push(current);
        if (current === 'target-a-sys') throw new Error('publish failed');
      });
    });
    await expect(run('tick', {})).rejects.toMatchObject({ name: 'SweepIncomplete', failedTargets: ['target-a'] });
    expect(seen).toEqual(['target-a-sys', 'target-b-sys']);
  });

  it('a site-less job rejects when targets() lists a malformed target, after running the valid ones', async () => {
    register({ targets: async () => [A.target, { id: 'broken' } as unknown as DatabaseTarget] });
    const { runtime } = fakeRuntime();
    const { queue, run } = fakeQueue();
    const handler = vi.fn(async () => undefined);
    routedBackgroundDatabase(runtime).consumeSweepJobs(queue, 'tick', (_db, q) => q.process('tick', handler));
    await expect(run('tick', {})).rejects.toMatchObject({ name: 'SweepIncomplete' });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('a site-less job resolves when every target succeeds', async () => {
    register({});
    const { runtime } = fakeRuntime();
    const { queue, run } = fakeQueue();
    const handler = vi.fn(async () => undefined);
    routedBackgroundDatabase(runtime).consumeSweepJobs(queue, 'tick', (_db, q) => q.process('tick', handler));
    await expect(run('tick', {})).resolves.toBeUndefined();
    expect(handler).toHaveBeenCalledTimes(2);
  });

  it('the cron sweep keeps absorbing failures (unchanged)', async () => {
    register({ targets: async () => Promise.reject(new Error('catalog down')) });
    const { runtime } = fakeRuntime();
    await expect(routedBackgroundDatabase(runtime).sweep(async () => undefined)).resolves.toBeUndefined();
  });

  it('the cron sweep keeps absorbing a failing target (unchanged)', async () => {
    register({});
    const { runtime } = fakeRuntime();
    const seen: string[] = [];
    await expect(
      routedBackgroundDatabase(runtime).sweep(async (db) => {
        seen.push(labelOf(db));
        throw new Error('tick failed');
      }),
    ).resolves.toBeUndefined();
    expect(seen).toEqual(['target-a-sys', 'target-b-sys']);
  });
});

describe('resolver close on shutdown', () => {
  it('calls DatabaseResolver.close once, and logs instead of throwing when it fails', async () => {
    const close = vi.fn(async () => {
      throw new Error('pool already ended');
    });
    register({ close });
    await expect(closeDatabaseResolver()).resolves.toBeUndefined();
    expect(close).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('close failed'), expect.anything());
  });

  it('is a no-op without a resolver', async () => {
    await expect(closeDatabaseResolver()).resolves.toBeUndefined();
  });

  it('refuses a close that is not a function at registration', () => {
    expect(() =>
      registerPlatformSeams({
        database: { resolve: async () => ({ target: A.target, generation: null, fencing: 'none' }), targets: async () => [], close: 1 } as never,
      }),
    ).toThrow(/close must be a function/);
  });
});
