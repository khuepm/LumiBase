import { and, eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { Hono } from 'hono';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { environmentLineage, environmentMergeRuns, environments, items, schema, settings, users, type Database } from '@lumibase/database';
import { createSiteScopedSql, MemoryCacheProvider } from '@lumibase/runtime';
import { connectDbIntegration, dbIntegrationUrl, hasDbIntegrationUrl } from '../../../__tests__/helpers/db-harness';
import type { AppEnv, AuthPrincipal } from '../../../env';
import { resetReleaseFlagStateForTests } from '../../../modules/release-flags/service';
import { environmentsRouter } from '../../../routes/environments';
import { createRlsTestDatabase, type RlsTestDatabase } from '../../../test-utils/rls-roles';
import { ItemService } from '../../item-service';
import { SchemaService } from '../../schema-service';
import { provisionSite } from '../../site-provisioning';
import { driveFork } from '../fork';
import { forgetEnvironmentSite } from '../isolation';
import { keyProvider } from './helpers';

/**
 * Cross-site security checklist, last item (#853): every query of the
 * environment feature runs under real row-level security. The request
 * connection is a NOSUPERUSER NOBYPASSRLS role scoped to the origin (as
 * `LUMIBASE_DB_RLS=enforce` serves a request); the fork worker and the
 * cross-site reads use the BYPASSRLS system role, as in production. The full
 * life cycle — fork, edit in the environment, dry-run, schema promote,
 * content promote, merge, run list, undo, delete — must work, and an
 * environment-scoped connection must never see the origin's environment rows.
 */

const ORIGIN = 'site_env_rls_origin';
const ADMIN = 'usr_env_rls_admin';

describe.skipIf(!hasDbIntegrationUrl)('Content Environments — under real RLS (DB integration)', () => {
  let fx: RlsTestDatabase;
  let ownerSql: ReturnType<typeof postgres>;
  let appSql: ReturnType<typeof postgres>;
  let sysSql: ReturnType<typeof postgres>;
  let owner: Database;
  let sys: Database;
  const cache = new MemoryCacheProvider();

  const scoped = (site: string) => drizzle(createSiteScopedSql(appSql, site), { schema }) as unknown as Database;
  const principal: AuthPrincipal = { type: 'user', userId: ADMIN, email: `${ADMIN}@x.dev`, roles: [], raw: {} };

  function app() {
    const a = new Hono<AppEnv>();
    a.use('*', async (c, next) => {
      (c as unknown as { env: Record<string, unknown> }).env = { LUMIBASE_RELEASE_FLAGS: 'content-environments=on' };
      c.set('db', scoped(ORIGIN));
      c.set('systemDb', sys);
      c.set('siteId', ORIGIN);
      c.set('auth', principal);
      c.set('runtime', { cache, keys: keyProvider } as unknown as AppEnv['Variables']['runtime']);
      await next();
    });
    a.route('/environments', environmentsRouter);
    a.onError((err, c) => c.json({ errors: [{ code: 'INTERNAL', message: String(err) }] }, 500));
    return a;
  }
  async function call(method: string, path: string, body?: unknown) {
    const res = await app().request(path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, json: (await res.json()) as { data?: unknown; errors?: Array<{ code: string; message?: string }> } };
  }

  beforeAll(async () => {
    await connectDbIntegration('environments-rls');
    fx = await createRlsTestDatabase(dbIntegrationUrl!);
    ownerSql = postgres(fx.ownerUrl, { max: 2, prepare: false, onnotice: () => {} });
    appSql = postgres(fx.appUrl, { max: 4, prepare: false, onnotice: () => {} });
    sysSql = postgres(fx.sysUrl, { max: 4, prepare: false, onnotice: () => {} });
    owner = drizzle(ownerSql, { schema }) as unknown as Database;
    sys = drizzle(sysSql, { schema }) as unknown as Database;
    resetReleaseFlagStateForTests();
    forgetEnvironmentSite();

    await owner.insert(users).values({ id: ADMIN, email: `${ADMIN}@x.dev`, status: 'active' });
    const organizationId = ((await owner.execute(sql`SELECT id FROM lumibase_organizations WHERE slug = 'default'`)) as unknown as Array<{ id: string }>)[0]!.id;
    await provisionSite(owner, { id: ORIGIN, name: ORIGIN, organizationId, creatorUserId: ADMIN });
    await owner.insert(settings).values({ siteId: ORIGIN, key: 'release.flags', value: { 'content-environments': true } });
    // The origin's own content is written through the app role, under RLS.
    const s = new SchemaService({ db: scoped(ORIGIN), siteId: ORIGIN });
    await s.createCollection({ name: 'posts', label: 'Posts', primaryKeyType: 'string' });
    await s.createField('posts', { name: 'title', type: 'string', interface: 'input' });
    await s.createField('posts', { name: 'body', type: 'string', interface: 'input' });
    const o = new ItemService({ db: scoped(ORIGIN), siteId: ORIGIN, keyProvider });
    await o.create('posts', { data: { id: 'hello', title: 'Hello', body: 'b0' } });
    await o.create('posts', { data: { id: 'bye', title: 'Bye', body: 'b0' } });
  }, 180_000);

  afterAll(async () => {
    forgetEnvironmentSite();
    await appSql?.end();
    await sysSql?.end();
    await ownerSql?.end();
    if (fx) await fx.drop();
  });

  it('the whole life cycle runs with the request role under RLS; an environment-scoped connection never sees the origin\'s rows', async () => {
    const created = await call('POST', '/environments', { key: 'rls', name: 'rls', contentScope: { mode: 'all' } });
    expect(created.status, JSON.stringify(created.json)).toBe(202);
    const view = created.json.data as { id: string; siteId: string };
    for (let i = 0; i < 100; i++) {
      const [row] = await sys.select().from(environments).where(eq(environments.id, view.id));
      if (row!.status === 'ready') break;
      expect(row!.status).not.toBe('failed');
      await driveFork({ db: sys, keyProvider }, view.id, 10_000);
    }
    const child = view.siteId;

    // The environment-scoped request role sees its own items, never the
    // origin's environment rows, lineage or runs.
    const envDb = scoped(child);
    expect((await envDb.select().from(items)).map((r) => r.siteId)).toEqual([child, child]);
    expect(await envDb.select().from(environments)).toEqual([]);
    expect((await envDb.select().from(environmentLineage)).every((l) => l.siteId === child)).toBe(true);
    // …and cannot write one either.
    await expect(envDb.insert(environments).values({ siteId: ORIGIN, environmentSiteId: child, key: 'forged', name: 'f', createdBy: ADMIN } as typeof environments.$inferInsert)).rejects.toThrow();

    // Edit in the environment (as its own scoped request would).
    const e = new ItemService({ db: envDb, siteId: child, keyProvider });
    await e.patch('posts', 'hello', { data: { title: 'Hello from env' } });
    await e.patch('posts', 'bye', { data: { body: 'env body' } });
    await e.create('posts', { data: { id: 'fresh', title: 'Fresh', body: 'x' } });
    await new SchemaService({ db: envDb, siteId: child }).createField('posts', { name: 'summary', type: 'string', interface: 'input' });

    const detail = await call('GET', '/environments/rls');
    expect(detail.status).toBe(200);
    expect(detail.json.data).toMatchObject({ status: 'ready' });

    const schemaDry = await call('POST', '/environments/rls/promote/schema', { dryRun: true });
    expect(schemaDry.status, JSON.stringify(schemaDry.json)).toBe(200);
    const schemaApply = await call('POST', '/environments/rls/promote/schema', { dryRun: false });
    expect(schemaApply.status, JSON.stringify(schemaApply.json)).toBe(200);

    const dry = await call('POST', '/environments/rls/promote/content', { dryRun: true, items: [{ collection: 'posts', itemId: 'fresh' }] });
    expect(dry.status, JSON.stringify(dry.json)).toBe(200);
    const promoted = await call('POST', '/environments/rls/promote/content', { dryRun: false, items: [{ collection: 'posts', itemId: 'fresh' }] });
    expect(promoted.status, JSON.stringify(promoted.json)).toBe(200);

    const merged = await call('POST', '/environments/rls/merge', { dryRun: false });
    expect(merged.status, JSON.stringify(merged.json)).toBe(200);
    const runId = (merged.json.data as { mergeRunId: string }).mergeRunId;

    const originRows = async () =>
      new Map((await scoped(ORIGIN).select().from(items).where(eq(items.siteId, ORIGIN))).map((r) => [r.id, r.data as Record<string, unknown>]));
    let o = await originRows();
    expect(o.get('fresh')).toMatchObject({ title: 'Fresh' });
    expect(o.get('hello')).toMatchObject({ title: 'Hello from env' });
    expect(o.get('bye')).toMatchObject({ body: 'env body' });

    const runs = await call('GET', '/environments/rls/merge-runs');
    expect(runs.status).toBe(200);
    expect((runs.json.data as Array<{ id: string }>).map((r) => r.id)).toContain(runId);
    const one = await call('GET', `/environments/rls/merge-runs/${runId}`);
    expect(one.status).toBe(200);

    const undo = await call('POST', `/environments/rls/merge-runs/${runId}/revert`, {});
    expect(undo.status, JSON.stringify(undo.json)).toBe(200);
    o = await originRows();
    expect(o.get('hello')).toMatchObject({ title: 'Hello' });
    expect(o.get('bye')).toMatchObject({ body: 'b0' });

    // Run rows belong to the origin only.
    expect(await envDb.select().from(environmentMergeRuns)).toEqual([]);
    expect((await scoped(ORIGIN).select().from(environmentMergeRuns)).length).toBeGreaterThan(0);

    const del = await call('DELETE', '/environments/rls');
    expect(del.status).toBe(200);
    expect(await sys.select().from(environments).where(and(eq(environments.siteId, ORIGIN), eq(environments.key, 'rls')))).toEqual([]);
    expect((await originRows()).size).toBe(3);
  });
});
