import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hono, type Context } from 'hono';
import {
  DatabaseUnavailable,
  StaleRoute,
  type DatabaseResolver,
  type DatabaseRoute,
  type DatabaseTarget,
  type GuardScope,
} from '@lumibase/contracts/platform';
import type { Database } from '@lumibase/database';
import { isGuardedSql, scopedSiteIdOf, type RuntimeContext } from '@lumibase/runtime';
import type { AppEnv } from '../../env';
import { appErrorHandler } from '../../lib/app-error-handler';
import { setDatabaseResolveTimeoutForTests } from '../../platform/database';
import { registerPlatformSeams, resetPlatformSeamsForTests } from '../../platform/registry';
import {
  dbClientOf,
  organizationScopedDbFor,
  routeSiteDatabase,
  scopedDbFor,
  systemDbFor,
  withDb,
  withSystemDb,
} from '../db';

/**
 * Database resolver seam on the request path (`middleware/db.ts`).
 *
 * Every connection is a recording fake postgres.js client; nothing connects.
 * The runtime's own database is a fake too, and most tests assert it is never
 * asked for a connection and never receives a statement.
 */

type Sql = ((strings: TemplateStringsArray, ...values: unknown[]) => PromiseLike<unknown>) & {
  label: string;
  statements: string[];
  unsafe: (text: string) => PromiseLike<unknown>;
  begin: (cb: (tx: unknown) => unknown) => Promise<unknown>;
  options: { parsers: Record<string, unknown>; serializers: Record<string, unknown> };
};

/** A fake client that records every statement it runs, in or out of a transaction. */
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
  const makeTx = () => {
    const tx = ((strings: TemplateStringsArray) => lazy(strings.join('?'))) as unknown as Record<string, unknown>;
    tx.unsafe = (text: string) => lazy(text);
    return tx;
  };
  const sql = ((strings: TemplateStringsArray) => lazy(strings.join('?'))) as unknown as Sql;
  sql.label = label;
  sql.statements = statements;
  sql.unsafe = (text: string) => lazy(text) as unknown as PromiseLike<unknown>;
  sql.begin = async (cb) => {
    statements.push('BEGIN');
    try {
      const r = await cb(makeTx());
      statements.push('COMMIT');
      return r;
    } catch (e) {
      statements.push('ROLLBACK');
      throw e;
    }
  };
  sql.options = { parsers: {}, serializers: {} };
  return sql;
}

function fakeRuntime() {
  const app = fakeSql('runtime-app');
  const sys = fakeSql('runtime-sys');
  const calls = { connection: 0 };
  const runtime = {
    database: {
      getConnection: () => {
        calls.connection += 1;
        return app;
      },
      getSystemConnection: () => {
        calls.connection += 1;
        return sys;
      },
      hasSystemConnection: () => true,
    },
  };
  /** Statements and connection requests that reached the runtime database. */
  const touched = () => calls.connection + app.statements.length + sys.statements.length;
  return { runtime, touched };
}

function fakeTarget(id: string) {
  const app = fakeSql(`${id}-app`);
  const sys = fakeSql(`${id}-sys`);
  const target: DatabaseTarget = {
    id,
    connection: (role) => (role === 'system' ? sys : app),
    hasSystemConnection: () => true,
  };
  return { target, app, sys };
}

const A = fakeTarget('target-a');
const B = fakeTarget('target-b');

/** Sites a and a2 live on target A, site b on target B. */
function twoTargetResolver(extra: Partial<DatabaseResolver<RuntimeContext>> = {}) {
  const resolve = vi.fn(async (_ctx: unknown, tenant: { siteId: string | null }, _host: string | null): Promise<DatabaseRoute> => {
    const target = tenant.siteId === 'site-b' ? B.target : A.target;
    return { target, generation: 7, fencing: 'none' };
  });
  const resolver: DatabaseResolver<RuntimeContext> = {
    resolve,
    targets: async () => [A.target, B.target],
    ...extra,
  };
  return { resolver, resolve };
}

interface Seen {
  db?: Database;
  probe?: unknown;
  error?: unknown;
}

function buildApp(opts: {
  runtime: unknown;
  siteId?: string;
  mw?: 'db' | 'system';
  probe?: (c: Context<AppEnv>) => unknown | Promise<unknown>;
}) {
  const seen: Seen = {};
  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    c.set('runtime', opts.runtime as AppEnv['Variables']['runtime']);
    if (opts.siteId) c.set('siteId', opts.siteId);
    await next();
  });
  app.use('*', opts.mw === 'system' ? withSystemDb() : withDb());
  app.get('*', async (c) => {
    seen.db = c.get('db');
    seen.probe = await opts.probe?.(c);
    return c.json({ ok: true });
  });
  app.onError(appErrorHandler);
  return { app, seen };
}

const PROD = { LUMIBASE_ENV: 'production' };
const ENFORCE = { LUMIBASE_ENV: 'production', LUMIBASE_DB_RLS: 'enforce' };

const run = (db: Database | undefined, text = 'select 1') =>
  (dbClientOf(db) as Sql).unsafe(text) as Promise<unknown>;

async function errorCode(res: Response): Promise<string | undefined> {
  return ((await res.json()) as { errors?: { code: string }[] }).errors?.[0]?.code;
}

afterEach(() => {
  resetPlatformSeamsForTests();
  setDatabaseResolveTimeoutForTests();
  for (const t of [A, B]) {
    t.app.statements.length = 0;
    t.sys.statements.length = 0;
  }
  vi.restoreAllMocks();
});

describe('database seam not registered — unchanged', () => {
  it('uses the runtime connection directly, one connection request, no route on the context', async () => {
    const { runtime, touched } = fakeRuntime();
    const { app, seen } = buildApp({
      runtime,
      siteId: 'site-a',
      probe: (c) => c.get('databaseRoute'),
    });
    expect((await app.request('/', {}, PROD)).status).toBe(200);
    expect((dbClientOf(seen.db) as Sql).label).toBe('runtime-app');
    expect(seen.probe).toBeUndefined();
    expect(touched()).toBe(1);
    await run(seen.db);
    expect(touched()).toBe(2);
  });
});

describe('database seam registered — routing', () => {
  it('routes site a to target A only, through withDb, scopedDbFor and systemDbFor; resolves once', async () => {
    const { resolver, resolve } = twoTargetResolver();
    registerPlatformSeams({ database: resolver });
    const { runtime, touched } = fakeRuntime();
    const { app, seen } = buildApp({
      runtime,
      siteId: 'site-a',
      probe: async (c) => {
        await run(c.get('db'), 'select app');
        await run(scopedDbFor(c, 'site-a'), 'select scoped');
        await run(systemDbFor(c), 'select system');
        return null;
      },
    });
    expect((await app.request('/', { headers: { host: 'A.example.com:443' } }, PROD)).status).toBe(200);
    expect((dbClientOf(seen.db) as Sql).label).toBe('target-a-app');
    expect(A.app.statements).toEqual(['select app', 'select scoped']);
    expect(A.sys.statements).toEqual(['select system']);
    expect(B.app.statements).toEqual([]);
    expect(B.sys.statements).toEqual([]);
    expect(touched()).toBe(0);
    expect(resolve).toHaveBeenCalledOnce();
    expect(resolve.mock.calls[0]![1]).toEqual({ siteId: 'site-a', organizationId: null });
    expect(resolve.mock.calls[0]![2]).toBe('a.example.com');
  });

  it('routes site b to target B only', async () => {
    registerPlatformSeams({ database: twoTargetResolver().resolver });
    const { runtime, touched } = fakeRuntime();
    const { app } = buildApp({
      runtime,
      siteId: 'site-b',
      probe: async (c) => {
        await run(c.get('db'));
        await run(systemDbFor(c));
      },
    });
    expect((await app.request('/', {}, PROD)).status).toBe(200);
    expect(B.app.statements).toEqual(['select 1']);
    expect(B.sys.statements).toEqual(['select 1']);
    expect(A.app.statements).toEqual([]);
    expect(touched()).toBe(0);
  });

  it('enforce: the request and scoped dbs are site-scoped on target A, the system db is target A system', async () => {
    registerPlatformSeams({ database: twoTargetResolver().resolver });
    const { runtime, touched } = fakeRuntime();
    const { app, seen } = buildApp({
      runtime,
      siteId: 'site-a',
      probe: (c) => ({ scoped: scopedDbFor(c, 'site-a'), system: systemDbFor(c) }),
    });
    expect((await app.request('/', {}, ENFORCE)).status).toBe(200);
    expect(scopedSiteIdOf(dbClientOf(seen.db))).toBe('site-a');
    const probe = seen.probe as { scoped: Database; system: Database };
    expect(probe.scoped).toBe(seen.db);
    expect((dbClientOf(probe.system) as Sql).label).toBe('target-a-sys');
    await run(seen.db);
    expect(A.app.statements).toEqual(['BEGIN', "SELECT set_config('app.site_id', ?, true)", 'select 1', 'COMMIT']);
    expect(touched()).toBe(0);
  });

  it('refuses scopedDbFor for a site not admitted to this request (503)', async () => {
    registerPlatformSeams({ database: twoTargetResolver().resolver });
    const { runtime, touched } = fakeRuntime();
    const { app } = buildApp({ runtime, siteId: 'site-a', probe: (c) => scopedDbFor(c, 'site-b') });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const res = await app.request('/', {}, PROD);
    expect(res.status).toBe(503);
    expect(await errorCode(res)).toBe('DATABASE_UNAVAILABLE');
    expect(touched()).toBe(0);
  });

  it('routeSiteDatabase admits a site on the same target and refuses one on another target', async () => {
    registerPlatformSeams({ database: twoTargetResolver().resolver });
    const { runtime, touched } = fakeRuntime();
    const results: string[] = [];
    const { app } = buildApp({
      runtime,
      siteId: 'site-a',
      probe: async (c) => {
        await routeSiteDatabase(c, 'site-a2');
        await run(scopedDbFor(c, 'site-a2'), 'select a2');
        results.push('a2 ok');
        await routeSiteDatabase(c, 'site-b').catch((err: unknown) => {
          results.push(err instanceof DatabaseUnavailable ? 'b refused' : 'b other');
        });
      },
    });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect((await app.request('/', {}, PROD)).status).toBe(200);
    expect(results).toEqual(['a2 ok', 'b refused']);
    expect(A.app.statements).toEqual(['select a2']);
    expect(B.app.statements).toEqual([]);
    expect(touched()).toBe(0);
  });

  it('organizationScopedDbFor stays on the request target', async () => {
    registerPlatformSeams({ database: twoTargetResolver().resolver });
    const { runtime } = fakeRuntime();
    const { app, seen } = buildApp({ runtime, siteId: 'site-b', probe: (c) => organizationScopedDbFor(c, 'org-1') });
    expect((await app.request('/', {}, ENFORCE)).status).toBe(200);
    await run(seen.probe as Database);
    expect(B.app.statements).toContain('select 1');
    expect(A.app.statements).toEqual([]);
  });

  it('withSystemDb routes through the resolver too', async () => {
    registerPlatformSeams({ database: twoTargetResolver().resolver });
    const { runtime, touched } = fakeRuntime();
    const { app, seen } = buildApp({ runtime, siteId: 'site-b', mw: 'system' });
    expect((await app.request('/', {}, PROD)).status).toBe(200);
    expect((dbClientOf(seen.db) as Sql).label).toBe('target-b-sys');
    expect(touched()).toBe(0);
  });
});

describe('database seam registered — fails closed', () => {
  const malformed: Array<[string, () => Promise<unknown>]> = [
    ['throws', () => Promise.reject(new Error('catalog down'))],
    ['returns null', () => Promise.resolve(null)],
    ['returns undefined', () => Promise.resolve(undefined)],
    ['returns a target without connection()', () => Promise.resolve({ target: { id: 'x', hasSystemConnection: () => true }, generation: 1, fencing: 'none' })],
    ['returns a target without an id', () => Promise.resolve({ target: { connection: () => fakeSql('x'), hasSystemConnection: () => true }, generation: 1, fencing: 'none' })],
    ['returns a non-numeric generation', () => Promise.resolve({ target: A.target, generation: '7', fencing: 'none' })],
    ['returns an unknown fencing', () => Promise.resolve({ target: A.target, generation: 1, fencing: 'maybe' })],
    ['returns a bare target (no route)', () => Promise.resolve(A.target)],
  ];

  for (const mw of ['db', 'system'] as const) {
    for (const env of [PROD, { LUMIBASE_ENV: 'development' }]) {
      it.each(malformed)(`%s → 503, zero work on the runtime database (${mw}, ${env.LUMIBASE_ENV})`, async (_name, answer) => {
        registerPlatformSeams({
          database: { resolve: answer as DatabaseResolver<RuntimeContext>['resolve'], targets: async () => [] },
        });
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const { runtime, touched } = fakeRuntime();
        const handler = vi.fn();
        const { app } = buildApp({ runtime, siteId: 'site-a', mw, probe: handler });
        const res = await app.request('/', {}, env);
        expect(res.status).toBe(503);
        expect(await errorCode(res)).toBe('DATABASE_UNAVAILABLE');
        expect(handler).not.toHaveBeenCalled();
        expect(touched()).toBe(0);
      });
    }
  }

  it('times out → 503, zero work on the runtime database', async () => {
    setDatabaseResolveTimeoutForTests(20);
    registerPlatformSeams({
      database: { resolve: () => new Promise<DatabaseRoute>(() => undefined), targets: async () => [] },
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { runtime, touched } = fakeRuntime();
    const { app } = buildApp({ runtime, siteId: 'site-a' });
    const res = await app.request('/', {}, PROD);
    expect(res.status).toBe(503);
    expect(await errorCode(res)).toBe('DATABASE_UNAVAILABLE');
    expect(touched()).toBe(0);
  });

  it('a StaleRoute thrown by resolve answers 409', async () => {
    registerPlatformSeams({
      database: { resolve: () => Promise.reject(new StaleRoute()), targets: async () => [] },
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { runtime, touched } = fakeRuntime();
    const { app } = buildApp({ runtime, siteId: 'site-a' });
    const res = await app.request('/', {}, PROD);
    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe('STALE_ROUTE');
    expect(touched()).toBe(0);
  });

  it('systemDbFor without a routed request refuses instead of opening the runtime db', async () => {
    registerPlatformSeams({ database: twoTargetResolver().resolver });
    const { runtime, touched } = fakeRuntime();
    const app = new Hono<AppEnv>();
    app.use('*', async (c, next) => {
      c.set('runtime', runtime as unknown as AppEnv['Variables']['runtime']);
      await next();
    });
    app.get('*', (c) => {
      systemDbFor(c);
      return c.json({ ok: true });
    });
    app.onError(appErrorHandler);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const res = await app.request('/', {}, PROD);
    expect(res.status).toBe(503);
    expect(touched()).toBe(0);
  });
});

describe('database seam registered — fencing and guards', () => {
  function fencedResolver(opts: {
    guards?: boolean;
    generation?: number | null;
    guardError?: Error;
  }) {
    const calls: Array<{ kind: 'read' | 'write'; scope: GuardScope; generation: number | null }> = [];
    const guard = (kind: 'read' | 'write') => async (tx: unknown, scope: GuardScope, generation: number | null) => {
      calls.push({ kind, scope, generation });
      await (tx as { unsafe: (t: string) => PromiseLike<unknown> }).unsafe(`guard-${kind}`);
      if (opts.guardError) throw opts.guardError;
    };
    const resolver: DatabaseResolver<RuntimeContext> = {
      resolve: async () => ({ target: A.target, generation: opts.generation === undefined ? 3 : opts.generation, fencing: 'required' }),
      targets: async () => [A.target],
      ...(opts.guards === false ? {} : { guardWrite: guard('write'), guardRead: guard('read') }),
    };
    return { resolver, calls };
  }

  it("fencing 'required' without guards → 503 before any query", async () => {
    registerPlatformSeams({ database: fencedResolver({ guards: false }).resolver });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { runtime, touched } = fakeRuntime();
    const { app } = buildApp({ runtime, siteId: 'site-a' });
    const res = await app.request('/', {}, PROD);
    expect(res.status).toBe(503);
    expect(await errorCode(res)).toBe('DATABASE_UNAVAILABLE');
    expect(A.app.statements).toEqual([]);
    expect(touched()).toBe(0);
  });

  it("fencing 'required' with a null generation → 503 before any query", async () => {
    registerPlatformSeams({ database: fencedResolver({ generation: null }).resolver });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { runtime } = fakeRuntime();
    const { app } = buildApp({ runtime, siteId: 'site-a' });
    expect((await app.request('/', {}, PROD)).status).toBe(503);
    expect(A.app.statements).toEqual([]);
  });

  it('runs the guard first in each transaction, with the site scope and the route generation', async () => {
    const { resolver, calls } = fencedResolver({});
    registerPlatformSeams({ database: resolver });
    const { runtime } = fakeRuntime();
    const { app, seen } = buildApp({
      runtime,
      siteId: 'site-a',
      probe: async (c) => {
        await run(c.get('db'), 'select 1');
        await run(c.get('db'), 'update t set a = 1');
        await run(systemDbFor(c), 'delete from t');
      },
    });
    expect((await app.request('/', {}, PROD)).status).toBe(200);
    expect(isGuardedSql(dbClientOf(seen.db))).toBe(true);
    expect(A.app.statements).toEqual([
      'BEGIN', 'guard-read', 'select 1', 'COMMIT',
      'BEGIN', 'guard-write', 'update t set a = 1', 'COMMIT',
    ]);
    expect(A.sys.statements).toEqual(['BEGIN', 'guard-write', 'delete from t', 'COMMIT']);
    expect(calls).toEqual([
      { kind: 'read', scope: { siteId: 'site-a' }, generation: 3 },
      { kind: 'write', scope: { siteId: 'site-a' }, generation: 3 },
      { kind: 'write', scope: { siteId: 'site-a' }, generation: 3 },
    ]);
  });

  it('a StaleRoute guard error rolls back and answers 409', async () => {
    registerPlatformSeams({ database: fencedResolver({ guardError: new StaleRoute() }).resolver });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { runtime } = fakeRuntime();
    const { app } = buildApp({ runtime, siteId: 'site-a', probe: (c) => run(c.get('db'), 'update t set a = 1') });
    const res = await app.request('/', {}, PROD);
    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe('STALE_ROUTE');
    expect(A.app.statements).toEqual(['BEGIN', 'guard-write', 'ROLLBACK']);
  });

  it.each([
    ['DatabaseUnavailable', new DatabaseUnavailable('blocked')],
    ['an untyped error', new Error('lock timeout')],
  ])('a guard throwing %s rolls back and answers 503', async (_name, error) => {
    registerPlatformSeams({ database: fencedResolver({ guardError: error }).resolver });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { runtime } = fakeRuntime();
    const { app } = buildApp({ runtime, siteId: 'site-a', probe: (c) => run(c.get('db')) });
    const res = await app.request('/', {}, PROD);
    expect(res.status).toBe(503);
    expect(await errorCode(res)).toBe('DATABASE_UNAVAILABLE');
    expect(A.app.statements).toEqual(['BEGIN', 'guard-read', 'ROLLBACK']);
  });

  it("fencing 'required' on a site-less request refuses every statement (affected sites unknown)", async () => {
    const { resolver, calls } = fencedResolver({});
    registerPlatformSeams({ database: resolver });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { runtime } = fakeRuntime();
    const { app } = buildApp({ runtime, probe: (c) => run(c.get('db')) });
    const res = await app.request('/', {}, PROD);
    expect(res.status).toBe(503);
    expect(calls).toEqual([]);
    expect(A.app.statements).toEqual(['BEGIN', 'ROLLBACK']);
  });

  it("fencing 'none' without guards: the connection is used unwrapped", async () => {
    registerPlatformSeams({ database: twoTargetResolver().resolver });
    const { runtime } = fakeRuntime();
    const { app, seen } = buildApp({ runtime, siteId: 'site-a' });
    expect((await app.request('/', {}, PROD)).status).toBe(200);
    expect(isGuardedSql(dbClientOf(seen.db))).toBe(false);
    await run(seen.db);
    expect(A.app.statements).toEqual(['select 1']);
  });
});
