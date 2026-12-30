import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, asc, eq } from 'drizzle-orm';
import { apiKeys, pushSubscriptions, settings, translations, users, userSites, type Database } from '@lumibase/database';
import { PUSH_SEND_CONCURRENCY, emitAgentNotification, staffSubscriptions } from '../modules/notifications/agent-notifications';
import { PUSH_SUBSCRIPTIONS_PER_SITE, PUSH_SUBSCRIPTIONS_PER_USER } from '../routes/push';
import { TOKEN_AUDIENCE } from '../services/auth/token-audience';
import { accessFixture } from './helpers/access-fixture';
import { connectDbIntegration, hasDbIntegrationUrl } from './helpers/db-harness';

/** Who may use push notifications, the utility routes and translation strings. */

const { guardedFetch, sendWebPush } = vi.hoisted(() => ({
  guardedFetch: vi.fn(async (..._args: unknown[]) => new Response(null, { status: 204 })),
  sendWebPush: vi.fn(async (..._args: unknown[]) => ({ ok: true, expired: false })),
}));
vi.mock('../services/ssrf-guard', async (original) => ({ ...(await original<object>()), guardedFetch }));
vi.mock('../modules/notifications/web-push', async (original) => ({ ...(await original<object>()), sendWebPush }));

const TM = 'lumibase_translation_memory';
const fx = accessFixture('pra', {
  member: { studio: true },
  translator: { studio: true, grants: ['create', 'update'].map((action) => ({ collection: TM, action })) },
  creator: { studio: true, grants: [{ collection: TM, action: 'create' }] },
  noapp: { studio: false, grants: [{ collection: TM, action: 'update' }] },
});
const { call, session, uid, site } = fx;

describe.skipIf(!hasDbIntegrationUrl)('push, utils and translation strings: access — DB integration', { timeout: 60_000 }, () => {
  let db: Database;
  beforeAll(async () => {
    db = await connectDbIntegration('platform-routes-access');
  });
  afterAll(async () => {
    if (db) await fx.teardown(db);
  });
  beforeEach(async () => {
    await fx.setup(db);
    guardedFetch.mockClear();
    sendWebPush.mockClear();
  });
  const endUser = () => session('member', TOKEN_AUDIENCE.frontend);

  describe('push', () => {
    const body = (n: string) => ({ endpoint: `https://push.example/${n}`, keys: { p256dh: 'p', auth: 'a' } });

    it('is for people with Studio access', async () => {
      const refused = { 'end user': await endUser(), 'no Studio access': await session('noapp'), 'API key': await fx.key(db, 'push', null) };
      for (const [who, token] of Object.entries(refused)) {
        expect((await call(token, 'POST', '/push/subscriptions', body('x'))).status, who).toBe(403);
        expect((await call(token, 'DELETE', '/push/subscriptions', body('x'))).status, who).toBe(403);
        expect((await call(token, 'GET', '/push/status')).status, who).toBe(403);
        expect((await call(token, 'POST', '/push/test')).status, who).toBe(403);
      }
      expect(await db.select().from(pushSubscriptions).where(eq(pushSubscriptions.siteId, site))).toHaveLength(0);
      const member = await session('member');
      expect((await call(member, 'POST', '/push/subscriptions', body('m'))).status).toBe(201);
      expect((await call(member, 'GET', '/push/status')).data.subscriptions).toBe(1);
      expect((await call(member, 'DELETE', '/push/subscriptions', body('m'))).status).toBe(200);
    });

    it('sending a test needs a site admin', async () => {
      expect((await call(await session('member'), 'POST', '/push/test')).status).toBe(403);
      expect((await call(await session('admin'), 'POST', '/push/test')).data.dispatched).toBe(true);
    });

    it('sends only to people who may use Studio when it is sent', async () => {
      const row = (n: string, userId: string | null) => ({ siteId: site, userId, endpoint: `https://push.example/${n}`, p256dh: 'p', auth: 'a' });
      await db.insert(pushSubscriptions).values([
        row('admin', uid('admin')),
        row('member', uid('member')),
        row('noapp', uid('noapp')),
        row('left', uid('translator')),
        row('disabled', uid('creator')),
        row('nobody', null),
      ]);
      await db.delete(userSites).where(and(eq(userSites.userId, uid('translator')), eq(userSites.siteId, site)));
      await db.update(users).set({ status: 'suspended' }).where(eq(users.id, uid('creator')));
      const vapid = { publicKey: 'x', privateKey: 'y', subject: 'mailto:ops@example.com' } as Parameters<typeof emitAgentNotification>[0]['vapid'];
      await emitAgentNotification({ db, siteId: site, vapid }, { kind: 'run', severity: 'info', title: 't', body: 'b', entityId: 'e' });
      const sent = sendWebPush.mock.calls.map(([sub]) => (sub as { endpoint: string }).endpoint).sort();
      expect(sent).toEqual(['https://push.example/admin', 'https://push.example/member']);
    });
  });

  describe('push: what a subscription may be, and how many', () => {
    const keys = { p256dh: 'p', auth: 'a' };
    const anyVapid = { publicKey: 'x', privateKey: 'y', subject: 'mailto:ops@example.com' };
    const notification = { kind: 'run', severity: 'info', title: 't', body: 'b', entityId: 'e' } as const;
    const stored = () => db.select().from(pushSubscriptions).where(eq(pushSubscriptions.siteId, site)).orderBy(asc(pushSubscriptions.endpoint));
    const row = (n: string | number, userId: string | null) => ({ siteId: site, userId, endpoint: `https://push.example/${n}`, ...keys });

    it('stores only a public https endpoint', async () => {
      const member = await session('member');
      const refused = [
        'http://push.example/x',
        'https://127.0.0.1/x',
        'https://localhost/x',
        'http://169.254.169.254/latest/meta-data/',
        'https://10.1.2.3:8443/internal',
        'https://[::1]/x',
        'https://user:pw@push.example/x',
      ];
      for (const endpoint of refused) {
        const res = await call(member, 'POST', '/push/subscriptions', { endpoint, keys });
        expect(res.status, endpoint).toBe(400);
        expect(res.code, endpoint).toBe('PUSH_ENDPOINT_NOT_ALLOWED');
      }
      expect((await call(member, 'POST', '/push/subscriptions', { endpoint: `https://push.example/${'a'.repeat(3000)}`, keys })).status).toBe(400);
      expect((await call(member, 'POST', '/push/subscriptions', { endpoint: 'https://push.example/x', keys: { p256dh: 'p'.repeat(300), auth: 'a' } })).status).toBe(400);
      expect(await stored()).toHaveLength(0);
    });

    it('one person keeps a bounded number of browsers: the oldest make room', async () => {
      const member = await session('member');
      await db.insert(pushSubscriptions).values(row('other', uid('admin')));
      for (let i = 0; i < PUSH_SUBSCRIPTIONS_PER_USER + 3; i++) {
        expect((await call(member, 'POST', '/push/subscriptions', { endpoint: `https://push.example/m${String(i).padStart(2, '0')}`, keys })).status).toBe(201);
      }
      const mine = (await stored()).filter((r) => r.userId === uid('member')).map((r) => r.endpoint);
      expect(mine).toHaveLength(PUSH_SUBSCRIPTIONS_PER_USER);
      // The three oldest went; nobody else's row was touched.
      expect(mine[0]).toBe('https://push.example/m03');
      expect((await stored()).filter((r) => r.userId === uid('admin'))).toHaveLength(1);
      // The same browser subscribing again replaces its row, whatever the count.
      expect((await call(member, 'POST', '/push/subscriptions', { endpoint: 'https://push.example/m05', keys })).status).toBe(200);
      expect((await stored()).filter((r) => r.userId === uid('member'))).toHaveLength(PUSH_SUBSCRIPTIONS_PER_USER);
    });

    it('🔒 holds both limits when the requests arrive together', async () => {
      const member = await session('member');
      await db.insert(pushSubscriptions).values(Array.from({ length: PUSH_SUBSCRIPTIONS_PER_SITE - 3 }, (_, i) => row(`held${i}`, uid('admin'))));
      const results = await Promise.all(
        Array.from({ length: 30 }, (_, i) => call(member, 'POST', '/push/subscriptions', { endpoint: `https://push.example/burst${i}`, keys })),
      );
      expect(results.every((r) => r.status === 201 || r.status === 409)).toBe(true);
      const rows = await stored();
      expect(rows.filter((r) => r.userId === uid('member')).length).toBeLessThanOrEqual(PUSH_SUBSCRIPTIONS_PER_USER);
      expect(rows.length).toBeLessThanOrEqual(PUSH_SUBSCRIPTIONS_PER_SITE);
      // Nobody else's subscription made room for the burst.
      expect(rows.filter((r) => r.userId === uid('admin'))).toHaveLength(PUSH_SUBSCRIPTIONS_PER_SITE - 3);
    });

    it('a site holds a bounded number of subscriptions and says so', async () => {
      await db.insert(pushSubscriptions).values(Array.from({ length: PUSH_SUBSCRIPTIONS_PER_SITE }, (_, i) => row(`full${i}`, uid('admin'))));
      const member = await session('member');
      const res = await fx.request(member, 'POST', '/api/v1/push/subscriptions', { endpoint: 'https://push.example/one-more', keys });
      expect(res.status).toBe(409);
      const { errors } = (await res.json()) as { errors: Array<{ code: string; message: string }> };
      expect(errors[0]!.code).toBe('PUSH_SUBSCRIPTION_LIMIT');
      expect(errors[0]!.message).toContain(String(PUSH_SUBSCRIPTIONS_PER_SITE));
      expect(await stored()).toHaveLength(PUSH_SUBSCRIPTIONS_PER_SITE);
    });

    it('a full site makes room by removing subscriptions nothing is sent to', async () => {
      const old = new Date(Date.now() - 86_400_000);
      await db.insert(pushSubscriptions).values([
        { ...row('nobody', null), updatedAt: old },
        { ...row('noapp', uid('noapp')), updatedAt: old },
        { ...row('staff', uid('admin')), updatedAt: old },
        ...Array.from({ length: PUSH_SUBSCRIPTIONS_PER_SITE - 3 }, (_, i) => row(`full${i}`, uid('admin'))),
      ]);
      expect((await call(await session('member'), 'POST', '/push/subscriptions', { endpoint: 'https://push.example/one-more', keys })).status).toBe(201);
      const endpoints = (await stored()).map((r) => r.endpoint);
      expect(endpoints).toHaveLength(PUSH_SUBSCRIPTIONS_PER_SITE - 1);
      expect(endpoints).not.toContain('https://push.example/nobody');
      expect(endpoints).not.toContain('https://push.example/noapp');
      expect(endpoints).toContain('https://push.example/staff');
    });

    it('a notification goes to a bounded number of subscriptions, the newest, not counting rows without a user', async () => {
      const at = (minutes: number) => new Date(Date.now() - minutes * 60_000);
      await db.insert(pushSubscriptions).values([
        { ...row('oldest', uid('admin')), updatedAt: at(60) },
        ...Array.from({ length: PUSH_SUBSCRIPTIONS_PER_SITE }, (_, i) => ({ ...row(`s${i}`, uid('admin')), updatedAt: at(30) })),
        ...Array.from({ length: 5 }, (_, i) => ({ ...row(`nobody${i}`, null), updatedAt: at(1) })),
      ]);
      await emitAgentNotification({ db, siteId: site, vapid: anyVapid }, notification);
      const sent = sendWebPush.mock.calls.map(([sub]) => (sub as { endpoint: string }).endpoint);
      expect(sent).toHaveLength(PUSH_SUBSCRIPTIONS_PER_SITE);
      expect(sent).not.toContain('https://push.example/oldest');
    });

    it('one person with many browsers does not come before everybody else', async () => {
      const at = (minutes: number) => new Date(Date.now() - minutes * 60_000);
      await db.insert(pushSubscriptions).values([
        { ...row('last', uid('member')), updatedAt: at(60) },
        ...Array.from({ length: 10 }, (_, i) => ({ ...row(`many${i}`, uid('admin')), updatedAt: at(i + 1) })),
      ]);
      await emitAgentNotification({ db, siteId: site, vapid: anyVapid }, notification);
      const sent = sendWebPush.mock.calls.map(([sub]) => (sub as { endpoint: string }).endpoint);
      expect(sent).toHaveLength(11);
      expect(sent.slice(0, 2)).toEqual(['https://push.example/many0', 'https://push.example/last']);
    });

    it('whoever was not looked up in time gets nothing, and it is logged', async () => {
      const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const subs = [{ userId: uid('admin') }, { userId: uid('member') }];
      try {
        expect(await staffSubscriptions({ db, siteId: site }, subs)).toEqual(subs);
        expect(warned).not.toHaveBeenCalled();
        expect(await staffSubscriptions({ db, siteId: site }, subs, Date.now() - 1)).toEqual([]);
        expect(warned).toHaveBeenCalledWith(expect.stringContaining('staff lookup'), expect.objectContaining({ checked: 0, of: 2 }));
      } finally {
        warned.mockRestore();
      }
    });

    it('the same browser subscribing several times at once is one subscription', async () => {
      const member = await session('member');
      const replies = await Promise.all(
        Array.from({ length: 6 }, () => call(member, 'POST', '/push/subscriptions', { endpoint: 'https://push.example/same', keys })),
      );
      expect(replies.map((r) => r.status).filter((s) => s !== 200 && s !== 201)).toEqual([]);
      expect(new Set(replies.map((r) => r.data.id)).size).toBe(1);
      expect(await stored()).toHaveLength(1);
    });

    it('a notification stops sending when its time is up', async () => {
      await db.insert(pushSubscriptions).values(Array.from({ length: 40 }, (_, i) => row(`t${i}`, uid('admin'))));
      const real = Date.now.bind(Date);
      let late = 0;
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => real() + late);
      const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      sendWebPush.mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        late = 60_000;
        return { ok: true, expired: false };
      });
      try {
        await emitAgentNotification({ db, siteId: site, vapid: anyVapid }, notification);
        expect(sendWebPush).toHaveBeenCalledTimes(PUSH_SEND_CONCURRENCY);
        expect(warned).toHaveBeenCalledWith(expect.stringContaining('time limit'), expect.objectContaining({ of: 40 }));
      } finally {
        clock.mockRestore();
        warned.mockRestore();
        sendWebPush.mockImplementation(async () => ({ ok: true, expired: false }));
      }
    });

    it('a notification is sent a few at a time, and rows that are gone are removed', async () => {
      await db.insert(pushSubscriptions).values(Array.from({ length: 40 }, (_, i) => row(`n${String(i).padStart(2, '0')}`, uid('admin'))));
      let inFlight = 0;
      let most = 0;
      sendWebPush.mockImplementation(async (sub: unknown) => {
        most = Math.max(most, ++inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight -= 1;
        return { ok: true, expired: (sub as { endpoint: string }).endpoint.endsWith('7') };
      });
      const vapid = { publicKey: 'x', privateKey: 'y', subject: 'mailto:ops@example.com' } as Parameters<typeof emitAgentNotification>[0]['vapid'];
      await emitAgentNotification({ db, siteId: site, vapid }, { kind: 'run', severity: 'info', title: 't', body: 'b', entityId: 'e' });
      sendWebPush.mockImplementation(async () => ({ ok: true, expired: false }));

      expect(sendWebPush).toHaveBeenCalledTimes(40);
      expect(most).toBeGreaterThan(1);
      expect(most).toBeLessThanOrEqual(PUSH_SEND_CONCURRENCY);
      expect((await stored()).map((r) => r.endpoint).filter((e) => e.endsWith('7'))).toEqual([]);
      expect(await stored()).toHaveLength(36);
    });
  });

  describe('utils', () => {
    it('health and version stay public', async () => {
      expect((await fx.request(null, 'GET', '/api/v1/utils/health')).status).toBe(200);
      expect((await fx.request(null, 'GET', '/api/v1/utils/version')).status).toBe(200);
    });

    it('rendering a template needs a signed-in caller', async () => {
      const body = { template: 'Hello {{name}}', data: { name: 'Lan' } };
      expect((await call(null, 'POST', '/utils/render-template', body)).status).toBe(401);
      const reply = await call(await session('member'), 'POST', '/utils/render-template', body);
      expect(reply).toMatchObject({ status: 200, data: { rendered: 'Hello Lan' } });
    });

    it('revalidation is for site admins and calls the targets of the site', async () => {
      await db.insert(settings).values({
        siteId: site,
        key: 'revalidation.targets',
        value: [{ id: 't1', label: 'web', url: 'https://web.example/api/revalidate', status: 'active' }],
      });
      const body = { tags: ['posts'] };
      expect((await call(null, 'POST', '/utils/revalidate', body)).status).toBe(401);
      for (const token of [await session('member'), await endUser(), await fx.key(db, 'reval', null)]) {
        expect((await call(token, 'POST', '/utils/revalidate', body)).status).toBe(403);
      }
      expect(guardedFetch).not.toHaveBeenCalled();
      const reply = await call(await session('admin'), 'POST', '/utils/revalidate', body);
      expect(reply).toMatchObject({ status: 200, data: { dispatched: 1, succeeded: 1, failed: 0 } });
      expect(guardedFetch.mock.calls[0]![0]).toBe('https://web.example/api/revalidate?tag=posts');
    });
  });

  describe('API keys', () => {
    it('a revoked key is not rotated back to life', async () => {
      const admin = await session('admin');
      const token = await fx.key(db, 'rot', null);
      const row = async () => (await db.select().from(apiKeys).where(eq(apiKeys.siteId, site)))[0]!;
      const { id } = await row();
      const rotated = await call(admin, 'POST', `/api-keys/${id}/rotate`, {});
      expect(rotated.status).toBe(200);
      expect(rotated.data.token).not.toBe(token);
      expect((await call(admin, 'POST', `/api-keys/${id}/revoke`)).status).toBe(200);
      const before = await row();
      expect(before.revokedAt).not.toBeNull();
      expect(await call(admin, 'POST', `/api-keys/${id}/rotate`, {})).toMatchObject({ status: 409, code: 'API_KEY_REVOKED' });
      expect({ ...(await row()), lastUsedAt: null }).toEqual({ ...before, lastUsedAt: null });
    });
  });

  describe('translation strings', () => {
    const string = (key: string) => ({ language: 'en', namespace: 'ui', key, value: 'v' });
    const existing = async () =>
      (await db.insert(translations).values({ siteId: site, ...string('kept') }).returning({ id: translations.id }))[0]!.id;
    const writes = (id: string) =>
      [
        ['POST', '/translations', string(`a-${crypto.randomUUID()}`)],
        ['POST', '/translations/bulk', { entries: [string('b')] }],
        ['POST', '/translations/import', { format: 'json', content: JSON.stringify({ en: { ui: { c: 'v' } } }) }],
        ['PATCH', `/translations/${id}`, { value: 'changed' }],
        ['DELETE', `/translations/${id}`, undefined],
      ] as const;
    const statuses = async (token: string, id: string) => {
      const out: number[] = [];
      for (const [method, path, body] of writes(id)) out.push((await call(token, method, path, body)).status);
      return out;
    };

    it('a member without the permission reads but does not write', async () => {
      const id = await existing();
      const member = await session('member');
      expect(await statuses(member, id)).toEqual([403, 403, 403, 403, 403]);
      const rows = await db.select().from(translations).where(eq(translations.siteId, site));
      expect(rows.map((r) => [r.key, r.value])).toEqual([['kept', 'v']]);
      expect((await call(member, 'GET', '/translations')).data).toHaveLength(1);
      expect((await call(member, 'GET', '/translations/export')).data.count).toBe(1);
    });

    it('each write asks for its own action', async () => {
      const id = await existing();
      expect(await statuses(await session('creator'), id)).toEqual([200, 403, 403, 403, 403]);
      expect((await statuses(await session('translator'), id)).map((s) => s < 300)).toEqual([true, true, true, true, false]);
      expect((await call(await session('admin'), 'DELETE', `/translations/${id}`)).status).toBe(200);
    });
  });
});
