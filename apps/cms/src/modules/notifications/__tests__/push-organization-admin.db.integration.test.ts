import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { Hono } from 'hono';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { organizationMembers, organizations, pushSubscriptions, schema, users, userSites, type Database } from '@lumibase/database';
import { createSiteScopedSql } from '@lumibase/runtime';
import type { AppEnv } from '../../../env';
import { connectDbIntegration, dbIntegrationUrl, hasDbIntegrationUrl } from '../../../__tests__/helpers/db-harness';
import { PUSH_SUBSCRIPTIONS_PER_SITE, pushRouter } from '../../../routes/push';
import { createRlsTestDatabase, type RlsTestDatabase } from '../../../test-utils/rls-roles';
import { provisionSite } from '../../../services/site-provisioning';
import { buildAgentNotifier } from '../notify-context';

/**
 * Push for an administrator who has the site through the organization, with the
 * request connection under real row-level security: it sees no organization
 * memberships, so who may use Studio has to be asked on the system connection.
 */

const { sendWebPush } = vi.hoisted(() => ({ sendWebPush: vi.fn(async (..._args: unknown[]) => ({ ok: true, expired: false })) }));
vi.mock('../web-push', async (original) => ({ ...(await original<object>()), sendWebPush }));

const SITE = 'site_push_rls';
const MEMBER = 'usr_push_member', ORG_ADMIN = 'usr_push_org', OUTSIDER = 'usr_push_out';

describe.skipIf(!hasDbIntegrationUrl)('push for organization administrators under RLS', () => {
  let fx: RlsTestDatabase, ownerSql: ReturnType<typeof postgres>, appSql: ReturnType<typeof postgres>, sysSql: ReturnType<typeof postgres>;
  let owner: Database;
  let app: Hono<AppEnv>;
  const row = (n: string, userId: string | null, updatedAt = new Date()) =>
    ({ siteId: SITE, userId, endpoint: `https://push.example/${n}`, p256dh: 'p', auth: 'a', updatedAt });

  beforeAll(async () => {
    await connectDbIntegration('push-org-admin-rls');
    fx = await createRlsTestDatabase(dbIntegrationUrl!);
    const open = (url: string) => postgres(url, { max: 2, prepare: false, onnotice: () => {} });
    ownerSql = open(fx.ownerUrl);
    appSql = open(fx.appUrl);
    sysSql = open(fx.sysUrl);
    owner = drizzle(ownerSql, { schema }) as unknown as Database;
    const [org] = await owner.select({ id: organizations.id }).from(organizations).where(eq(organizations.slug, 'default'));
    const { administratorRoleId } = await provisionSite(owner, { id: SITE, name: 'P', organizationId: org!.id });
    await owner.insert(users).values([MEMBER, ORG_ADMIN, OUTSIDER].map((id) => ({ id, email: `${id}@example.test`, status: 'active' as const })));
    await owner.insert(userSites).values({ userId: MEMBER, siteId: SITE, roleId: administratorRoleId });
    await owner.insert(organizationMembers).values({ organizationId: org!.id, userId: ORG_ADMIN, role: 'admin' });

    app = new Hono<AppEnv>();
    app.use('*', async (c, next) => {
      c.set('siteId', SITE);
      c.set('auth', { userId: MEMBER } as never);
      c.set('db', drizzle(createSiteScopedSql(appSql, SITE), { schema }) as unknown as Database);
      c.set('systemDb', drizzle(sysSql, { schema }) as unknown as Database);
      await next();
    });
    app.route('/push', pushRouter);
    app.post('/notify', (c) => {
      buildAgentNotifier(c)({ kind: 'run', severity: 'info', title: 't', body: 'b', entityId: 'e' });
      return c.json({ data: null });
    });
  }, 120_000);

  afterAll(async () => {
    await Promise.all([appSql?.end({ timeout: 1 }), sysSql?.end({ timeout: 1 }), ownerSql?.end({ timeout: 1 })]);
    await fx?.drop();
  });
  beforeEach(async () => {
    sendWebPush.mockClear();
    await owner.delete(pushSubscriptions);
  });

  it('a full site keeps the browser of an organization administrator', async () => {
    const old = new Date(Date.now() - 86_400_000);
    await owner.insert(pushSubscriptions).values([
      row('org-admin', ORG_ADMIN, old),
      row('outsider', OUTSIDER, old),
      ...Array.from({ length: PUSH_SUBSCRIPTIONS_PER_SITE - 2 }, (_, i) => row(`full${i}`, ORG_ADMIN)),
    ]);
    const res = await app.request('/push/subscriptions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ endpoint: 'https://push.example/new', keys: { p256dh: 'p', auth: 'a' } }),
    }, {});
    expect(res.status).toBe(201);
    const endpoints = (await owner.select().from(pushSubscriptions)).map((r) => r.endpoint);
    expect(endpoints).toContain('https://push.example/org-admin');
    expect(endpoints).not.toContain('https://push.example/outsider');
    expect(endpoints).toHaveLength(PUSH_SUBSCRIPTIONS_PER_SITE);
  });

  it('a full site answers requests sent together, however few connections there are', async () => {
    const full = () => Array.from({ length: PUSH_SUBSCRIPTIONS_PER_SITE }, (_, i) => row(`full${i}`, ORG_ADMIN));
    await owner.insert(pushSubscriptions).values(full());
    // Without RLS enforcement the system connection is the request's own pool.
    const pool = postgres(fx.sysUrl, { max: 2, prepare: false, onnotice: () => {} });
    const one = new Hono<AppEnv>();
    one.use('*', async (c, next) => {
      const db = drizzle(pool, { schema }) as unknown as Database;
      c.set('siteId', SITE);
      c.set('auth', { userId: MEMBER } as never);
      c.set('db', db);
      c.set('systemDb', db);
      await next();
    });
    one.route('/push', pushRouter);
    const subscribe = (n: number) => one.request('/push/subscriptions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ endpoint: `https://push.example/together${n}`, keys: { p256dh: 'p', auth: 'a' } }),
    }, {});
    try {
      const all = Promise.all(Array.from({ length: 6 }, (_, n) => subscribe(n)));
      const statuses = await Promise.race([
        all.then((replies) => replies.map((r) => r.status)),
        new Promise<string>((resolve) => setTimeout(() => resolve('still waiting'), 10_000)),
      ]);
      expect(statuses).toEqual(Array(6).fill(409));
    } finally {
      await pool.end({ timeout: 1 });
    }
  }, 30_000);

  it('a notification raised by a request reaches them, and still no outsider', async () => {
    await owner.insert(pushSubscriptions).values([row('member', MEMBER), row('org-admin', ORG_ADMIN), row('outsider', OUTSIDER)]);
    const vapid = { VAPID_PUBLIC_KEY: 'x', VAPID_PRIVATE_KEY: 'y', VAPID_SUBJECT: 'mailto:ops@example.com' };
    expect((await app.request('/notify', { method: 'POST' }, vapid)).status).toBe(200);
    await vi.waitFor(() => expect(sendWebPush).toHaveBeenCalledTimes(2), { timeout: 5_000 });
    const sent = sendWebPush.mock.calls.map(([sub]) => (sub as { endpoint: string }).endpoint).sort();
    expect(sent).toEqual(['https://push.example/member', 'https://push.example/org-admin']);
  });
});
