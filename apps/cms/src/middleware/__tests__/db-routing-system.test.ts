import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono, type Context } from 'hono';
import { sql } from 'drizzle-orm';
import { schema, type Database } from '@lumibase/database';
import { drizzle } from 'drizzle-orm/postgres-js';
import type { AppEnv } from '../../env';
import { appErrorHandler } from '../../lib/app-error-handler';
import { registerPlatformSeams, resetPlatformSeamsForTests } from '../../platform/registry';
import {
  recordingDatabase,
  statementsOn,
  type Answer,
  type RecordingDatabase,
  type Statement,
} from '../../platform/__tests__/fixtures/recording-sql';
import { querySecurityHistory, exportSecurityHistory } from '../../modules/security-history/service';
import { dbClientOf, systemDbFor, systemDbForSite, systemDbsForSites, withDb } from '../db';
import { withLogger } from '../logger';

/**
 * System-role statements on site data (#1110, B245): `systemDbForSite`,
 * `systemDbsForSites`, and `systemDbFor` staying on the default database for
 * the control plane even when the request db is routed. Instrumented fakes.
 */

const PROD = { LUMIBASE_ENV: 'production' };
type Probe = (c: Context<AppEnv>) => Promise<unknown> | unknown;

function buildApp(runtimeDb: RecordingDatabase, probe: Probe) {
  const app = new Hono<AppEnv>();
  app.use('*', withLogger());
  app.use('*', async (c, next) => {
    c.set('runtime', { database: runtimeDb } as unknown as AppEnv['Variables']['runtime']);
    const site = c.req.header('x-lumi-site');
    if (site) c.set('siteId', site);
    await next();
  });
  app.use('*', withDb());
  app.get('*', async (c) => {
    await probe(c);
    return c.json({ data: 'ok' });
  });
  app.onError(appErrorHandler);
  return app;
}

const forSite = (siteId?: string) => (siteId ? { headers: { 'x-lumi-site': siteId } } : {});

describe('system-role db for one site\'s data', () => {
  let log: Statement[];
  let main: RecordingDatabase;
  let mainShared: RecordingDatabase;
  let dbA: RecordingDatabase;
  let dbB: RecordingDatabase;

  beforeEach(() => {
    resetPlatformSeamsForTests();
    log = [];
    main = recordingDatabase(log, 'default', { system: true });
    // Flag off, no dedicated system connection: the case where `systemDbFor`
    // reuses the request db.
    mainShared = recordingDatabase(log, 'default');
    dbA = recordingDatabase(log, 'db-a', { system: true });
    dbB = recordingDatabase(log, 'db-b', { system: true });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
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

  it('nothing registered: systemDbForSite is exactly systemDbFor', async () => {
    let same = false;
    const app = buildApp(main, async (c) => {
      same = (await systemDbForSite(c, 'site-a')) === systemDbFor(c);
    });
    expect((await app.request('/', forSite('site-a'), PROD)).status).toBe(200);
    expect(same).toBe(true);
  });

  it('routed: the site\'s handle, on its SYSTEM connection; a default site gets systemDbFor', async () => {
    routeTwoSites();
    let onA: unknown;
    let defaultIsSystem = false;
    const app = buildApp(main, async (c) => {
      const db = await systemDbForSite(c, 'site-a');
      onA = dbClientOf(db);
      await db.execute(sql`select 'a'`);
      defaultIsSystem = (await systemDbForSite(c, 'site-c')) === systemDbFor(c);
    });
    expect((await app.request('/', {}, PROD)).status).toBe(200);
    expect(onA).toBe(dbA.system);
    expect(statementsOn(log, 'db-a')).toMatchObject([{ role: 'system', text: "select 'a'" }]);
    expect(defaultIsSystem).toBe(true);
  });

  it('systemDbFor never hands back a request db that sits on a routed database', async () => {
    routeTwoSites();
    let client: unknown;
    const app = buildApp(mainShared, async (c) => {
      // The request db is on db A (site-a is routed); the control plane is not.
      expect(dbClientOf(c.get('db'))).toBe(dbA.app);
      client = dbClientOf(systemDbFor(c));
    });
    expect((await app.request('/', forSite('site-a'), PROD)).status).toBe(200);
    expect(client).toBe(mainShared.app);
  });

  it('…and still reuses it when the request db is on the default database (as before)', async () => {
    routeTwoSites();
    let same = false;
    const app = buildApp(mainShared, (c) => {
      same = systemDbFor(c) === c.get('db');
    });
    expect((await app.request('/', forSite('site-c'), PROD)).status).toBe(200);
    expect(same).toBe(true);
  });

  it('fail closed: an unresolvable site is a 503 and nothing reaches the default database', async () => {
    registerPlatformSeams({
      database: {
        resolve: () => {
          throw new Error('lookup down');
        },
      },
    });
    const app = buildApp(main, async (c) => {
      await (await systemDbForSite(c, 'site-a')).execute(sql`select 'never'`);
    });
    const res = await app.request('/', {}, PROD);
    expect(res.status).toBe(503);
    expect(log.filter((s) => s.text.includes('never'))).toHaveLength(0);
  });

  it('systemDbsForSites groups by database; one failing site fails the whole call', async () => {
    routeTwoSites();
    let groups: Array<{ client: unknown; siteIds: string[] }> = [];
    const app = buildApp(main, async (c) => {
      groups = (await systemDbsForSites(c, ['site-a', 'site-c', 'site-b', 'site-a'])).map((g) => ({
        client: dbClientOf(g.db),
        siteIds: g.siteIds,
      }));
    });
    expect((await app.request('/', {}, PROD)).status).toBe(200);
    expect(groups).toEqual([
      { client: dbA.system, siteIds: ['site-a'] },
      { client: main.system, siteIds: ['site-c'] },
      { client: dbB.system, siteIds: ['site-b'] },
    ]);

    resetPlatformSeamsForTests();
    registerPlatformSeams({
      database: {
        resolve: (_c, t) => {
          if (t.siteId === 'site-b') throw new Error('down');
          return 'default';
        },
      },
    });
    const failing = buildApp(main, (c) => systemDbsForSites(c, ['site-a', 'site-b']));
    expect((await failing.request('/', {}, PROD)).status).toBe(503);
  });
});

describe('security history across databases', () => {
  const subject = { userId: 'u1', email: 'u@example.com', createdAt: null };
  const row = (id: string, at: string, siteId: string) => [id, at, siteId, 'login_success', 'u@example.com', null, null, null, null, {}];

  function dbAnswering(log: Statement[], name: string, rows: unknown[][]): Database {
    // Return only rows whose site the statement asks for, newest first, as Postgres would.
    const answer: Answer = (text) => (/from "lumibase_audit_log"/.test(text) ? rows : undefined);
    const fake = recordingDatabase(log, name, { system: true, answer });
    return drizzle(fake.system as never, { schema }) as unknown as Database;
  }

  it('merges per-database pages newest first, and the cursor continues where the merge stopped', async () => {
    const log: Statement[] = [];
    const a = dbAnswering(log, 'db-a', [row('a2', '2026-01-04 00:00:00', 'site-a'), row('a1', '2026-01-01 00:00:00', 'site-a')]);
    const b = dbAnswering(log, 'db-b', [row('b2', '2026-01-03 00:00:00', 'site-b'), row('b1', '2026-01-02 00:00:00', 'site-b')]);
    const page = await querySecurityHistory(
      [
        { db: a, siteIds: ['site-a'] },
        { db: b, siteIds: ['site-b'] },
      ],
      { subject, siteIds: ['site-a', 'site-b'], limit: 3 },
    );
    expect(page.items.map((i) => i.id)).toEqual(['a2', 'b2', 'b1']);
    expect(page.nextCursor).not.toBeNull();
    // Each database was asked only about its own sites.
    expect(statementsOn(log, 'db-a')[0]!.params).toContain('site-a');
    expect(statementsOn(log, 'db-a')[0]!.params).not.toContain('site-b');
    expect(statementsOn(log, 'db-b')[0]!.params).not.toContain('site-a');
  });

  it('a single db source is the plain query (unchanged)', async () => {
    const log: Statement[] = [];
    const a = dbAnswering(log, 'db-a', [row('a1', '2026-01-01 00:00:00', 'site-a')]);
    const { items, truncated } = await exportSecurityHistory(a, { subject, siteIds: ['site-a'] });
    expect(items.map((i) => i.id)).toEqual(['a1']);
    expect(truncated).toBe(false);
    expect(statementsOn(log, 'db-a')).toHaveLength(1);
  });
});
