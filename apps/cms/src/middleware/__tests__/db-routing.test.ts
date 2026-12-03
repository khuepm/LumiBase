import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono, type Context } from 'hono';
import { sql } from 'drizzle-orm';
import { isDatabaseResolution, type DatabaseResolution, type TenantRef } from '@lumibase/contracts/platform';
import { createCloudflareRuntime, isSiteScopedSql, scopedSiteIdOf, unscopedSqlOf } from '@lumibase/runtime';
import { PostgresDatabaseProvider } from '@lumibase/runtime/docker';
import type { AppEnv } from '../../env';
import { appErrorHandler } from '../../lib/app-error-handler';
import { registerPlatformSeams, resetPlatformSeamsForTests } from '../../platform/registry';
import {
  recordingDatabase,
  scopedSitesOn,
  statementsOn,
  type RecordingDatabase,
  type Statement,
} from '../../platform/__tests__/fixtures/recording-sql';
import { dbClientOf, scopedDbFor, systemDbFor, withDb, withSystemDb } from '../db';
import { prepareSiteDatabase } from '../db-routing';
import { withLogger } from '../logger';
import { withRls } from '../rls';

/**
 * Per-site database routing on the request path (#1110).
 *
 * The databases are instrumented fakes (`recording-sql.ts`): the tests prove
 * which database each statement was SENT to, with the real `withDb`,
 * `scopedDbFor`, site-scoped client and drizzle in between. No real Postgres
 * is involved.
 */

const PROD = { LUMIBASE_ENV: 'production' };
const ENFORCE = { LUMIBASE_ENV: 'production', LUMIBASE_DB_RLS: 'enforce' };

type Probe = (c: Context<AppEnv>) => Promise<unknown> | unknown;

function buildApp(opts: { runtimeDb: RecordingDatabase; mw?: 'db' | 'system'; probe?: Probe }) {
  const app = new Hono<AppEnv>();
  app.use('*', withLogger());
  app.use('*', async (c, next) => {
    c.set('runtime', { database: opts.runtimeDb } as unknown as AppEnv['Variables']['runtime']);
    const site = c.req.header('x-lumi-site');
    if (site) c.set('siteId', site);
    await next();
  });
  app.use('*', opts.mw === 'system' ? withSystemDb() : withDb());
  app.use('*', withRls());
  app.get('*', async (c) => {
    if (opts.probe) await opts.probe(c);
    else await c.get('db').execute(sql`select 1`);
    return c.json({ data: 'ok' });
  });
  app.onError(appErrorHandler);
  return app;
}

const forSite = (siteId?: string) => (siteId ? { headers: { 'x-lumi-site': siteId } } : {});

describe('database resolver seam — request path', () => {
  let log: Statement[];
  let main: RecordingDatabase;
  let errors: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    resetPlatformSeamsForTests();
    log = [];
    main = recordingDatabase(log, 'default', { system: true });
    errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    resetPlatformSeamsForTests();
    vi.restoreAllMocks();
  });

  describe('default: nothing registered', () => {
    it('uses the runtime database and builds the same db as before', async () => {
      let client: unknown;
      const app = buildApp({
        runtimeDb: main,
        probe: async (c) => {
          client = dbClientOf(c.get('db'));
          await c.get('db').execute(sql`select 1`);
        },
      });
      expect((await app.request('/', forSite('site-a'), PROD)).status).toBe(200);
      expect(client).toBe(main.app);
      expect(statementsOn(log, 'default')).toHaveLength(1);
    });

    it('scopedDbFor needs no preparation and returns the request db (flag off)', async () => {
      let same = false;
      const app = buildApp({
        runtimeDb: main,
        probe: (c) => {
          same = scopedDbFor(c, 'site-b') === c.get('db');
        },
      });
      expect((await app.request('/', {}, PROD)).status).toBe(200);
      expect(same).toBe(true);
    });

    it('the built-in resolver answers "default" without touching anything', async () => {
      const { defaultDatabaseResolver } = await import('../../platform/defaults');
      const answer = defaultDatabaseResolver.resolve(
        { runtime: {} as never, requestId: null },
        { siteId: 'site-a', organizationId: null },
      );
      expect(answer).toBe('default');
      expect(Object.isFrozen(defaultDatabaseResolver)).toBe(true);
    });
  });

  describe('a stub resolver routes two sites to two databases', () => {
    let dbA: RecordingDatabase;
    let dbB: RecordingDatabase;
    let calls: TenantRef[];

    beforeEach(() => {
      dbA = recordingDatabase(log, 'db-a', { system: true });
      dbB = recordingDatabase(log, 'db-b', { system: true });
      calls = [];
      registerPlatformSeams({
        database: {
          resolve: (_ctx, tenant) => {
            calls.push(tenant);
            if (tenant.siteId === 'site-a') return dbA;
            if (tenant.siteId === 'site-b') return Promise.resolve(dbB);
            return 'default';
          },
        },
      });
    });

    it('flag off: no statement for site A reaches the database of site B, or the default', async () => {
      const app = buildApp({ runtimeDb: main });
      for (let i = 0; i < 3; i += 1) {
        expect((await app.request('/', forSite('site-a'), PROD)).status).toBe(200);
      }
      expect(statementsOn(log, 'db-a')).toHaveLength(3);
      expect(statementsOn(log, 'db-b')).toHaveLength(0);
      expect(statementsOn(log, 'default')).toHaveLength(0);
      expect(main.connectionRequests).toBe(0);

      expect((await app.request('/', forSite('site-b'), PROD)).status).toBe(200);
      expect(statementsOn(log, 'db-a')).toHaveLength(3);
      expect(statementsOn(log, 'db-b')).toHaveLength(1);
      expect(statementsOn(log, 'default')).toHaveLength(0);
    });

    it('enforce: app.site_id is set on the chosen connection, for the right site only', async () => {
      const app = buildApp({ runtimeDb: main });
      expect((await app.request('/', forSite('site-a'), ENFORCE)).status).toBe(200);
      expect((await app.request('/', forSite('site-b'), ENFORCE)).status).toBe(200);
      expect((await app.request('/', forSite('site-a'), ENFORCE)).status).toBe(200);

      expect(scopedSitesOn(log, 'db-a')).toEqual(['site-a', 'site-a']);
      expect(scopedSitesOn(log, 'db-b')).toEqual(['site-b']);
      // Every statement on a routed database went out on the app role, inside
      // a transaction that set the scope first.
      for (const name of ['db-a', 'db-b']) {
        const sent = statementsOn(log, name);
        expect(sent.every((s) => s.role === 'app')).toBe(true);
        expect(sent.filter((s) => s.text === 'BEGIN')).toHaveLength(scopedSitesOn(log, name).length);
      }
      expect(statementsOn(log, 'default')).toHaveLength(0);
    });

    it('enforce: the routed db passes withRls and is scoped over the handle connection', async () => {
      let client: unknown;
      const app = buildApp({ runtimeDb: main, probe: (c) => void (client = dbClientOf(c.get('db'))) });
      expect((await app.request('/', forSite('site-a'), ENFORCE)).status).toBe(200);
      expect(isSiteScopedSql(client)).toBe(true);
      expect(scopedSiteIdOf(client)).toBe('site-a');
      expect(unscopedSqlOf(client)).toBe(dbA.app);
    });

    it('enforce: a handle without a system connection is refused like the default would be', async () => {
      resetPlatformSeamsForTests();
      const bare = recordingDatabase(log, 'db-bare');
      registerPlatformSeams({ database: { resolve: () => bare } });
      const res = await buildApp({ runtimeDb: main }).request('/', forSite('site-a'), ENFORCE);
      expect(res.status).toBe(503);
      expect(((await res.json()) as { errors: Array<{ code: string }> }).errors[0]!.code).toBe('RLS_MISCONFIGURED');
      expect(statementsOn(log, 'db-bare')).toHaveLength(0);
    });

    it('a site the resolver leaves on "default" runs on the runtime database', async () => {
      const app = buildApp({ runtimeDb: main });
      expect((await app.request('/', forSite('site-c'), PROD)).status).toBe(200);
      expect(statementsOn(log, 'default')).toHaveLength(1);
      expect(statementsOn(log, 'db-a').length + statementsOn(log, 'db-b').length).toBe(0);
    });

    it('asks once per site per request, with the site and no organization lookup', async () => {
      const app = buildApp({
        runtimeDb: main,
        probe: async (c) => {
          await prepareSiteDatabase(c, 'site-a');
          await prepareSiteDatabase(c, 'site-b');
          await prepareSiteDatabase(c, 'site-b');
          scopedDbFor(c, 'site-a');
        },
      });
      expect((await app.request('/', forSite('site-a'), PROD)).status).toBe(200);
      expect(calls).toEqual([
        { siteId: 'site-a', organizationId: null },
        { siteId: 'site-b', organizationId: null },
      ]);
      expect(log).toHaveLength(0);
    });

    it('a request with no site is not routed and never reaches the resolver', async () => {
      const app = buildApp({ runtimeDb: main });
      expect((await app.request('/', {}, PROD)).status).toBe(200);
      expect(calls).toEqual([]);
      expect(statementsOn(log, 'default')).toHaveLength(1);
    });

    for (const env of [PROD, ENFORCE]) {
      it(`site learned in the handler (${env === PROD ? 'flag off' : 'enforce'}): prepared, then on its own database`, async () => {
        const app = buildApp({
          runtimeDb: main,
          probe: async (c) => {
            await prepareSiteDatabase(c, 'site-a');
            await scopedDbFor(c, 'site-a').execute(sql`select 1`);
            await prepareSiteDatabase(c, 'site-b');
            await scopedDbFor(c, 'site-b').execute(sql`select 2`);
            await prepareSiteDatabase(c, 'site-c');
            await scopedDbFor(c, 'site-c').execute(sql`select 3`);
            expect(scopedDbFor(c, 'site-a')).toBe(scopedDbFor(c, 'site-a'));
          },
        });
        expect((await app.request('/', {}, env)).status).toBe(200);
        const queries = (name: string) => statementsOn(log, name).filter((s) => s.text.startsWith('select'));
        expect(queries('db-a').map((s) => s.text)).toEqual(['select 1']);
        expect(queries('db-b').map((s) => s.text)).toEqual(['select 2']);
        expect(queries('default').map((s) => s.text)).toEqual(['select 3']);
        if (env === ENFORCE) {
          expect(scopedSitesOn(log, 'db-a')).toEqual(['site-a']);
          expect(scopedSitesOn(log, 'db-b')).toEqual(['site-b']);
          expect(scopedSitesOn(log, 'default')).toEqual(['site-c']);
        }
      });
    }

    it('a request for site A that re-scopes to site B leaves the database of site A', async () => {
      const app = buildApp({
        runtimeDb: main,
        probe: async (c) => {
          await prepareSiteDatabase(c, 'site-b');
          await scopedDbFor(c, 'site-b').execute(sql`select 2`);
        },
      });
      expect((await app.request('/', forSite('site-a'), ENFORCE)).status).toBe(200);
      expect(statementsOn(log, 'db-a')).toHaveLength(0);
      expect(scopedSitesOn(log, 'db-b')).toEqual(['site-b']);
    });

    it('scopedDbFor for a site that was not resolved is a 503, not the default database', async () => {
      const app = buildApp({ runtimeDb: main, probe: (c) => scopedDbFor(c, 'site-b').execute(sql`select 2`) });
      const res = await app.request('/', {}, PROD);
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({
        errors: [{ code: 'DATABASE_UNAVAILABLE', message: expect.any(String) }],
      });
      expect(log).toHaveLength(0);
    });

    it('NOT ROUTED (pinned): systemDbFor and withSystemDb stay on the default database', async () => {
      let systemClient: unknown;
      const app = buildApp({
        runtimeDb: main,
        probe: async (c) => {
          systemClient = dbClientOf(systemDbFor(c));
          await systemDbFor(c).execute(sql`select 'identity'`);
        },
      });
      expect((await app.request('/', forSite('site-a'), ENFORCE)).status).toBe(200);
      expect(systemClient).toBe(main.system);
      expect(statementsOn(log, 'default').map((s) => s.role)).toEqual(['system']);
      expect(statementsOn(log, 'db-a')).toHaveLength(0);

      log.length = 0;
      calls.length = 0;
      const systemApp = buildApp({ runtimeDb: main, mw: 'system' });
      expect((await systemApp.request('/', forSite('site-a'), PROD)).status).toBe(200);
      expect(calls).toEqual([]);
      expect(statementsOn(log, 'default')).toHaveLength(1);
      expect(statementsOn(log, 'db-a')).toHaveLength(0);
    });
  });

  describe('fail closed: never the default database', () => {
    const failures: Array<[string, () => unknown]> = [
      ['throws', () => { throw new Error('lookup down: postgres://user:secret@host/db'); }],
      ['rejects', () => Promise.reject(new Error('timeout'))],
      ['answers undefined', () => undefined],
      ['answers null', () => null],
      ['answers a connection string', () => 'postgres://user:secret@host/db'],
      ['answers an incomplete handle', () => ({ getConnection: () => ({}) })],
      ['answers a handle whose connection throws', () => ({
        getConnection: () => { throw new Error('pool closed'); },
        getSystemConnection: () => { throw new Error('pool closed'); },
        hasSystemConnection: () => true,
      })],
    ];

    for (const env of [PROD, ENFORCE]) {
      for (const [label, resolve] of failures) {
        it(`resolver ${label} (${env === PROD ? 'flag off' : 'enforce'}): 503 and zero queries on the default database`, async () => {
          registerPlatformSeams({ database: { resolve: resolve as () => DatabaseResolution } });
          let handlerRan = false;
          const app = buildApp({ runtimeDb: main, probe: () => void (handlerRan = true) });

          const res = await app.request('/', forSite('site-a'), env);

          expect(res.status).toBe(503);
          const body = await res.text();
          expect(JSON.parse(body)).toEqual({
            errors: [{ code: 'DATABASE_UNAVAILABLE', message: expect.any(String) }],
          });
          expect(body).not.toContain('secret');
          expect(handlerRan).toBe(false);
          // Zero statements, and not even a connection was asked for — the
          // 5xx capture row (system connection) included.
          await new Promise((r) => setTimeout(r, 0));
          expect(statementsOn(log, 'default')).toHaveLength(0);
          expect(main.connectionRequests).toBe(0);
          expect(log).toHaveLength(0);
          expect(JSON.stringify(errors.mock.calls)).not.toContain('secret');
        });
      }
    }

    it('a failing site does not take a healthy site down, and the failure is not cached across requests', async () => {
      let healthy = false;
      const dbA = recordingDatabase(log, 'db-a');
      registerPlatformSeams({
        database: {
          resolve: (_ctx, tenant) => {
            if (tenant.siteId === 'site-a' && !healthy) throw new Error('down');
            return tenant.siteId === 'site-a' ? dbA : 'default';
          },
        },
      });
      const app = buildApp({ runtimeDb: main });
      expect((await app.request('/', forSite('site-a'), PROD)).status).toBe(503);
      expect((await app.request('/', forSite('site-z'), PROD)).status).toBe(200);
      expect(statementsOn(log, 'default')).toHaveLength(1);
      healthy = true;
      expect((await app.request('/', forSite('site-a'), PROD)).status).toBe(200);
      expect(statementsOn(log, 'db-a')).toHaveLength(1);
      expect(statementsOn(log, 'default')).toHaveLength(1);
    });

    it('a site learned in the handler: preparation fails, 503, zero queries anywhere', async () => {
      registerPlatformSeams({ database: { resolve: () => { throw new Error('down'); } } });
      const app = buildApp({
        runtimeDb: main,
        probe: async (c) => {
          await prepareSiteDatabase(c, 'site-a');
          await scopedDbFor(c, 'site-a').execute(sql`select 1`);
        },
      });
      const res = await app.request('/', {}, PROD);
      expect(res.status).toBe(503);
      expect(log).toHaveLength(0);
    });

    it('a handler that swallows the preparation error still cannot query: scopedDbFor refuses', async () => {
      registerPlatformSeams({ database: { resolve: () => { throw new Error('down'); } } });
      const app = buildApp({
        runtimeDb: main,
        probe: async (c) => {
          await prepareSiteDatabase(c, 'site-a').catch(() => undefined);
          await scopedDbFor(c, 'site-a').execute(sql`select 1`);
        },
      });
      expect((await app.request('/', {}, PROD)).status).toBe(503);
      expect(log).toHaveLength(0);
    });
  });

  describe('both runtime adapters are valid handles', () => {
    it('Workers: the Hyperdrive provider (lazy; nothing connects)', () => {
      const handle = createCloudflareRuntime({
        HYPERDRIVE: { connectionString: 'postgres://app@db.invalid:5432/site' },
        HYPERDRIVE_SYSTEM: { connectionString: 'postgres://system@db.invalid:5432/site' },
      }).database;
      expect(isDatabaseResolution(handle)).toBe(true);
      const resolution: DatabaseResolution = handle;
      expect(resolution).toBe(handle);
      expect(handle.hasSystemConnection()).toBe(true);
      expect(handle.getConnection()).not.toBe(handle.getSystemConnection());
    });

    it('Docker: the pool provider (lazy; nothing connects)', async () => {
      const handle = new PostgresDatabaseProvider(
        'postgres://app@db.invalid:5432/site',
        'postgres://system@db.invalid:5432/site',
      );
      expect(isDatabaseResolution(handle)).toBe(true);
      const resolution: DatabaseResolution = handle;
      expect(resolution).toBe(handle);
      expect(handle.getConnection()).not.toBe(handle.getSystemConnection());
      await handle.close();
    });

    it('isDatabaseResolution rejects everything else', () => {
      for (const bad of [undefined, null, '', 'primary', 0, {}, { getConnection: () => 1 }, []]) {
        expect(isDatabaseResolution(bad)).toBe(false);
      }
      expect(isDatabaseResolution('default')).toBe(true);
    });
  });
});
