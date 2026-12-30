import { MemoryCacheProvider } from '@lumibase/runtime';
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { agentApprovals, type Database } from '@lumibase/database';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import type { AppEnv, AuthPrincipal } from '../../env';
import { withControlPlaneAccessGuard } from '../../middleware/control-plane-access-guard';
import { CORE_SKILLS } from '../../services/ai-harness';
import { EXPIRY_PROBE, HOUR, ago, ahead, approvalFixture } from '../../__tests__/helpers/approval-fixture';
import { agentRouter } from '../agent';

/** `GET|PUT /agent/approvals/policy`, behind the same control-plane guard the app mounts. */
describe.skipIf(!hasDbIntegrationUrl)('approval policy routes — DB integration', () => {
  let db: Database;
  const f = approvalFixture(() => db, 'appr_route');
  const PATH = '/api/v1/agent/approvals/policy';
  const session: AuthPrincipal = { userId: f.ADMIN, roles: ['admin'], raw: {} };

  beforeAll(async () => {
    db = await connectDbIntegration('approval-policy-routes');
  });
  beforeEach(async () => {
    f.registerProbe(async () => null);
    await f.setup();
  });
  afterEach(() => {
    delete CORE_SKILLS[EXPIRY_PROBE];
  });
  afterAll(async () => {
    if (db) await f.cleanup();
  });

  async function call(method: string, body?: unknown, auth = session, siteId = f.SITE) {
    const app = new Hono<AppEnv>();
    app.use('*', async (c, next) => {
      c.set('db', db);
      c.set('siteId', siteId);
      c.set('auth', auth);
      c.set('runtime', { cache: new MemoryCacheProvider() } as never);
      await next();
    });
    app.use('*', withControlPlaneAccessGuard());
    app.route('/api/v1/agent', agentRouter);
    const res = await app.request(PATH, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, {});
    const json = (await res.json()) as { data?: Record<string, never> & { ttlHours: number | null; source: string }; errors?: Array<{ code: string }> };
    return { status: res.status, code: json.errors?.[0]?.code, data: json.data };
  }

  it('reports the policy, the counts of this site only, and the human-only tools', async () => {
    const soon = ahead(2 * HOUR);
    const seeds: Array<Partial<typeof agentApprovals.$inferInsert>> = [
      { expiresAt: soon },
      { expiresAt: ahead(48 * HOUR) },
      { expiresAt: null },
      { status: 'expired', decidedAt: new Date() },
      { status: 'expired', decidedAt: ago(40 * 24 * HOUR) },
      { kind: 'question', expiresAt: ahead(HOUR) },
    ];
    for (const seed of seeds) {
      const { agentId } = await f.park();
      await db.update(agentApprovals).set(seed).where(eq(agentApprovals.id, agentId));
    }
    await f.park({ siteId: f.OTHER });

    const { status, data } = await call('GET');
    expect(status).toBe(200);
    expect(data).toMatchObject({
      ttlHours: 168,
      source: 'default',
      bounds: { minHours: 1, maxHours: 2160, defaultHours: 168 },
      counts: { pending: 3, pendingWithoutExpiry: 1, expiringWithin24h: 1, expiredLast30d: 1 },
      nextExpiryAt: soon.toISOString(),
      findings: [],
    });
    expect(data!['humanOnlySkills']).toEqual(expect.arrayContaining(['createApiKey', 'setApprovalTtl']));
    expect(data!['humanOnlySkills']).not.toContain('createItem');
  });

  it('an administrator changes it, for this site only', async () => {
    expect((await call('PUT', { ttlHours: 72 })).status).toBe(200);
    expect((await call('GET')).data).toMatchObject({ ttlHours: 72, source: 'site' });
    expect((await call('PUT', { ttlHours: null })).data).toMatchObject({ ttlHours: null, source: 'site' });
    expect((await call('GET', undefined, session, f.OTHER)).data).toMatchObject({ ttlHours: 168, source: 'default' });
  });

  it.each([{ ttlHours: 0 }, { ttlHours: '24' }, {}, null])('refuses %j', async (body) => {
    expect(await call('PUT', body)).toMatchObject({ status: 400, code: 'APPROVAL_TTL_INVALID' });
    expect((await call('GET')).data).toMatchObject({ source: 'default' });
  });

  it('only a signed-in person changes it', async () => {
    const principals: AuthPrincipal[] = [
      { ...session, apiKeyId: 'key_1' },
      { ...session, externalIssuer: 'https://idp.example.com' },
      { ...session, raw: { act: { sub: 'usr_operator' } } },
    ];
    for (const auth of principals) {
      expect(await call('PUT', { ttlHours: null }, auth)).toMatchObject({ status: 403, code: 'HUMAN_APPROVAL_REQUIRED' });
    }
    expect((await call('GET')).data).toMatchObject({ source: 'default' });
  });

  it('is closed to a non-administrator', async () => {
    const member: AuthPrincipal = { userId: 'usr_nobody', roles: ['editor'], raw: {} };
    for (const [method, body] of [['GET', undefined], ['PUT', { ttlHours: 72 }]] as const) {
      expect(await call(method, body, member)).toMatchObject({ status: 403, code: 'CONTROL_PLANE_FORBIDDEN' });
    }
  });

  it('says when expiry is not running and when the stored value is unusable', async () => {
    await f.setTtl({ ttlHours: 'abc' });
    const { agentId } = await f.park();
    await f.setDeadline(agentId, ago(20 * 60_000));
    const { data } = await call('GET');
    expect(data!['findings']).toMatchObject([{ code: 'APPROVAL_TTL_STORED_INVALID' }, { code: 'APPROVAL_SWEEP_OVERDUE', count: 1 }]);
    await f.setDeadline(agentId, ago(60_000));
    expect((await call('GET')).data!['findings']).toMatchObject([{ code: 'APPROVAL_TTL_STORED_INVALID' }]);
  });
});
