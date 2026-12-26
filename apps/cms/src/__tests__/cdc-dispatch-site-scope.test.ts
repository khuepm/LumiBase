import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import type { Database } from '@lumibase/database';
import type { QueueProvider, RuntimeContext } from '@lumibase/runtime';
import { isDatabaseUnavailableError } from '../middleware/db-routing';
import { attachSiteDatabases } from '../platform/database';
import { registerPlatformSeams, resetPlatformSeamsForTests } from '../platform/registry';
import {
  CDC_DISPATCH_QUEUE,
  registerCdcDispatchWorker,
  runCdcDispatchSweep,
  type CdcDispatcher,
  type CdcSweepDeps,
  type SubscriptionDispatchStore,
} from '../modules/cdc/change-feed/dispatcher';
import { scriptedDatabase, type ScriptedStatement } from '../services/__tests__/fixtures/scripted-sql';

/**
 * CDC dispatch and the database resolver seam (#1110). The ports are fakes
 * that record which database's ports dispatched (and pruned) which site.
 */

const SITES = ['site-a', 'site-b', 'site-c'];
const runtime = { cache: undefined } as unknown as RuntimeContext;

function ports(label: string, calls: string[], sites: string[] = SITES): CdcSweepDeps {
  return {
    buildDispatcher: () =>
      ({
        dispatchSite: async (siteId: string) => {
          calls.push(`${label}:dispatch:${siteId}`);
        },
      }) as unknown as CdcDispatcher,
    subscriptions: { listActiveSiteIds: async () => sites, listStoredSiteIds: async () => sites } as unknown as SubscriptionDispatchStore,
    prune: async (siteId: string) => {
      calls.push(`${label}:prune:${siteId}`);
    },
  };
}

beforeEach(() => {
  resetPlatformSeamsForTests();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  resetPlatformSeamsForTests();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('runCdcDispatchSweep — scoped site list', () => {
  it('unscoped: dispatches and prunes every active site, as before', async () => {
    const calls: string[] = [];
    await runCdcDispatchSweep(ports('d', calls));
    // Sites run side by side; each is dispatched before it is pruned.
    for (const site of SITES) {
      expect(calls.filter((c) => c.endsWith(site))).toEqual([`d:dispatch:${site}`, `d:prune:${site}`]);
    }
    expect(calls).toHaveLength(SITES.length * 2);
  });

  it('prunes a site that only has pull consumers, without dispatching it', async () => {
    const calls: string[] = [];
    const deps = ports('d', calls, []);
    deps.subscriptions.listStoredSiteIds = async () => ['site-pull'];
    await runCdcDispatchSweep(deps);
    expect(calls).toEqual(['d:prune:site-pull']);
  });

  it('a site whose pass fails does not stop the others', async () => {
    const calls: string[] = [];
    const deps = ports('d', calls);
    const prune = deps.prune!;
    deps.prune = async (site) => {
      if (site === 'site-a') throw new Error('down');
      await prune(site);
    };
    await runCdcDispatchSweep(deps);
    expect(calls).toEqual(expect.arrayContaining(['d:prune:site-b', 'd:prune:site-c']));
  });

  it('include: only the listed sites', async () => {
    const calls: string[] = [];
    await runCdcDispatchSweep({ ...ports('d', calls), scope: { include: ['site-b'] } });
    expect(calls).toEqual(['d:dispatch:site-b', 'd:prune:site-b']);
  });

  it('exclude: every site but the listed ones', async () => {
    const calls: string[] = [];
    await runCdcDispatchSweep({ ...ports('d', calls), scope: { exclude: ['site-a', 'site-c'] } });
    expect(calls).toEqual(['d:dispatch:site-b', 'd:prune:site-b']);
  });
});

describe('registerCdcDispatchWorker — routing per site database', () => {
  let log: ScriptedStatement[];
  let calls: string[];
  let defaultDb: Database;
  let dbA: ReturnType<typeof scriptedDatabase>;
  let forDatabaseCalls: Database[];

  beforeEach(() => {
    log = [];
    calls = [];
    // The default database's site registry, read by the per-database sweep.
    defaultDb = scriptedDatabase(log, 'default', (text) =>
      text.startsWith('select "id" from "lumibase_sites"') ? SITES.map((s) => [s]) : [],
    ).db;
    dbA = scriptedDatabase(log, 'db-a');
    forDatabaseCalls = [];
  });

  const routeSiteA = () =>
    registerPlatformSeams({
      database: { resolve: (_ctx, tenant) => (tenant.siteId === 'site-a' ? dbA : 'default') },
    });
  const failEverySite = () =>
    registerPlatformSeams({
      database: {
        resolve: () => {
          throw new Error('lookup down');
        },
      },
    });

  /** Registers the worker; `routed` passes the default db and `forDatabase`. */
  function register(routed: boolean) {
    const handlers = new Map<string, (job: { data: unknown }) => Promise<void>>();
    const queue = {
      process: (name: string, h: (job: { data: unknown }) => Promise<void>) => void handlers.set(name, h),
    } as unknown as QueueProvider;
    const stop = registerCdcDispatchWorker({
      queue,
      ...ports('default', calls),
      sweepIntervalMs: 1000,
      ...(routed
        ? {
            db: defaultDb,
            // Only one database is routed in these tests (db-a); the db handed
            // here is the drizzle db over its system connection.
            forDatabase: (db: Database) => {
              forDatabaseCalls.push(db);
              return ports(db === defaultDb ? 'wrong-default' : 'db-a', calls);
            },
          }
        : {}),
    });
    const job = (siteId: string) => handlers.get(CDC_DISPATCH_QUEUE)!({ data: { siteId } });
    const sweep = async () => {
      await vi.advanceTimersByTimeAsync(1000);
    };
    return { job, sweep, stop };
  }

  it('without db/forDatabase: jobs and sweep run on the given ports, even with a resolver', async () => {
    vi.useFakeTimers();
    routeSiteA();
    attachSiteDatabases({ db: defaultDb, runtime });
    const w = register(false);
    await w.job('site-a');
    expect(calls).toEqual(['default:dispatch:site-a']);
    calls.length = 0;
    await w.sweep();
    w.stop();
    expect([...calls].sort()).toEqual(SITES.flatMap((s) => [`default:dispatch:${s}`, `default:prune:${s}`]).sort());
    expect(log).toHaveLength(0);
  });

  it('nothing registered: one unscoped sweep on the default ports, as before', async () => {
    vi.useFakeTimers();
    attachSiteDatabases({ db: defaultDb, runtime });
    const w = register(true);
    await w.job('site-a');
    expect(calls).toEqual(['default:dispatch:site-a']);
    calls.length = 0;
    await w.sweep();
    w.stop();
    expect([...calls].sort()).toEqual(SITES.flatMap((s) => [`default:dispatch:${s}`, `default:prune:${s}`]).sort());
    expect(log).toHaveLength(0);
  });

  it('a routed site: its job and its sweep run on its own database ports only', async () => {
    vi.useFakeTimers();
    routeSiteA();
    attachSiteDatabases({ db: defaultDb, runtime });
    const w = register(true);
    await w.job('site-a');
    await w.job('site-b');
    expect(calls).toEqual(['db-a:dispatch:site-a', 'default:dispatch:site-b']);
    // The routed ports were built over db-a's own connection.
    await forDatabaseCalls[0]!.execute(sql`select 'probe'`);
    expect(log.filter((s) => s.text === "select 'probe'").map((s) => s.database)).toEqual(['db-a']);
    calls.length = 0;
    await w.sweep();
    w.stop();
    expect(calls.sort()).toEqual(
      [
        'default:dispatch:site-b',
        'default:prune:site-b',
        'default:dispatch:site-c',
        'default:prune:site-c',
        'db-a:dispatch:site-a',
        'db-a:prune:site-a',
      ].sort(),
    );
  });

  it('a throwing resolver: the job rejects and nothing is dispatched; the sweep skips every site', async () => {
    vi.useFakeTimers();
    failEverySite();
    attachSiteDatabases({ db: defaultDb, runtime });
    const w = register(true);
    const err = await w.job('site-a').then(
      () => null,
      (e: unknown) => e,
    );
    expect(isDatabaseUnavailableError(err)).toBe(true);
    expect(calls).toEqual([]);
    expect(log).toHaveLength(0);
    await w.sweep();
    w.stop();
    expect(calls).toEqual([]);
  });
});
