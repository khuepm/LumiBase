import { environments, featureChanges, settings, sites, users, type Database } from '@lumibase/database';
import { MemoryCacheProvider } from '@lumibase/runtime';
import { eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../../__tests__/helpers/db-harness';
import type { AppEnv, AuthPrincipal } from '../../../env';
import { environmentsRouter } from '../../../routes/environments';
import { resetReleaseFlagStateForTests } from '../../release-flags/service';
import { featureCatalogRouter } from '..';

/**
 * The operating contract from end to end, over the real routes: discover,
 * preflight, enable, modify, verify, disable, roll back. What a feature stored
 * while it was on is still there after it was off.
 */

const SITE = 'fc-lifecycle', CHILD = 'fc-lifecycle-env';
const ENV = { LUMIBASE_VERSION: '2.7.0', LUMIBASE_RELEASE_FLAGS: 'content-environments=on,feature-lifecycle.agent-writes=on' };

describe.skipIf(!hasDbIntegrationUrl)('the life of a feature', () => {
  let db: Database, userId = '';

  async function call(method: string, path: string, body?: unknown, env: Record<string, string> = ENV) {
    const app = new Hono<AppEnv>();
    app.use('*', async (c, next) => {
      c.set('db', db);
      c.set('siteId', SITE);
      c.set('auth', { type: 'user', userId, email: 'life@fc.test', roles: ['admin'], raw: { dev: true } } as AuthPrincipal);
      c.set('runtime', { cache: new MemoryCacheProvider(), runtime: 'docker' } as unknown as AppEnv['Variables']['runtime']);
      await next();
    });
    app.route('/catalog', featureCatalogRouter);
    app.route('/environments', environmentsRouter);
    const res = await app.request(path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }, env);
    return { status: res.status, body: (await res.json()) as any };
  }
  const ok = async (method: string, path: string, body?: unknown) => {
    const res = await call(method, path, body);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body.data;
  };
  /** Preflight, then the change with the fingerprint it returned. */
  async function change(feature: string, input: Record<string, unknown>) {
    const preflight = await ok('POST', `/catalog/features/${feature}/preflight`, { change: input });
    expect(preflight).toMatchObject({ ok: true });
    return ok('POST', `/catalog/features/${feature}/changes`, { ...input, reason: 'lifecycle', expectedFingerprint: preflight.fingerprint });
  }
  const undo = (id: string) => ok('POST', `/catalog/changes/${id}/rollback`, { reason: 'lifecycle' });
  const codes = (result: { findings: { code: string }[] }) => result.findings.map((f) => f.code);

  beforeAll(async () => {
    db = await connectDbIntegration('feature-lifecycle');
    const org = sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`;
    await db.insert(sites).values([SITE, CHILD].map((id) => ({ id, name: id, organizationId: org }))).onConflictDoNothing();
    userId = (await db.insert(users).values({ email: 'life@fc.test', status: 'active' }).returning({ id: users.id }))[0]!.id;
  });
  afterAll(async () => {
    if (!db) return;
    for (const id of [SITE, CHILD]) await db.delete(sites).where(eq(sites.id, id));
    await db.delete(users).where(eq(users.id, userId));
  });
  beforeEach(async () => {
    resetReleaseFlagStateForTests();
    for (const table of [settings, featureChanges, environments]) await db.delete(table).where(eq(table.siteId, SITE));
  });

  it('content-environments: on, off and on again, with its environments intact', async () => {
    const found = (await ok('GET', '/catalog')).find((f: { key: string }) => f.key === 'content-environments');
    expect(found).toMatchObject({ enabled: false, flag: { released: true, siteValue: null } });
    expect((await call('GET', '/environments')).status).toBe(404);
    expect(codes(await ok('GET', '/catalog/features/content-environments/verify'))).toEqual(['FEATURE_DISABLED_NOTHING_TO_VERIFY']);

    const on = await change('content-environments', { flags: { 'content-environments': true } });
    expect(on.feature.enabled).toBe(true);
    expect(await ok('GET', '/catalog/features/content-environments/verify')).toMatchObject({ ok: true, findings: [] });
    await db.insert(environments).values({ siteId: SITE, environmentSiteId: CHILD, key: 'staging', name: 'Staging', status: 'ready' });
    const listed = await ok('GET', '/environments');
    expect(listed).toMatchObject([{ key: 'staging' }]);

    const off = await change('content-environments', { flags: { 'content-environments': false } });
    expect((await call('GET', '/environments')).status).toBe(404);
    await undo(off.change.id);
    expect(await ok('GET', '/environments')).toEqual(listed);
    expect((await ok('GET', '/catalog/changes?feature=content-environments')).map((c: { kind: string }) => c.kind)).toEqual(['rollback', 'change', 'change']);
  });

  it('is not offered while the deployment has not released it', async () => {
    const res = await call('POST', '/catalog/features/content-environments/preflight', { change: { flags: { 'content-environments': true } } }, {});
    expect(res.body.data).toMatchObject({ ok: false });
    expect(codes(res.body.data)).toEqual(['FLAG_NOT_RELEASED']);
  });

  it('ai-decisions: a config value is changed and undone', async () => {
    const hint = await ok('POST', '/catalog/features/ai-decisions/preflight', { change: { flags: { 'ai-decisions.flows': true } } });
    expect(codes(hint)).toEqual(['AI_DECISIONS_NOT_OPTED_IN']);
    const { change: made } = await change('ai-decisions', { flags: { 'ai-decisions.flows': true }, config: { enabled: true } });
    expect(await ok('GET', '/catalog/features/ai-decisions/verify')).toMatchObject({ ok: true, findings: [] });
    const { feature } = await undo(made.id);
    expect(feature.config).toMatchObject([{ id: 'enabled', value: false, isDefault: true }]);
  });

  it('feature-lifecycle: its own switch, with the history intact', async () => {
    const own = async () => (await ok('GET', '/catalog/features/feature-lifecycle')).subFlags[0];
    expect(await ok('GET', '/catalog/features/feature-lifecycle/verify')).toMatchObject({ ok: true });
    const on = await change('feature-lifecycle', { flags: { 'feature-lifecycle.agent-writes': true } });
    expect(await own()).toMatchObject({ enabled: true, humanOnly: true, agentProposable: false });
    const off = await change('feature-lifecycle', { flags: { 'feature-lifecycle.agent-writes': false } });
    expect(await own()).toMatchObject({ enabled: false });
    await undo(off.change.id);
    expect(await own()).toMatchObject({ enabled: true });
    expect((await ok('GET', '/catalog/changes')).map((c: { id: string }) => c.id)).toEqual(expect.arrayContaining([on.change.id, off.change.id]));
  });
});
