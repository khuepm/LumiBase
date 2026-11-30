import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { DatabaseResolver, DatabaseRoute, DatabaseTarget } from '@lumibase/contracts/platform';
import { schema } from '@lumibase/database';
import type { RuntimeContext } from '@lumibase/runtime';
import { drizzle } from 'drizzle-orm/postgres-js';
import type postgres from 'postgres';
import type { AppEnv } from '../../../env';
import { dbClientOf } from '../../../middleware/db';
import { withInstanceBootstrapDb } from '../../../middleware/instance-bootstrap-db';
import { registerPlatformSeams, resetPlatformSeamsForTests } from '../../../platform/registry';
import { setupRouter } from '../routes';
import { runSetupTokenStartup } from '../startup';

/**
 * Setup is instance bootstrap: the setup-token startup (`serve.ts` →
 * `runSetupTokenStartup`, on `runtime.database.getSystemConnection()`) and
 * the `/api/v1/setup/*` routes must use the same database, also when a
 * database resolver is registered — whose tenantless route would be refused
 * under `fencing: 'required'`.
 *
 * Every connection is a recording fake postgres.js client; nothing connects.
 */

type Sql = ((strings: TemplateStringsArray, ...values: unknown[]) => PromiseLike<unknown>) & {
  label: string;
  statements: string[];
  unsafe: (text: string) => PromiseLike<unknown>;
  begin: (cb: (tx: unknown) => unknown) => Promise<unknown>;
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
  sql.begin = async (cb) => {
    const tx = ((strings: TemplateStringsArray) => lazy(strings.join('?'))) as unknown as Record<string, unknown>;
    tx.unsafe = (text: string) => lazy(text);
    return cb(tx);
  };
  sql.options = { parsers: {}, serializers: {} };
  return sql;
}

function fakeRuntime() {
  const app = fakeSql('runtime-app');
  const sys = fakeSql('runtime-sys');
  const runtime = {
    database: {
      getConnection: () => app,
      getSystemConnection: () => sys,
      hasSystemConnection: () => true,
    },
  } as unknown as RuntimeContext;
  return { runtime, app, sys };
}

/** A resolver whose routes require fencing: a tenantless request is refused. */
function registerFencedResolver() {
  const target = fakeSql('target');
  const t: DatabaseTarget = { id: 't', connection: () => target, hasSystemConnection: () => true };
  const resolve = vi.fn(async (): Promise<DatabaseRoute> => ({ target: t, generation: 1, fencing: 'required' }));
  const guard = vi.fn(async () => undefined);
  const resolver: DatabaseResolver<RuntimeContext> = { resolve, targets: async () => [t], guardWrite: guard, guardRead: guard };
  registerPlatformSeams({ database: resolver });
  return { resolve, target };
}

function setupApp(runtime: RuntimeContext) {
  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    c.set('runtime', runtime);
    await next();
  });
  app.route('/api/v1/setup', setupRouter);
  return app;
}

afterEach(() => {
  resetPlatformSeamsForTests();
  vi.restoreAllMocks();
});

describe('setup routes and the setup-token startup share the instance database', () => {
  it('under a resolver with required fencing, startup and /setup/* hit the runtime system connection', async () => {
    const { resolve, target } = registerFencedResolver();
    const { runtime, sys, app: runtimeApp } = fakeRuntime();

    // What serve.ts does at boot.
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await runSetupTokenStartup({
      db: drizzle(runtime.database.getSystemConnection() as postgres.Sql, { schema }),
      env: { LUMIBASE_REQUIRE_SETUP_TOKEN: 'true' },
    }).catch(() => undefined);
    const fromStartup = sys.statements.length;
    expect(sys.statements.join('\n')).toContain('lumibase_system_state');

    const http = setupApp(runtime);
    const state = await http.request('/api/v1/setup/state', { headers: { 'x-forwarded-for': '203.0.113.7' } }, {});
    expect(state.status).toBe(200);
    expect(sys.statements.length).toBeGreaterThan(fromStartup);
    expect(sys.statements.slice(fromStartup).join('\n')).toContain('lumibase_users');

    // /setup/complete passes the db middleware too (a bad body is a 400, not a 503 refusal).
    const complete = await http.request('/api/v1/setup/complete', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.8' },
      body: JSON.stringify({}),
    }, {});
    expect(complete.status).toBe(400);

    expect(resolve).not.toHaveBeenCalled();
    expect(target.statements).toEqual([]);
    expect(runtimeApp.statements).toEqual([]);
  });

  it('withInstanceBootstrapDb sets db and systemDb to the runtime system connection under a resolver', async () => {
    registerFencedResolver();
    const { runtime, sys } = fakeRuntime();
    const app = new Hono<AppEnv>();
    app.use('*', async (c, next) => {
      c.set('runtime', runtime);
      await next();
    });
    app.use('*', withInstanceBootstrapDb());
    app.get('/', (c) =>
      c.json({ db: dbClientOf(c.get('db')) === sys, systemDb: dbClientOf(c.get('systemDb')) === sys }),
    );
    expect(await (await app.request('/')).json()).toEqual({ db: true, systemDb: true });
  });

  it('withInstanceBootstrapDb refuses (503) under a resolver when there is no runtime', async () => {
    registerFencedResolver();
    const app = new Hono<AppEnv>();
    app.use('*', withInstanceBootstrapDb());
    app.get('/', (c) => c.text('reached'));
    const res = await app.request('/');
    expect(res.status).toBe(503);
  });

  it('without a resolver it is withSystemDb(): the runtime system connection', async () => {
    const { runtime, sys } = fakeRuntime();
    const app = new Hono<AppEnv>();
    app.use('*', async (c, next) => {
      c.set('runtime', runtime);
      await next();
    });
    app.use('*', withInstanceBootstrapDb());
    app.get('/', (c) => c.json({ db: dbClientOf(c.get('db')) === sys }));
    expect(await (await app.request('/')).json()).toEqual({ db: true });
  });
});
