import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { schema, type Database } from '@lumibase/database';
import type { QueueProvider, RuntimeContext } from '@lumibase/runtime';
import { drizzle } from 'drizzle-orm/postgres-js';
import { sql } from 'drizzle-orm';
import { isDatabaseUnavailableError } from '../../middleware/db-routing';
import { AGENT_RUNS_QUEUE, processAgentRunJob, registerAgentRunWorker } from '../../services/agent-run-worker';
import { CONTENT_INDEXING_QUEUE, registerContentIndexingWorker } from '../../services/content-indexing-worker';
import { REVALIDATION_DISPATCH_QUEUE, registerRevalidationWorker } from '../../services/content-invalidation';
import { ENVELOPE_MIGRATION_QUEUE, registerEnvelopeMigrationWorker } from '../../services/envelope-migration-worker';
import { FLOW_EVENTS_QUEUE, registerFlowEventWorker } from '../../services/flow-dispatch';
import { FLOW_RUNS_QUEUE, registerFlowRunsWorker } from '../../services/flow-run-service';
import { attachSiteDatabases, backgroundSiteDb, jobDbFor } from '../database';
import { registerPlatformSeams, resetPlatformSeamsForTests } from '../registry';
import { recordingDatabase, statementsOn, type RecordingDatabase, type Statement } from './fixtures/recording-sql';

/**
 * Per-site database on the queue path (#1110), for the six consumers both
 * runtimes run. Instrumented fake databases: the assertions are about where
 * statements were sent, not about what a real Postgres would answer.
 */

type Handler = (job: { id: string; name: string; data: unknown }) => Promise<void>;

function fakeQueue() {
  const handlers = new Map<string, Handler>();
  const queue = {
    process: (name: string, handler: Handler) => void handlers.set(name, handler),
    enqueue: async () => 'job-1',
  } as unknown as QueueProvider;
  return { queue, handlers };
}

const runtime = { cache: undefined } as unknown as RuntimeContext;
const dbOver = (client: unknown) => drizzle(client as never, { schema }) as unknown as Database;

describe('database resolver seam — queue consumers', () => {
  let log: Statement[];
  let main: RecordingDatabase;
  let dbA: RecordingDatabase;
  let dbB: RecordingDatabase;
  let defaultDb: Database;

  beforeEach(() => {
    resetPlatformSeamsForTests();
    log = [];
    main = recordingDatabase(log, 'default', { system: true });
    dbA = recordingDatabase(log, 'db-a', { system: true });
    dbB = recordingDatabase(log, 'db-b', { system: true });
    defaultDb = dbOver(main.system);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    resetPlatformSeamsForTests();
    vi.restoreAllMocks();
  });

  const routeTwoSites = () =>
    registerPlatformSeams({
      database: {
        resolve: (_ctx, tenant) =>
          tenant.siteId === 'site-a' ? dbA : tenant.siteId === 'site-b' ? dbB : 'default',
      },
    });
  const failEverySite = () =>
    registerPlatformSeams({
      database: {
        resolve: () => {
          throw new Error('lookup down');
        },
      },
    });

  describe('backgroundSiteDb', () => {
    it('nothing registered: the very db the consumer was given, for every site', async () => {
      const dbForSite = backgroundSiteDb({ db: defaultDb, runtime });
      expect(await dbForSite('site-a')).toBe(defaultDb);
      expect(await dbForSite('site-b')).toBe(defaultDb);
      expect(log).toHaveLength(0);
    });

    it('routes each site to the system connection of its own database', async () => {
      routeTwoSites();
      const dbForSite = backgroundSiteDb({ db: defaultDb, runtime });
      await (await dbForSite('site-a')).execute(sql`select 'a'`);
      await (await dbForSite('site-b')).execute(sql`select 'b'`);
      await (await dbForSite('site-c')).execute(sql`select 'c'`);
      expect(statementsOn(log, 'db-a')).toMatchObject([{ role: 'system', text: "select 'a'" }]);
      expect(statementsOn(log, 'db-b')).toMatchObject([{ role: 'system', text: "select 'b'" }]);
      expect(statementsOn(log, 'default')).toMatchObject([{ role: 'system', text: "select 'c'" }]);
      expect(await dbForSite('site-c')).toBe(defaultDb);
    });

    it('builds one db per handle object and holds no connection of its own', async () => {
      routeTwoSites();
      const dbForSite = backgroundSiteDb({ db: defaultDb, runtime });
      expect(await dbForSite('site-a')).toBe(await dbForSite('site-a'));
      expect(await backgroundSiteDb({ db: defaultDb, runtime })('site-a')).toBe(await dbForSite('site-a'));
      expect(dbA.connectionRequests).toBe(1);

      // A fresh handle (what a Workers resolver returns per invocation) gets a
      // fresh db: nothing from the earlier invocation is reused.
      resetPlatformSeamsForTests();
      const perInvocation: RecordingDatabase[] = [];
      registerPlatformSeams({
        database: {
          resolve: () => {
            const handle = recordingDatabase(log, 'db-a', { system: true });
            perInvocation.push(handle);
            return handle;
          },
        },
      });
      const first = await backgroundSiteDb({ db: defaultDb, runtime })('site-a');
      const second = await backgroundSiteDb({ db: defaultDb, runtime })('site-a');
      expect(first).not.toBe(second);
      expect(perInvocation).toHaveLength(2);
    });

    it('fail closed: a throwing resolver rejects, and nothing is sent to the default database', async () => {
      failEverySite();
      const dbForSite = backgroundSiteDb({ db: defaultDb, runtime });
      const err = await dbForSite('site-a').catch((e: unknown) => e);
      expect(isDatabaseUnavailableError(err)).toBe(true);
      expect(log).toHaveLength(0);
      expect(main.connectionRequests).toBe(0);
    });

    it('fail closed: enforce with a handle that has no system connection', async () => {
      const bare = recordingDatabase(log, 'db-bare');
      registerPlatformSeams({ database: { resolve: () => bare } });
      const dbForSite = backgroundSiteDb({ db: defaultDb, runtime, env: { LUMIBASE_DB_RLS: 'enforce' } });
      expect(isDatabaseUnavailableError(await dbForSite('site-a').catch((e: unknown) => e))).toBe(true);
      expect(log).toHaveLength(0);
    });

    it('jobDbFor: a db nobody attached is returned as is; an attached one routes', async () => {
      routeTwoSites();
      expect(await jobDbFor(defaultDb, 'site-a')).toBe(defaultDb);
      attachSiteDatabases({ db: defaultDb, runtime });
      const routed = await jobDbFor(defaultDb, 'site-a');
      expect(routed).not.toBe(defaultDb);
      await routed.execute(sql`select 'a'`);
      expect(statementsOn(log, 'db-a')).toHaveLength(1);
      expect(await jobDbFor(defaultDb, 'site-c')).toBe(defaultDb);
      // Another db object (another Workers batch) carries no lookup of this one.
      const other = dbOver(main.system);
      expect(await jobDbFor(other, 'site-a')).toBe(other);
    });
  });

  /**
   * What the entrypoints do: `serve.ts` once per process, and
   * `openWorkerQueueResources` once per batch.
   */
  const attach = () => attachSiteDatabases({ db: defaultDb, runtime });

  /** Registers one consumer and returns a function that runs one job of `siteId`. */
  type Consumer = () => (siteId: string) => Promise<void>;

  const consumers: Record<string, Consumer> = {
    'agent-runs': () => {
      const { queue, handlers } = fakeQueue();
      registerAgentRunWorker({ db: defaultDb, queue, env: {} });
      return (siteId) =>
        handlers.get(AGENT_RUNS_QUEUE)!({
          id: 'j', name: 'execute',
          data: { siteId, goalId: 'g1', runId: 'r1', skillName: 'noop', arguments: {} },
        });
    },
    'flow-runs': () => {
      const { queue, handlers } = fakeQueue();
      registerFlowRunsWorker({ db: defaultDb, queue });
      return (siteId) =>
        handlers.get(FLOW_RUNS_QUEUE)!({
          id: 'j', name: 'flow:run',
          data: { kind: 'flow', siteId, runId: 'r1', flowId: 'f1', input: {} },
        });
    },
    'flow-events': () => {
      const { queue, handlers } = fakeQueue();
      registerFlowEventWorker({ db: defaultDb, queue });
      return (siteId) =>
        handlers.get(FLOW_EVENTS_QUEUE)!({ id: 'j', name: 'flow:event', data: { siteId, flowId: 'f1' } });
    },
    'content-indexing': () => {
      const { queue, handlers } = fakeQueue();
      const search = {
        index: async () => undefined,
        remove: async () => undefined,
        configureIndex: async () => undefined,
      } as never;
      registerContentIndexingWorker({ db: defaultDb, search, queue });
      return (siteId) =>
        handlers.get(CONTENT_INDEXING_QUEUE)!({
          id: 'j', name: 'search:index',
          data: { siteId, collection: 'posts', id: 'i1', data: { title: 't' }, dataHash: 'h' },
        });
    },
    'revalidation-dispatch': () => {
      const { queue, handlers } = fakeQueue();
      registerRevalidationWorker({ db: defaultDb, queue });
      return (siteId) =>
        handlers.get(REVALIDATION_DISPATCH_QUEUE)!({ id: 'j', name: 'dispatch', data: { siteId, collection: 'posts' } });
    },
    'encryption-envelope-migration': () => {
      const { queue, handlers } = fakeQueue();
      registerEnvelopeMigrationWorker({ db: defaultDb, keyProvider: {} as never, queue });
      return (siteId) => handlers.get(ENVELOPE_MIGRATION_QUEUE)!({ id: 'j', name: 'migrate', data: { siteId } });
    },
  };

  for (const [name, register] of Object.entries(consumers)) {
    describe(`consumer ${name}`, () => {
      it('nothing registered: the job runs on the default database, as before', async () => {
        attach();
        const run = register();
        await run('site-a').catch(() => undefined);
        expect(statementsOn(log, 'default').length).toBeGreaterThan(0);
        expect(statementsOn(log, 'db-a')).toHaveLength(0);
      });

      it('a consumer whose db was never attached keeps it, even with a resolver registered', async () => {
        routeTwoSites();
        const run = register();
        await run('site-a').catch(() => undefined);
        expect(statementsOn(log, 'default').length).toBeGreaterThan(0);
        expect(statementsOn(log, 'db-a')).toHaveLength(0);
      });

      it('a job of site A sends nothing to the database of site B, or to the default', async () => {
        routeTwoSites();
        attach();
        const run = register();

        await run('site-a').catch(() => undefined);
        expect(statementsOn(log, 'db-a').length).toBeGreaterThan(0);
        expect(statementsOn(log, 'db-a').every((s) => s.role === 'system')).toBe(true);
        expect(statementsOn(log, 'db-b')).toHaveLength(0);
        expect(statementsOn(log, 'default')).toHaveLength(0);

        const sentToA = statementsOn(log, 'db-a').length;
        await run('site-b').catch(() => undefined);
        expect(statementsOn(log, 'db-b').length).toBeGreaterThan(0);
        expect(statementsOn(log, 'db-a')).toHaveLength(sentToA);
        expect(statementsOn(log, 'default')).toHaveLength(0);
      });

      it('a throwing resolver fails the job with zero queries on the default database', async () => {
        failEverySite();
        attach();
        const run = register();
        const err = await run('site-a').then(
          () => null,
          (e: unknown) => e,
        );
        expect(isDatabaseUnavailableError(err)).toBe(true);
        expect(log).toHaveLength(0);
        expect(main.connectionRequests).toBe(0);
      });
    });
  }

  it('agent-runs on Workers: processAgentRunJob itself routes (called without a registration)', async () => {
    routeTwoSites();
    attach();
    await processAgentRunJob(
      { db: defaultDb, env: {} },
      { siteId: 'site-b', goalId: 'g1', runId: 'r1', skillName: 'noop', arguments: {} },
    ).catch(() => undefined);
    expect(statementsOn(log, 'db-b').length).toBeGreaterThan(0);
    expect(statementsOn(log, 'db-a')).toHaveLength(0);
    expect(statementsOn(log, 'default')).toHaveLength(0);
  });
});
