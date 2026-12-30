import { auditLog, featureChanges, settings, sites, users, type Database } from '@lumibase/database';
import { MemoryCacheProvider } from '@lumibase/runtime';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../../__tests__/helpers/db-harness';
import type { AppEnv, AuthPrincipal } from '../../../env';
import app from '../../../index';
import { isControlPlanePath } from '../../../middleware/control-plane-access-guard';
import { setRuntimeFactory } from '../../../middleware/runtime';
import { releaseFlagsRouter } from '../../release-flags/routes';
import { resetReleaseFlagStateForTests } from '../../release-flags/service';
import { featureCatalogRouter } from '..';

/** `/api/v1/system/feature-catalog` and `PUT /release-flags/site`: who may do what, the error codes, and the full cycle. */

const A = 'fc-routes-a', B = 'fc-routes-b';
const ROOT = '/system/feature-catalog';
type Json = { data: any; meta?: { nextCursor: string | null }; errors: { code: string; meta?: any }[] };

describe.skipIf(!hasDbIntegrationUrl)('feature catalog routes', () => {
  let db: Database, userId = '', memberId = '';
  const person = (): AuthPrincipal => ({ type: 'user', userId, email: 'admin@fc.test', roles: ['admin'], raw: { dev: true } });
  const apiKey = (): AuthPrincipal => ({ type: 'api_key', apiKeyId: 'key-1', roles: ['admin'], raw: { dev: true } });
  const oauth = (): AuthPrincipal => ({ ...person(), oauth: { clientId: 'c' } }) as unknown as AuthPrincipal;
  const member = (): AuthPrincipal => ({ type: 'user', userId: memberId, email: 'member@fc.test', roles: [], raw: {} });
  const anonymous = (): AuthPrincipal => ({ type: 'anonymous', roles: [], raw: {} }) as unknown as AuthPrincipal;

  /** The routers alone: what they refuse without the guards mounted in front of them. */
  async function call(principal: AuthPrincipal, method: string, path: string, body?: unknown, siteId = A) {
    const a = new Hono<AppEnv>();
    a.use('*', async (c, next) => {
      c.set('db', db);
      c.set('siteId', siteId);
      c.set('auth', principal);
      c.set('runtime', { cache: new MemoryCacheProvider(), runtime: 'docker' } as unknown as AppEnv['Variables']['runtime']);
      await next();
    });
    a.route(ROOT, featureCatalogRouter);
    a.route('/release-flags', releaseFlagsRouter);
    const res = await a.request(path, {
      method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
    }, { LUMIBASE_VERSION: '2.7.0' });
    return { status: res.status, body: (await res.json()) as Json };
  }
  const change = (principal: AuthPrincipal, feature: string, body: Record<string, unknown>, site?: string) =>
    call(principal, 'POST', `${ROOT}/features/${feature}/changes`, { reason: 'test', ...body }, site);
  const refusal = (res: { status: number; body: Json }) => [res.status, res.body.errors[0]!.code];
  const history = () => db.select().from(featureChanges).where(eq(featureChanges.siteId, A)).orderBy(asc(featureChanges.id));

  beforeAll(async () => {
    db = await connectDbIntegration('feature-catalog-routes');
    const org = sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`;
    await db.insert(sites).values([A, B].map((id) => ({ id, name: id, organizationId: org }))).onConflictDoNothing();
    const made = await db.insert(users).values([
      { email: 'admin@fc.test', status: 'active' }, { email: 'member@fc.test', status: 'active' },
    ]).returning({ id: users.id });
    [userId, memberId] = made.map((u) => u.id) as [string, string];
  });
  afterAll(async () => {
    setRuntimeFactory(null);
    if (!db) return;
    await db.delete(auditLog).where(inArray(auditLog.siteId, [A, B]));
    await db.delete(users).where(inArray(users.id, [userId, memberId]));
    await db.delete(sites).where(inArray(sites.id, [A, B]));
  });
  beforeEach(async () => {
    resetReleaseFlagStateForTests();
    await db.delete(settings).where(inArray(settings.siteId, [A, B]));
    await db.delete(featureChanges).where(inArray(featureChanges.siteId, [A, B]));
  });

  const ROUTES = [
    ['GET', ROOT], ['GET', `${ROOT}/features/content-os-mcp`], ['POST', `${ROOT}/features/content-os-mcp/preflight`],
    ['GET', `${ROOT}/features/content-os-mcp/verify`], ['POST', `${ROOT}/features/content-os-mcp/changes`],
    ['GET', `${ROOT}/changes`], ['POST', `${ROOT}/changes/x/rollback`],
  ] as const;

  it.each(ROUTES)('%s %s: site admins only', async (method, path) => {
    const body = method === 'POST' ? { flags: { 'content-os.mcp': true }, reason: 'r' } : undefined;
    for (const who of [member(), anonymous()]) expect(refusal(await call(who, method, path, body))).toEqual([403, 'FORBIDDEN']);
    expect(await history()).toEqual([]);
  });

  it('is mounted behind the authenticated chain and the control-plane guard, next to the public version route', async () => {
    setRuntimeFactory(() => ({ cache: new MemoryCacheProvider() }) as never);
    const env = { LUMIBASE_RUNTIME: 'docker', LUMIBASE_VERSION: '2.7.0' } as AppEnv['Bindings'];
    for (const [method, path] of ROUTES) {
      expect(isControlPlanePath(`/api/v1${path}`), path).toBe(true);
      const res = await app.request(`/api/v1${path}`, { method }, env);
      expect([res.status, ((await res.json()) as Json).errors[0]!.code], path).toEqual([400, 'TENANT_REQUIRED']);
    }
    expect((await app.request('/api/v1/system/version', {}, env)).status).toBe(200);
  });

  it('one full cycle: list, preflight, change, verify, history, rollback', async () => {
    const list = await call(person(), 'GET', ROOT);
    expect(list.body.data.find((f: any) => f.key === 'content-os-mcp')).toMatchObject({ enabled: false, flag: { key: 'content-os.mcp', siteValue: null } });
    const wanted = { flags: { 'content-os.mcp': true } };
    const pre = await call(person(), 'POST', `${ROOT}/features/content-os-mcp/preflight`, { change: wanted });
    expect(pre.body.data).toMatchObject({ ok: true, findings: [], effective: { enabled: true } });
    expect(await db.select().from(settings).where(eq(settings.siteId, A))).toEqual([]);

    const made = await change(person(), 'content-os-mcp', { ...wanted, expectedFingerprint: pre.body.data.fingerprint });
    expect(made.status).toBe(200);
    expect(made.body.data).toMatchObject({
      feature: { enabled: true }, change: { source: 'rest_catalog', actorType: 'user', actorUserId: userId, reason: 'test', cmsVersion: '2.7.0' },
    });
    expect((await call(person(), 'GET', `${ROOT}/features/content-os-mcp/verify`)).body.data).toMatchObject({ ok: true, findings: [] });

    const { id } = made.body.data.change;
    const undone = await call(person(), 'POST', `${ROOT}/changes/${id}/rollback`, { reason: 'undo' });
    expect(undone.body.data).toMatchObject({ feature: { enabled: false }, change: { kind: 'rollback', revertsChangeId: id } });
    const page = await call(person(), 'GET', `${ROOT}/changes?feature=content-os-mcp&limit=1`);
    expect(page.body).toMatchObject({ data: [{ id: undone.body.data.change.id }], meta: { nextCursor: undone.body.data.change.id } });
    expect((await call(person(), 'GET', `${ROOT}/changes?cursor=${page.body.meta!.nextCursor}`)).body).toMatchObject({ data: [{ id }], meta: { nextCursor: null } });

    const audits = await db.select().from(auditLog).where(and(eq(auditLog.siteId, A), inArray(auditLog.event, ['feature.change_applied', 'feature.change_rolled_back'])));
    expect(audits.map((a) => a.event).sort()).toEqual(['feature.change_applied', 'feature.change_rolled_back']);
  });

  it('answers with stable error codes', async () => {
    const on = { flags: { 'content-os.mcp': true } };
    expect(refusal(await change(person(), 'nope', on))).toEqual([404, 'FEATURE_NOT_FOUND']);
    expect(refusal(await call(person(), 'GET', `${ROOT}/features/nope`))).toEqual([404, 'FEATURE_NOT_FOUND']);
    for (const body of [{ ...on, reason: ' ' }, { ...on, extra: 1 }, { flags: { 'content-os.mcp': 'yes' } }, { ...on, expectedFingerprint: 'x' }]) {
      expect(refusal(await change(person(), 'content-os-mcp', body)), JSON.stringify(body)).toEqual([400, 'VALIDATION']);
    }
    expect(refusal(await change(person(), 'ai-decisions', { config: { enabled: true }, unset: ['enabled'] }))).toEqual([400, 'VALIDATION']);
    expect(refusal(await call(person(), 'GET', `${ROOT}/changes?limit=101`))).toEqual([400, 'VALIDATION']);
    expect(refusal(await call(person(), 'GET', `${ROOT}/changes?cursor=abc`))).toEqual([400, 'VALIDATION']);

    const blocked = await change(person(), 'co-editing', { flags: { 'co-editing': true } });
    expect(refusal(blocked)).toEqual([409, 'PREFLIGHT_FAILED']);
    expect(blocked.body.errors[0]!.meta.findings).toMatchObject([{ code: 'FLAG_NOT_RELEASED', remediation: { actor: 'operator' } }]);

    const { fingerprint } = (await call(person(), 'POST', `${ROOT}/features/content-os-mcp/preflight`, { change: on })).body.data;
    const first = (await change(person(), 'content-os-mcp', on)).body.data.change.id as string;
    expect(refusal(await change(person(), 'content-os-mcp', on))).toEqual([409, 'NO_CHANGE']);
    expect(refusal(await change(person(), 'content-os-mcp', { flags: { 'content-os.mcp': false }, expectedFingerprint: fingerprint }))).toEqual([409, 'STALE_PROPOSAL']);
    const second = (await change(person(), 'content-os-mcp', { flags: { 'content-os.mcp': false } })).body.data.change.id as string;
    const undo = (id: string, site?: string) => call(person(), 'POST', `${ROOT}/changes/${id}/rollback`, { reason: 'u' }, site);
    expect(refusal(await undo(first))).toEqual([409, 'ROLLBACK_CONFLICT']);
    expect(refusal(await undo(second, B))).toEqual([404, 'CHANGE_NOT_FOUND']);
    expect((await undo(second)).status).toBe(200);
    expect(refusal(await undo(second))).toEqual([409, 'ALREADY_ROLLED_BACK']);
  });

  describe('gates only a person may loosen', () => {
    const gate = (value: boolean) => ({ flags: { 'content-os.agent-review': value } });
    const doors = {
      catalog: (who: AuthPrincipal, value: boolean) => change(who, 'content-os-agent-review', gate(value)),
      'release-flags': (who: AuthPrincipal, value: boolean) => call(who, 'PUT', '/release-flags/site', gate(value)),
    };
    it.each(Object.entries(doors))('%s: an API key or a connector token may switch them off, not on', async (_name, door) => {
      for (const who of [apiKey(), oauth()]) {
        expect(refusal(await door(who, true))).toEqual([403, 'HUMAN_REQUIRED']);
        expect((await door(person(), true)).status).toBe(200);
        expect((await door(who, false)).status).toBe(200);
      }
    });
    it('nor by rolling back the change that switched one off, nor through the confidence threshold', async () => {
      await doors.catalog(person(), true);
      const off = (await doors.catalog(person(), false)).body.data.change.id as string;
      const undo = (who: AuthPrincipal) => call(who, 'POST', `${ROOT}/changes/${off}/rollback`, { reason: 'u' });
      expect(refusal(await undo(apiKey()))).toEqual([403, 'HUMAN_REQUIRED']);
      expect((await undo(person())).status).toBe(200);
      const lower = { config: { minConfidence: 0.1 } };
      expect(refusal(await change(apiKey(), 'content-os-agent-review', lower))).toEqual([403, 'HUMAN_REQUIRED']);
      expect((await change(person(), 'content-os-agent-review', lower)).status).toBe(200);
    });
  });

  describe('PUT /release-flags/site', () => {
    const put = (flags: Record<string, boolean | null>) => call(person(), 'PUT', '/release-flags/site', { flags });
    it('records one row per feature and answers as before', async () => {
      const res = await put({ 'content-os.mcp': true, 'ai-decisions.flows': true, 'ai-decisions.drift': false });
      expect(res.status).toBe(200);
      expect(res.body.data.stored).toMatchObject({ 'content-os.mcp': true, 'ai-decisions.flows': true, 'ai-decisions.drift': false });
      expect((await history()).map((r) => [r.featureKey, r.source, r.targets.length])).toEqual([['content-os-mcp', 'rest_flags', 1], ['ai-decisions', 'rest_flags', 2]]);
    });
    it('still stores a choice for a feature that is not released, and accepts the same choice twice', async () => {
      for (let i = 0; i < 2; i++) expect((await put({ 'co-editing': true })).status).toBe(200);
      expect(await history()).toHaveLength(1);
    });
  });
});
