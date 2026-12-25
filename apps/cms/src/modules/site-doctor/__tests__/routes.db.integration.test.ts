import { users, type Database } from '@lumibase/database';
import { MemoryCacheProvider } from '@lumibase/runtime';
import { inArray } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../../__tests__/helpers/db-harness';
import type { AppEnv, AuthPrincipal } from '../../../env';
import app from '../../../index';
import { isControlPlanePath } from '../../../middleware/control-plane-access-guard';
import { setRuntimeFactory } from '../../../middleware/runtime';
import { siteDoctorRouter } from '..';
import { cleanSites, dropDoctorSites, testRuntime } from './doctor-harness';

const A = 'site_doctor_routes';

describe.skipIf(!hasDbIntegrationUrl)('/api/v1/site-doctor', () => {
  let db: Database, userId = '', memberId = '';
  const admin = (): AuthPrincipal => ({ type: 'user', userId, email: 'admin@sd.test', roles: ['admin'], raw: { dev: true } });
  const apiKey = (): AuthPrincipal => ({ type: 'api_key', apiKeyId: 'key-1', roles: ['admin'], raw: { dev: true } });
  const member = (): AuthPrincipal => ({ type: 'user', userId: memberId, email: 'member@sd.test', roles: [], raw: {} });
  const anonymous = (): AuthPrincipal => ({ type: 'anonymous', roles: [], raw: {} }) as unknown as AuthPrincipal;

  /** The router alone: what it refuses without the guards mounted in front of it. */
  async function get(principal: AuthPrincipal, siteDb: Database = db) {
    const a = new Hono<AppEnv>();
    a.use('*', async (c, next) => {
      c.set('db', siteDb);
      c.set('siteId', A);
      c.set('auth', principal);
      c.set('runtime', testRuntime() as AppEnv['Variables']['runtime']);
      await next();
    });
    a.route('/site-doctor', siteDoctorRouter);
    const res = await a.request('/site-doctor', {}, {});
    return { res, body: (await res.json()) as { data?: any; errors?: { code: string }[] } };
  }

  beforeAll(async () => {
    db = await connectDbIntegration('site-doctor-routes');
    await cleanSites(db, [A]);
    const made = await db.insert(users).values([{ email: 'admin@sd.test', status: 'active' }, { email: 'member@sd.test', status: 'active' }]).returning({ id: users.id });
    [userId, memberId] = made.map((u) => u.id) as [string, string];
  });
  afterAll(async () => {
    setRuntimeFactory(null);
    if (db) await db.delete(users).where(inArray(users.id, [userId, memberId]));
    await dropDoctorSites(db, [A]);
  });

  it('answers a site admin, person or key, and is never stored', async () => {
    for (const who of [admin(), apiKey()]) {
      const { res, body } = await get(who);
      expect([res.status, res.headers.get('cache-control')]).toEqual([200, 'no-store']);
      expect(Object.keys(body.data).sort()).toEqual(['alerts', 'capabilities', 'checkedAt', 'complete', 'findings', 'ok', 'slo']);
      expect(body.data.complete).toBe(true);
    }
  });

  it('refuses everybody else', async () => {
    for (const who of [member(), anonymous()]) {
      const { res, body } = await get(who);
      expect([res.status, body.errors?.[0]?.code]).toEqual([403, 'FORBIDDEN']);
    }
  });

  it('answers 503 when the database of the site cannot be read', async () => {
    const broken = new Proxy(db, { get: (target, key) => (key === 'transaction' ? async () => { throw new Error('gone'); } : Reflect.get(target, key)) });
    const { res, body } = await get(admin(), broken);
    expect([res.status, body.errors?.[0]?.code]).toEqual([503, 'SITE_DOCTOR_UNAVAILABLE']);
  });

  it('is mounted behind the tenant and the control-plane guard', async () => {
    setRuntimeFactory(() => ({ cache: new MemoryCacheProvider() }) as never);
    const res = await app.request('/api/v1/site-doctor', {}, { LUMIBASE_RUNTIME: 'docker' } as AppEnv['Bindings']);
    expect([res.status, ((await res.json()) as { errors: { code: string }[] }).errors[0]!.code]).toEqual([400, 'TENANT_REQUIRED']);
    expect(isControlPlanePath('/api/v1/site-doctor')).toBe(true);
  });
});
