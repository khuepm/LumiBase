import type { Database } from '@lumibase/database';
import { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import type { AppEnv, AuthPrincipal } from '../../env';
import { isControlPlanePath } from '../../middleware/control-plane-access-guard';
import { cleanSites, dropDoctorSites, insertDrifts, insertIntent, store } from '../../modules/site-doctor/__tests__/doctor-harness';
import { intentsRouter } from '../intents';

const A = 'site_slo_route_a', B = 'site_slo_route_b';

describe.skipIf(!hasDbIntegrationUrl)('GET /agent/intents/slo', () => {
  let db: Database;
  const get = async (path: string, siteId = A) => {
    const app = new Hono<AppEnv>();
    app.use('*', async (c, next) => {
      c.set('db', db);
      c.set('siteId', siteId);
      c.set('auth', { type: 'user', userId: 'u', roles: [], raw: {} } as unknown as AuthPrincipal);
      await next();
    });
    app.route('/intents', intentsRouter);
    const res = await app.request(`/intents${path}`, {}, {});
    return { status: res.status, cache: res.headers.get('cache-control'), body: (await res.json()) as { data: any } };
  };
  beforeAll(async () => {
    db = await connectDbIntegration('intents-slo-route');
    await cleanSites(db, [A, B]);
  });
  afterAll(async () => dropDoctorSites(db, [A, B]));

  it('answers for the site of the request, with its threshold, and is not taken for an intent id', async () => {
    const id = await insertIntent(db, A, { name: 'fresh' });
    await insertDrifts(db, A, id, { open: 1, resolved: 3 });
    await store(db, A, 'siteDoctor', { sloThreshold: 80 });
    expect(await get('/slo')).toEqual({
      status: 200,
      cache: 'no-store',
      body: {
        data: {
          rows: [{ intentId: id, name: 'fresh', collection: 'posts', status: 'active', open: 1, total: 4, unevaluated: 0, health: 75 }],
          summary: { health: 75, unknown: 0, partial: 0 }, threshold: 80, truncated: false,
        },
      },
    });
    expect((await get('/slo', B)).body.data).toMatchObject({ rows: [], threshold: 90 });
  });

  it('is open to whoever may list the intents', async () => {
    expect((await get('')).status).toBe((await get('/slo')).status);
    expect(isControlPlanePath('/api/v1/agent/intents/slo')).toBe(isControlPlanePath('/api/v1/agent/intents'));
  });
});
