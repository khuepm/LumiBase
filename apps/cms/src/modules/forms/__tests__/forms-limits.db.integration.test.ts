import { readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { auditLog, cdcChangeEvents, formSubmissions, settings, userPolicies, userSites, users, type Database } from '@lumibase/database';
import { CacheBackedRateLimiter, MemoryCacheProvider, MemoryRateLimiter } from '@lumibase/runtime';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../../__tests__/helpers/db-harness';
import type { EmailService } from '../../../services/email/email-service';
import { bodyLimit, notifyHourlyLimit, siteDailyIpLimit, siteDailyLimit } from '../limits';
import { LEFT_OUT_NOTE, notifyBudgetKey, notifyMailsPerDay } from '../notify-policy';
import { sweepFormRetention } from '../privacy';
import { DISPATCH_FAILED_FLAG, DISPATCH_MAX_ATTEMPTS, NOTIFY_MAX_ATTEMPTS, routeSubmission, sweepFormRouting, type RoutingDeps } from '../routing';
import { A, B, cleanForms, CONTACT, EDITOR, OPS, publicApp, seedForms, staffApp, studioPolicy, testKeys } from './forms-harness';

/** Limits of the anonymous write and of what it causes (epic #870). */

describe('limit settings', () => {
  it('has safe defaults, reads the environment and ignores nonsense', () => {
    expect([siteDailyLimit(undefined), siteDailyIpLimit(undefined), notifyHourlyLimit({}), bodyLimit({})]).toEqual([5_000, 500, 60, 65_536]);
    expect(siteDailyLimit({ LUMIBASE_FORMS_SITE_DAILY_LIMIT: '-3' })).toBe(5_000);
    expect(siteDailyIpLimit({ LUMIBASE_FORMS_SITE_DAILY_LIMIT: '15' })).toBe(2);
    expect(siteDailyIpLimit({ LUMIBASE_FORMS_SITE_DAILY_LIMIT: '0' })).toBe(0);
    // The body limit has no off switch.
    expect([notifyMailsPerDay(undefined), notifyMailsPerDay({ FORMS_NOTIFY_MAILS_PER_DAY: '0' }), notifyMailsPerDay({ FORMS_NOTIFY_MAILS_PER_DAY: '40' }), notifyMailsPerDay({ FORMS_NOTIFY_MAILS_PER_DAY: 'lots' })]).toEqual([500, 0, 40, 500]);
    for (const [set, got] of [['0', 1_024], ['2048', 2_048], ['999999999', 262_144], ['many', 65_536]] as const) expect(bodyLimit({ LUMIBASE_FORMS_MAX_BODY_BYTES: set })).toBe(got);
  });

  it('is wired on both runtimes and in the request', () => {
    const source = (file: string) => readFileSync(new URL(`../../../${file}`, import.meta.url), 'utf8');
    for (const file of ['serve.ts', 'cloudflare-cron-parity.ts']) {
      const call = source(file).split('sweepFormRouting(').at(-1)!.slice(0, 400);
      expect(call, file).toMatch(/rateLimiter: runtime\.rateLimiter, notifyHourlyLimit: /);
      expect(call, file).toMatch(/cache: runtime\.cache/);
      expect(call, file).toMatch(/notifyMailsPerDay: /);
    }
    expect(source('modules/forms/routes.ts')).toContain('rateLimiter: runtime?.rateLimiter, notifyHourlyLimit: notifyHourlyLimit(c.env), notifyMailsPerDay: notifyMailsPerDay(c.env)');
  });
});

describe.skipIf(!hasDbIntegrationUrl)('form limits — DB integration', () => {
  let db: Database;
  beforeAll(async () => {
    db = await connectDbIntegration('forms-limits');
  });
  beforeEach(async () => seedForms(db));
  afterEach(() => vi.unstubAllGlobals());
  afterAll(async () => {
    if (db) await cleanForms(db);
  });

  const keys = testKeys();
  const DATA = { name: 'Ada', email: 'ada@example.com', message: 'Hello' };
  const CHALLENGE = { LUMIBASE_FORMS_CHALLENGE_PROVIDER: 'hcaptcha', LUMIBASE_FORMS_CHALLENGE_SITE_KEY: 'site', LUMIBASE_FORMS_CHALLENGE_SECRET: 'top-secret' };
  const make = async (over: Record<string, unknown> = {}, siteId = A) => {
    const res = await staffApp(db, { keys, siteId, env: CHALLENGE })('POST', '/', { ...CONTACT, ...over });
    expect(res.status, res.text).toBe(201);
  };
  const formId = async (siteId: string) => (await staffApp(db, { keys, siteId })('GET', '/')).json.data[0].id as string;
  const mailer = (send: () => Promise<unknown>) => ({ send }) as unknown as EmailService;
  const stored = async (siteId = A) => (await db.select({ id: formSubmissions.id }).from(formSubmissions).where(eq(formSubmissions.siteId, siteId))).length;

  /** A shared limiter that also remembers every key it was asked for. */
  const recorder = () => {
    const inner = new MemoryRateLimiter();
    const keysSeen: string[] = [];
    return { keysSeen, daily: () => keysSeen.filter((k) => /:forms:(day|hour)/.test(k)), consume: (key: string, max: number, window: number) => (keysSeen.push(key), inner.consume(key, max, window)) };
  };

  /** Send as the visitor at 198.51.100.<n>. */
  const sender = (o: Parameters<typeof publicApp>[1]) => {
    const app = publicApp(db, { keys, ...o });
    return (n: number, body: Record<string, unknown> = { data: DATA }, ref = 'contact') => app('POST', `/${ref}/submissions`, body, { 'cf-connecting-ip': `198.51.100.${n}` });
  };

  it('🔒 stores nothing while the limiter is down or absent, whatever the deployment-wide setting says', async () => {
    await make();
    const down = { consume: async () => { throw new Error('down'); } };
    for (const rateLimiter of [down, null]) {
      for (const env of [undefined, { LUMIBASE_RATE_LIMIT_FAIL_CLOSED: 'false' }]) {
        const res = await publicApp(db, { keys, rateLimiter, env })('POST', '/contact/submissions', { data: DATA });
        expect(res.status).toBe(503);
        expect(res.json.errors?.[0]?.code).toBe('RATE_LIMIT_UNAVAILABLE');
      }
    }
    expect(await stored()).toBe(0);
  });

  it('🔒 stores nothing while the limiter counts in the memory of one instance, and still serves the form', async () => {
    await make();
    const counted: string[] = [];
    // What a Worker without the counter binding runs with; the second one loses it only for the daily limits.
    const lost = (when: (key: string) => boolean) =>
      new CacheBackedRateLimiter({ increment: async (key: string) => { if (when(key)) throw new Error('no counter'); counted.push(key); return 1; } } as never);
    const always = publicApp(db, { keys, rateLimiter: lost(() => true) });
    for (let i = 0; i < 2; i += 1) {
      const res = await always('POST', '/contact/submissions', { data: DATA });
      expect(res.status).toBe(503);
      expect(res.json.errors?.[0]?.code).toBe('RATE_LIMIT_UNAVAILABLE');
    }
    const daily = publicApp(db, { keys, rateLimiter: lost((key) => key.endsWith(':forms:day')) });
    expect((await daily('POST', '/contact/submissions', { data: DATA })).status).toBe(503);
    expect(counted.filter((key) => key.endsWith(':forms:day'))).toEqual([]);
    expect(await stored()).toBe(0);
    // A read is still served, and still limited by the count this instance has.
    const read = publicApp(db, { keys, rateLimiter: lost(() => true), env: { LUMIBASE_FORMS_READ_RATE_LIMIT: '1' } });
    const from = { 'cf-connecting-ip': '198.51.100.1' };
    expect([(await read('GET', '/contact/public', undefined, from)).status, (await read('GET', '/contact/public', undefined, from)).status]).toEqual([200, 429]);
    // The same limiter with a counter that answers.
    expect((await publicApp(db, { keys, rateLimiter: lost(() => false) })('POST', '/contact/submissions', { data: DATA })).status).toBe(201);
  });

  it('🔒 fails closed at every limit of the write, not only the first', async () => {
    await make();
    for (const prefix of [`rl:${A}:forms:ip:`, `rl:${A}:forms:form:`, `rl:${A}:forms:day-ip:`, `rl:${A}:forms:hour`, `rl:${A}:forms:day`]) {
      const rateLimiter = { consume: async (key: string, max: number) => { if (key.startsWith(prefix)) throw new Error('down'); return { allowed: true, remaining: max, resetAt: 0 }; } };
      expect((await sender({ rateLimiter })(1)).status, prefix).toBe(503);
    }
    expect(await stored()).toBe(0);
  });


  it('🔒 does not put visitors without a known address in one bucket, and still bounds them per form and site', async () => {
    await make();
    await make({}, B);
    const rateLimiter = recorder();
    // No trusted header names the client: what a deployment behind an unlisted proxy sees.
    const anon = (siteId: string, env: Record<string, string> = {}) => publicApp(db, { keys, rateLimiter, siteId, env })('POST', '/contact/submissions', { data: DATA });
    for (let i = 0; i < 25; i += 1) expect((await anon(i % 2 ? A : B, { LUMIBASE_FORMS_RATE_LIMIT: '1' })).status, String(i)).toBe(201);
    expect(rateLimiter.keysSeen.filter((k) => /unknown|:ip:|day-ip/.test(k))).toEqual([]);
    const own = (siteId: string, id: string) => [`rl:${siteId}:forms:form:${id}`, `rl:${siteId}:forms:hour`, `rl:${siteId}:forms:day`];
    expect(new Set(rateLimiter.keysSeen)).toEqual(new Set([...own(A, await formId(A)), ...own(B, await formId(B))]));
    // Every key names its site second, so each site is counted apart (one Durable Object a site on Cloudflare).
    for (const key of rateLimiter.keysSeen) expect([A, B]).toContain(key.split(':')[1]);
    // Site A at its limits does not touch site B.
    expect((await anon(A, { LUMIBASE_FORMS_FORM_RATE_LIMIT: '2' })).status).toBe(429);
    expect((await anon(A, { LUMIBASE_FORMS_SITE_DAILY_LIMIT: '3' })).status).toBe(429);
    expect((await anon(B)).status).toBe(201);
    // Reads: no bucket either.
    const read = publicApp(db, { keys, rateLimiter: new MemoryRateLimiter(), env: { LUMIBASE_FORMS_READ_RATE_LIMIT: '1' } });
    expect([(await read('GET', '/contact/public')).status, (await read('GET', '/contact/public')).status]).toEqual([200, 200]);
  });

  it('🔒 does not let requests that fail the human check or the validation hold a form at 429', async () => {
    await make({ key: 'guarded', settings: { requireChallenge: true } });
    const rateLimiter = recorder();
    const env = { ...CHALLENGE, LUMIBASE_FORMS_FORM_RATE_LIMIT: '2', LUMIBASE_FORMS_RATE_LIMIT: '0' };
    const send = sender({ rateLimiter, env });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ success: false }))));
    for (let i = 0; i < 5; i += 1) expect((await send(1, { data: DATA, challengeToken: 'junk' }, 'guarded')).status).toBe(422);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ success: true }))));
    for (let i = 0; i < 5; i += 1) expect((await send(1, { data: { name: 'x' }, challengeToken: 'ok' }, 'guarded')).status).toBe(422);
    expect(rateLimiter.keysSeen).toEqual([]);
    // A real answer still gets in, and the limit counts what is stored.
    const ok = () => send(2, { data: DATA, challengeToken: 'ok' }, 'guarded');
    expect([(await ok()).status, (await ok()).status, (await ok()).status]).toEqual([201, 201, 429]);
    expect(await stored()).toBe(2);
  });

  it('🔒 takes the per-form limit before the human check when the address is not known', async () => {
    await make({ key: 'guarded', settings: { requireChallenge: true } });
    const check = vi.fn(async () => new Response(JSON.stringify({ success: false })));
    vi.stubGlobal('fetch', check);
    const app = publicApp(db, { keys, rateLimiter: new MemoryRateLimiter(), env: { ...CHALLENGE, LUMIBASE_FORMS_FORM_RATE_LIMIT: '2' } });
    const statuses = [];
    for (let i = 0; i < 4; i += 1) statuses.push((await app('POST', '/guarded/submissions', { data: DATA, challengeToken: 'junk' })).status);
    expect(statuses).toEqual([422, 422, 429, 429]);
    expect(check).toHaveBeenCalledTimes(2);
  });

  it('🔒 stores up to the daily limit of the site, one address a tenth of it, and no more than a quarter in an hour', async () => {
    await make();
    await make({}, B);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const rateLimiter = new MemoryRateLimiter();
      const env = { LUMIBASE_FORMS_SITE_DAILY_LIMIT: '20' };
      const send = sender({ rateLimiter, env });
      expect([(await send(1)).status, (await send(1)).status]).toEqual([201, 201]);
      const third = await send(1);
      expect(third.status).toBe(429);
      expect(third.json.errors?.[0]?.code).toBe('RATE_LIMITED');
      // The hour: five of the twenty, then the site has room again an hour later.
      let n = 2;
      for (let i = 0; i < 3; i += 1) expect((await send(n++)).status).toBe(201);
      const hour = await send(n++);
      expect(hour.status).toBe(429);
      expect(Number(hour.headers.get('retry-after'))).toBeLessThanOrEqual(3_600);
      for (let h = 1; h <= 3; h += 1) {
        vi.setSystemTime(Date.now() + 3_601_000);
        for (let i = 0; i < 5; i += 1) expect((await send(n++)).status, `hour ${h}`).toBe(201);
      }
      expect(await stored()).toBe(20);
      // The day: nothing more, whoever asks, until it is over.
      vi.setSystemTime(Date.now() + 3_601_000);
      const over = await send(n++);
      expect(over.status).toBe(429);
      expect(Number(over.headers.get('retry-after'))).toBeGreaterThan(3_600);
      expect(await stored()).toBe(20);
      expect((await sender({ rateLimiter, env, siteId: B })(99)).status).toBe(201);
      // Staff are told once for each limit, however many visitors are turned away.
      await send(n++);
      const told = await db.select().from(auditLog).where(and(eq(auditLog.siteId, A), eq(auditLog.event, 'form_submission_limit_reached')));
      expect(told.map((t) => (t.metadata as { limit: string }).limit).sort()).toEqual(['address_day', 'site_day', 'site_hour']);
      // One address alone at its share is what a proxy that is not listed looks like: the entry says so.
      expect((told.find((t) => (t.metadata as { limit: string }).limit === 'address_day')!.metadata as { note: string }).note).toContain('LUMIBASE_TRUSTED_PROXIES');
    } finally {
      vi.useRealTimers();
    }
  });

  it('🔒 keeps stored spam out of the day of real answers, and drops it unseen above its own', async () => {
    await make();
    const rateLimiter = recorder();
    const send = sender({ rateLimiter, env: { LUMIBASE_FORMS_SITE_DAILY_LIMIT: '10', LUMIBASE_FORMS_RATE_LIMIT: '0' } });
    // Ten is the day; spam may use two of its own.
    for (let i = 0; i < 6; i += 1) {
      const res = await send(1, { data: DATA, website: 'http://spam' });
      expect(res.status).toBe(201);
      expect(res.headers.get('retry-after')).toBeNull();
    }
    expect(await stored()).toBe(2);
    expect(rateLimiter.daily().filter((k) => !k.endsWith(':forms:day-spam'))).toEqual([]);
    // Four were dropped unseen. Staff are told once: a real answer taken for spam is lost from here on.
    const told = await db.select().from(auditLog).where(and(eq(auditLog.siteId, A), eq(auditLog.event, 'form_submission_limit_reached')));
    expect(told.map((t) => (t.metadata as { limit: string }).limit)).toEqual(['site_day_spam']);
    // The day of real answers is untouched.
    expect((await send(2)).status).toBe(201);
    expect(await stored()).toBe(3);
  });

  it('🔒 does not count a proxy as a visitor: behind a peer that is not listed nobody shares a bucket', async () => {
    await make();
    await make({}, B);
    const rateLimiter = recorder();
    const env = { LUMIBASE_FORMS_RATE_LIMIT: '1', LUMIBASE_FORMS_SITE_DAILY_LIMIT: '20' };
    // Node behind a reverse proxy at 172.18.0.5 that LUMIBASE_TRUSTED_PROXIES does not list.
    const via = (siteId: string, visitor: number) => publicApp(db, { keys, rateLimiter, siteId, env, peer: '172.18.0.5' })('POST', '/contact/submissions', { data: DATA }, { 'x-forwarded-for': `203.0.113.${visitor}` });
    for (let i = 0; i < 4; i += 1) expect((await via(i % 2 ? A : B, i)).status, String(i)).toBe(201);
    // The same for a peer in the shared address space of overlay networks and cloud load balancers.
    for (const peer of ['100.64.0.7', '100.127.3.1', 'fec0::5']) expect((await publicApp(db, { keys, rateLimiter, siteId: B, env, peer })('POST', '/contact/submissions', { data: DATA })).status, peer).toBe(201);
    expect(rateLimiter.keysSeen.filter((k) => /172\.18|100\.|fec0|:ip:|day-ip/.test(k))).toEqual([]);
    // With the proxy listed, each visitor is counted, per site.
    const listed = (visitor: number) => publicApp(db, { keys, rateLimiter, env: { ...env, LUMIBASE_TRUSTED_PROXIES: '172.18.0.0/16' }, peer: '172.18.0.5' })('POST', '/contact/submissions', { data: DATA }, { 'x-forwarded-for': `203.0.113.${visitor}` });
    expect([(await listed(1)).status, (await listed(1)).status, (await listed(2)).status]).toEqual([201, 429, 201]);
    expect(rateLimiter.keysSeen).toContain(`rl:${A}:forms:ip:203.0.113.1`);
    // A peer with a public address is a visitor: its header is not believed.
    const direct = publicApp(db, { keys, rateLimiter, env, peer: '198.51.100.9' });
    await direct('POST', '/contact/submissions', { data: DATA }, { 'x-forwarded-for': '203.0.113.77' });
    expect(rateLimiter.keysSeen).toContain(`rl:${A}:forms:ip:198.51.100.9`);
    expect(rateLimiter.keysSeen.join()).not.toContain('203.0.113.77');
  });

  it('🔒 takes from the daily limits only for a submission that is stored', async () => {
    await make();
    await make({ key: 'strict', settings: { spamAction: 'drop' } });
    await make({ key: 'guarded', settings: { requireChallenge: true } });
    const rateLimiter = recorder();
    const send = sender({ rateLimiter, env: CHALLENGE });
    expect((await send(1, { data: DATA }, 'guarded')).status).toBe(422);
    expect((await send(1, { data: { name: 'x' } })).status).toBe(422);
    expect((await send(1, { data: DATA, website: 'http://spam' }, 'strict')).status).toBe(201);
    expect((await send(1, { data: DATA }, 'missing')).status).toBe(404);
    expect(rateLimiter.daily()).toEqual([]);
    const first = await send(1, { data: DATA, idempotencyKey: 'retry-0001' });
    expect(rateLimiter.daily()).toEqual([`rl:${A}:forms:day-ip:198.51.100.1`, `rl:${A}:forms:hour`, `rl:${A}:forms:day`]);
    // A retry of a stored answer gets the same id and takes nothing.
    const again = await send(1, { data: DATA, idempotencyKey: 'retry-0001' });
    expect(again.json.data).toEqual(first.json.data);
    expect(rateLimiter.daily()).toHaveLength(3);
    // Spam that is kept takes space, so it counts, against a day of its own.
    expect((await send(2, { data: DATA, website: 'http://spam' })).status).toBe(201);
    expect(rateLimiter.daily().slice(3)).toEqual([`rl:${A}:forms:day-spam`]);
  });

  it('🔒 refuses a body one byte over 64 KiB, or over what the operator set', async () => {
    await make();
    const bodyOf = (bytes: number) => {
      const empty = JSON.stringify({ data: { ...DATA, message: '' } }).length;
      return { data: { ...DATA, message: 'x'.repeat(bytes - empty) } };
    };
    const send = sender({});
    expect((await send(1, bodyOf(65_537))).status).toBe(413);
    expect((await send(1, bodyOf(65_536))).status).not.toBe(413);
    const small = sender({ env: { LUMIBASE_FORMS_MAX_BODY_BYTES: '2048' } });
    expect((await small(1, bodyOf(2_049))).status).toBe(413);
    expect((await small(1, bodyOf(2_048))).status).toBe(201);
  });

  it('takes nothing for a request with the wrong content type', async () => {
    await make();
    const rateLimiter = recorder();
    const res = await publicApp(db, { keys, rateLimiter })('POST', '/contact/submissions', { data: DATA }, { 'content-type': 'text/plain' });
    expect(res.status).toBe(415);
    expect(rateLimiter.keysSeen).toEqual([]);
  });

  it('limits reads of a form per address before the shared cache, and serves them without a limiter', async () => {
    await make();
    const read = publicApp(db, { keys, rateLimiter: new MemoryRateLimiter(), env: { LUMIBASE_FORMS_READ_RATE_LIMIT: '2' } });
    const from = (n: number) => read('GET', '/contact/public', undefined, { 'cf-connecting-ip': `198.51.100.${n}` });
    expect([(await from(1)).status, (await from(1)).status]).toEqual([200, 200]);
    const over = await from(1);
    expect(over.status).toBe(429);
    expect(over.headers.get('retry-after')).toBeTruthy();
    expect(over.headers.get('cache-control')).toBe('no-store');
    expect((await from(2)).status).toBe(200);
    expect((await publicApp(db, { rateLimiter: null })('GET', '/contact/public')).status).toBe(200);
  });

  describe('notification emails', () => {
    const OFF = { LUMIBASE_MAIL_ENABLED: 'false' };
    /** Store without the routing of the request: caught as spam, then released. */
    const store = async (n: number, ref = 'contact') => {
      const ids: string[] = [];
      for (let i = 0; i < n; i += 1) {
        const res = await publicApp(db, { keys, env: OFF })('POST', `/${ref}/submissions`, { data: DATA, website: 'hold' });
        const id = res.json.data.id as string;
        await db.update(formSubmissions).set({ status: 'received', notifyStatus: 'pending', flags: [], routeAfter: new Date(Date.now() - 60_000 + i) }).where(eq(formSubmissions.id, id));
        ids.push(id);
      }
      return ids;
    };
    const statuses = async (ids: string[]) => {
      const rows = await db.select().from(formSubmissions).where(eq(formSubmissions.siteId, A));
      return ids.map((id) => rows.find((r) => r.id === id)!.notifyStatus);
    };

    it('🔒 sends at most the hourly number per form; the rest stays in the inbox without one', async () => {
      await make({ settings: { notifyEmails: ['ops@example.com'] } });
      const ids = await store(3);
      const send = vi.fn(async () => ({ ok: true }));
      const deps: RoutingDeps = { db, emailService: mailer(send), cache: new MemoryCacheProvider(), rateLimiter: new MemoryRateLimiter(), notifyHourlyLimit: 2 };
      await sweepFormRouting(deps);
      expect(send).toHaveBeenCalledTimes(2);
      expect(await statuses(ids)).toEqual(['sent', 'sent', 'suppressed']);
      // Two hours later there is room again, but a suppressed email stays that way.
      await sweepFormRouting({ ...deps, rateLimiter: new MemoryRateLimiter(), now: () => new Date(Date.now() + 2 * 3_600_000) });
      expect(send).toHaveBeenCalledTimes(2);
      const [third] = await db.select().from(formSubmissions).where(eq(formSubmissions.id, ids[2]!));
      // The one try it had is counted, and nothing was sent in it.
      expect(third).toMatchObject({ status: 'received', notifyAttempts: 1, notifyError: null });
      expect(third!.dispatchedAt).not.toBeNull();
    });

    it('🔒 takes one unit for a message however often it is retried', async () => {
      await make({ settings: { notifyEmails: ['ops@example.com'] } });
      const ids = await store(1);
      let calls = 0;
      const rateLimiter = recorder();
      let clock = Date.now();
      const deps: RoutingDeps = { db, emailService: mailer(async () => ({ ok: ++calls === 5, error: 'busy' })), cache: new MemoryCacheProvider(), rateLimiter, notifyHourlyLimit: 1, now: () => new Date(clock) };
      for (let i = 0; i < 5; i += 1, clock += 3 * 3_600_000) await sweepFormRouting(deps);
      expect(calls).toBe(5);
      expect(await statuses(ids)).toEqual(['sent']);
      expect(rateLimiter.keysSeen).toHaveLength(1);
    });


    const TEAM = ['ops@example.com', 'admin@forms.test', 'editor@forms.test'];
    const today = (cache: MemoryCacheProvider) => cache.increment(notifyBudgetKey(A, Date.now()), 0);

    it('🔒 refuses a recipient who is not an active user of this site when the form is saved', async () => {
      const staff = staffApp(db, { keys });
      const outside = await staff('POST', '/', { ...CONTACT, settings: { notifyEmails: ['ops@example.com', 'victim@elsewhere.example'] } });
      expect(outside.status).toBe(422);
      expect(outside.json.errors?.[0]).toMatchObject({ code: 'NOTIFY_RECIPIENT_NOT_ALLOWED', field: 'settings.notifyEmails' });
      expect(outside.text).not.toContain('victim@elsewhere.example');
      await make();
      const id = await formId(A);
      expect((await staff('PATCH', `/${id}`, { settings: { notifyEmails: ['victim@elsewhere.example'] } })).status).toBe(422);
      // Staff of another site only, a user who is not active, an anonymous one, and a
      // member of the website: active and of this site, but without Studio access.
      const others = ['usr_forms_b_only', 'usr_forms_invited', 'usr_forms_anon', 'usr_forms_member'];
      await db.insert(users).values([{ id: others[0]!, email: 'b-only@forms.test', status: 'active' }, { id: others[1]!, email: 'invited@forms.test', status: 'invited' }, { id: others[2]!, email: 'anon@forms.test', status: 'active', isAnonymous: true }, { id: others[3]!, email: 'member@forms.test', status: 'active' }]);
      try {
        await db.insert(userSites).values([{ siteId: B, userId: others[0]! }, { siteId: A, userId: others[1]! }, { siteId: A, userId: others[2]! }, { siteId: A, userId: others[3]! }]);
        await db.insert(userPolicies).values([{ siteId: B, userId: others[0]!, policyId: studioPolicy(B) }, { siteId: A, userId: others[1]!, policyId: studioPolicy(A) }, { siteId: A, userId: others[2]!, policyId: studioPolicy(A) }]);
        for (const email of ['b-only@forms.test', 'invited@forms.test', 'anon@forms.test', 'member@forms.test']) expect((await staff('PATCH', `/${id}`, { settings: { notifyEmails: [email] } })).status, email).toBe(422);
        expect((await staff('PATCH', `/${id}`, { settings: { notifyEmails: [' OPS@example.com'] } })).status).toBe(200);
        // A form saved before this rule keeps its list and can still be edited; only a new address is asked about.
        await db.execute(sql`update lumibase_form_definitions set settings = jsonb_set(settings, '{notifyEmails}', '["ops@example.com","sales@elsewhere.example"]'::jsonb) where id = ${id}`);
        expect((await staff('PATCH', `/${id}`, { name: 'Renamed', settings: { notifyEmails: ['ops@example.com', 'sales@elsewhere.example'], successMessage: 'Thanks' } })).status).toBe(200);
        expect((await staff('PATCH', `/${id}`, { settings: { notifyEmails: ['ops@example.com', 'sales@elsewhere.example', 'member@forms.test'] } })).status).toBe(422);
      } finally {
        await db.delete(users).where(inArray(users.id, others));
      }
    });

    it('🔒 checks the recipients again for every email, and leaves out who is no longer of the site', async () => {
      await make({ settings: { notifyEmails: TEAM } });
      // The editor leaves the site; a recipient written straight into the form never was of it.
      await db.delete(userSites).where(and(eq(userSites.siteId, A), eq(userSites.userId, EDITOR)));
      await db.execute(sql`update lumibase_form_definitions set settings = jsonb_set(settings, '{notifyEmails}', settings->'notifyEmails' || '["victim@elsewhere.example"]'::jsonb) where site_id = ${A}`);
      // The editor is told who they are, before any answer arrives; a form of another site is not answered about.
      const who = await staffApp(db, { keys })('GET', `/${await formId(A)}/notify-recipients`);
      expect(who.json.data).toEqual({ excluded: ['editor@forms.test', 'victim@elsewhere.example'] });
      expect((await staffApp(db, { keys, siteId: B })('GET', `/${await formId(A)}/notify-recipients`)).status).toBe(404);
      const ids = await store(1);
      const send = vi.fn(async (_m: { to: readonly string[] }) => ({ ok: true }));
      await sweepFormRouting({ db, emailService: mailer(send as never), cache: new MemoryCacheProvider() });
      expect(send.mock.calls.map((c) => c[0].to)).toEqual([['ops@example.com'], ['admin@forms.test']]);
      const [row] = await db.select().from(formSubmissions).where(eq(formSubmissions.id, ids[0]!));
      expect(row).toMatchObject({ notifyStatus: 'sent', notifyError: `${LEFT_OUT_NOTE}2` });
      // The inbox gives the number, not a sentence of the server.
      const inbox = await staffApp(db, { keys })('GET', `/${await formId(A)}/submissions`);
      expect(inbox.json.data[0].notify).toMatchObject({ status: 'sent', error: null, leftOut: 2 });
      // Nobody left: nothing goes out, and the inbox says why.
      await db.delete(userSites).where(and(eq(userSites.siteId, A), inArray(userSites.userId, [OPS, 'usr_forms_admin'])));
      const [next] = await store(1);
      await sweepFormRouting({ db, emailService: mailer(send as never), cache: new MemoryCacheProvider() });
      expect(send).toHaveBeenCalledTimes(2);
      expect((await statuses([next!]))[0]).toBe('failed');
    });

    it('🔒 sends at most the daily number of the site, counted in recipients, over all its forms', async () => {
      await make({ settings: { notifyEmails: TEAM } });
      await make({ key: 'second', settings: { notifyEmails: TEAM } });
      const cache = new MemoryCacheProvider();
      const send = vi.fn(async () => ({ ok: true }));
      const deps: RoutingDeps = { db, emailService: mailer(send), cache, notifyMailsPerDay: 7, notifyHourlyLimit: 0 };
      const ids = [...(await store(2)), ...(await store(1, 'second'))];
      await sweepFormRouting(deps);
      // Two answers of three recipients fit in seven, the third does not, in whole or in part.
      expect(send).toHaveBeenCalledTimes(6);
      expect(await today(cache)).toBe(6);
      expect((await statuses(ids)).sort()).toEqual(['sent', 'sent', 'suppressed']);
      const held = (await db.select().from(formSubmissions).where(eq(formSubmissions.siteId, A))).find((r) => r.notifyStatus === 'suppressed')!;
      expect(held).toMatchObject({ notifyAttempts: 1, notifyError: expect.stringContaining('daily') });
      expect(held.dispatchedAt).not.toBeNull();
      const told = () => db.select().from(auditLog).where(and(eq(auditLog.siteId, A), eq(auditLog.event, 'form_notifications_suppressed')));
      expect((await told()).map((t) => t.metadata)).toMatchObject([{ limit: 'site_day' }]);
      // It is not sent later either, and another site has its own day.
      await sweepFormRouting({ ...deps, now: () => new Date(Date.now() + 3_600_000) });
      expect(send).toHaveBeenCalledTimes(6);
      expect(await cache.increment(notifyBudgetKey(B, Date.now()), 0)).toBe(0);
      // `0` sends none. Staff were told once for the day, not once per answer.
      const [more] = await store(1);
      await sweepFormRouting({ ...deps, notifyMailsPerDay: 0, now: () => new Date(Date.now() + 2 * 3_600_000) });
      expect(await told()).toHaveLength(1);
      expect(send).toHaveBeenCalledTimes(6);
      expect(await statuses([more!])).toEqual(['suppressed']);
    });

    it('🔒 sends nothing while the emails of the site cannot be counted', async () => {
      await make({ settings: { notifyEmails: ['ops@example.com'] } });
      const ids = await store(1);
      const send = vi.fn(async () => ({ ok: true }));
      const down = Object.assign(new MemoryCacheProvider(), { increment: async () => { throw new Error('down'); } });
      const garbage = Object.assign(new MemoryCacheProvider(), { increment: async () => Number.NaN });
      let clock = Date.now();
      for (const cache of [undefined, down, garbage]) {
        await sweepFormRouting({ db, emailService: mailer(send), cache, now: () => new Date(clock) });
        clock += 3 * 3_600_000;
      }
      expect(send).not.toHaveBeenCalled();
      const [row] = await db.select().from(formSubmissions).where(eq(formSubmissions.id, ids[0]!));
      expect(row).toMatchObject({ notifyStatus: 'pending', notifyAttempts: 3, notifyError: expect.stringContaining('cannot be counted') });
      // The counter is back: the email goes out, once.
      await sweepFormRouting({ db, emailService: mailer(send), cache: new MemoryCacheProvider(), now: () => new Date(clock) });
      expect(send).toHaveBeenCalledTimes(1);
      expect(await statuses(ids)).toEqual(['sent']);
    });

    it('🔒 a retry reaches only the recipients an earlier try did not, and counts each once', async () => {
      await make({ settings: { notifyEmails: TEAM } });
      const ids = await store(1);
      const cache = new MemoryCacheProvider();
      const sent: string[] = [];
      let adminRefused = 2;
      const send = async (m: { to: readonly string[] }) => {
        if (m.to[0] === 'admin@forms.test' && adminRefused-- > 0) return { ok: false, error: 'mailbox full' };
        sent.push(...m.to);
        return { ok: true };
      };
      let clock = Date.now();
      const deps: RoutingDeps = { db, emailService: mailer(send as never), cache, notifyMailsPerDay: 100, now: () => new Date(clock) };
      await sweepFormRouting(deps);
      expect(sent).toEqual(['ops@example.com', 'editor@forms.test']);
      expect(await statuses(ids)).toEqual(['pending']);
      expect(await today(cache)).toBe(2);
      for (let i = 0; i < 2; i += 1) {
        clock += 3 * 3_600_000;
        await sweepFormRouting(deps);
      }
      expect(sent).toEqual(['ops@example.com', 'editor@forms.test', 'admin@forms.test']);
      expect(await statuses(ids)).toEqual(['sent']);
      // Three people, three units: what the mail server refused was given back each time.
      const days = new Set([notifyBudgetKey(A, Date.now()), notifyBudgetKey(A, clock - 3 * 3_600_000), notifyBudgetKey(A, clock)]);
      let counted = 0;
      for (const key of days) counted += await cache.increment(key, 0);
      expect(counted).toBe(3);
    });

    it('🔒 writes to nobody twice when the result of a finished email could not be saved', async () => {
      await make({ settings: { notifyEmails: TEAM } });
      const ids = await store(1);
      const cache = new MemoryCacheProvider();
      const send = vi.fn(async () => ({ ok: true }));
      // The database fails exactly when the row is to be marked as sent.
      let fail = true;
      const flaky = new Proxy(db, {
        get(target, prop, receiver) {
          if (prop !== 'update') return Reflect.get(target, prop, receiver);
          return (table: never) => {
            const builder = target.update(table);
            return new Proxy(builder, {
              get(b, p, r) {
                if (p !== 'set') return Reflect.get(b, p, r);
                return (values: { notifyStatus?: string }) => {
                  if (fail && values.notifyStatus === 'sent') {
                    fail = false;
                    throw new Error('database down');
                  }
                  return (b as { set(v: unknown): unknown }).set(values);
                };
              },
            });
          };
        },
      }) as Database;
      await sweepFormRouting({ db: flaky, emailService: mailer(send), cache });
      expect(send).toHaveBeenCalledTimes(3);
      const [held] = await db.select().from(formSubmissions).where(eq(formSubmissions.id, ids[0]!));
      // The try is counted before the first send, so it is on the row although its end was not saved.
      expect(held).toMatchObject({ notifyStatus: 'pending', notifyAttempts: 1 });
      expect(held!.notifiedRecipients).toHaveLength(3);
      expect(held!.notifiedRecipients.join()).not.toContain('@');
      // After the lease, with no cache at all: nobody is written to again, nothing more is counted.
      await sweepFormRouting({ db, emailService: mailer(send), now: () => new Date(Date.now() + 6 * 60_000) });
      expect(send).toHaveBeenCalledTimes(3);
      expect(await statuses(ids)).toEqual(['sent']);
      expect(await today(cache)).toBe(3);
    });

    /** A database that stops answering writes once `dead()` says so: the worker is gone. */
    const dyingDb = (dead: () => boolean) =>
      new Proxy(db, {
        get(target, prop, receiver) {
          if (prop === 'update' && dead()) return () => { throw new Error('killed'); };
          return Reflect.get(target, prop, receiver);
        },
      }) as Database;

    it('🔒 a worker that dies after the send has used a try: the email is not sent for ever, and the day is not used up', async () => {
      await make({ settings: { notifyEmails: ['ops@example.com'] } });
      const ids = await store(1);
      const cache = new MemoryCacheProvider();
      const rateLimiter = recorder();
      let clock = Date.now();
      let sends = 0;
      // Every worker sends, and is gone before it can write anything down.
      for (let pass = 0; pass < 12; pass += 1, clock += 6 * 60_000) {
        let dead = false;
        const send = async () => { sends += 1; dead = true; return { ok: true }; };
        await sweepFormRouting({ db: dyingDb(() => dead), emailService: mailer(send), cache, rateLimiter, notifyMailsPerDay: 100, now: () => new Date(clock) });
      }
      // One message per try, and the tries end.
      expect(sends).toBe(NOTIFY_MAX_ATTEMPTS);
      const [row] = await db.select().from(formSubmissions).where(eq(formSubmissions.id, ids[0]!));
      expect(row).toMatchObject({ notifyStatus: 'failed', notifyError: expect.stringContaining('No try') });
      expect(row!.notifyAttempts).toBe(NOTIFY_MAX_ATTEMPTS + 1);
      // One unit of the hour for the message, and of the day one per message that was really sent.
      expect(rateLimiter.keysSeen).toHaveLength(1);
      let counted = 0;
      for (const day of new Set([Date.now(), clock].map((t) => notifyBudgetKey(A, t)))) counted += await cache.increment(day, 0);
      expect(counted).toBe(NOTIFY_MAX_ATTEMPTS);
      // It has left the queue.
      expect(await sweepFormRouting({ db, emailService: mailer(async () => ({ ok: true })), cache, now: () => new Date(clock + 86_400_000) })).toBe(0);
    });

    it('🔒 a worker that dies before it sends takes nothing from the day or the hour, and still ends', async () => {
      await make({ settings: { notifyEmails: ['ops@example.com'] } });
      const ids = await store(1);
      // The event and the flows are done; only the email is left.
      await db.update(formSubmissions).set({ dispatchedAt: new Date() }).where(eq(formSubmissions.id, ids[0]!));
      const cache = new MemoryCacheProvider();
      const rateLimiter = recorder();
      const send = vi.fn(async () => ({ ok: true }));
      // The form cannot be read: every worker stops there, every time.
      const blind = new Proxy(db, { get: (target, prop, receiver) => (prop === 'select' ? () => { throw new Error('killed'); } : Reflect.get(target, prop, receiver)) }) as Database;
      let clock = Date.now();
      for (let pass = 0; pass < NOTIFY_MAX_ATTEMPTS; pass += 1, clock += 6 * 60_000) {
        await expect(routeSubmission({ db: blind, emailService: mailer(send), cache, rateLimiter, now: () => new Date(clock) }, A, ids[0]!)).rejects.toThrow('killed');
      }
      expect(await statuses(ids)).toEqual(['pending']);
      // The end is reached before the form is read, so it is reached although the form cannot be.
      expect(await routeSubmission({ db: blind, emailService: mailer(send), cache, rateLimiter, now: () => new Date(clock) }, A, ids[0]!)).toBe(true);
      expect(await statuses(ids)).toEqual(['failed']);
      expect(send).not.toHaveBeenCalled();
      expect(rateLimiter.keysSeen).toHaveLength(0);
      expect(await today(cache)).toBe(0);
    });

    it('🔒 a worker whose lease ran out stops: it sends no more, and does not undo what the next worker wrote', async () => {
      await make({ settings: { notifyEmails: TEAM } });
      const ids = await store(1);
      const cache = new MemoryCacheProvider();
      const sent: string[] = [];
      // The mail server hangs on the first message of the first worker.
      let release!: () => void;
      const hanging = new Promise<void>((resolve) => { release = resolve; });
      let waiting!: () => void;
      const reachedSend = new Promise<void>((resolve) => { waiting = resolve; });
      const slow = async (m: { to: readonly string[] }) => {
        sent.push(`first:${m.to[0]}`);
        waiting();
        await hanging;
        return { ok: true };
      };
      const t0 = Date.now();
      const first = routeSubmission({ db, emailService: mailer(slow as never), cache, notifyMailsPerDay: 100, now: () => new Date(t0) }, A, ids[0]!);
      await reachedSend;
      // Six minutes later the lease is over; a second worker takes the row and finishes it.
      const quick = async (m: { to: readonly string[] }) => { sent.push(`second:${m.to[0]}`); return { ok: true }; };
      expect(await routeSubmission({ db, emailService: mailer(quick as never), cache, notifyMailsPerDay: 100, now: () => new Date(t0 + 6 * 60_000) }, A, ids[0]!)).toBe(true);
      release();
      await first;
      // The first worker sent the one message that was under way, and nothing after it.
      expect(sent).toEqual(['first:ops@example.com', 'second:ops@example.com', 'second:admin@forms.test', 'second:editor@forms.test']);
      const [row] = await db.select().from(formSubmissions).where(eq(formSubmissions.id, ids[0]!));
      expect(row).toMatchObject({ notifyStatus: 'sent', notifyError: null });
      expect([...row!.notifiedRecipients].sort()).toHaveLength(3);
      expect(new Set(row!.notifiedRecipients).size).toBe(3);
      // Four messages left, four are counted: what the first worker did not send was given back.
      expect(await today(cache)).toBe(4);
    });

    it('🔒 does not wait for a mail server that does not answer', async () => {
      await make({ settings: { notifyEmails: ['ops@example.com'] } });
      const ids = await store(1);
      const cache = new MemoryCacheProvider();
      const never = () => new Promise<never>(() => undefined);
      await sweepFormRouting({ db, emailService: mailer(never), cache, sendTimeoutMs: 20 });
      const [row] = await db.select().from(formSubmissions).where(eq(formSubmissions.id, ids[0]!));
      expect(row).toMatchObject({ notifyStatus: 'pending', notifyAttempts: 1, notifyError: expect.stringContaining('in time') });
      // Nobody knows whether it left, so it stays counted.
      expect(await today(cache)).toBe(1);
    });

    it('sends when the limiter is down', async () => {
      await make({ settings: { notifyEmails: ['ops@example.com'] } });
      const ids = await store(1);
      await sweepFormRouting({ db, emailService: mailer(async () => ({ ok: true })), cache: new MemoryCacheProvider(), rateLimiter: { consume: async () => { throw new Error('down'); } } });
      expect(await statuses(ids)).toEqual(['sent']);
    });
  });
  describe('routing that keeps failing', () => {
    const feedOn = () => db.insert(settings).values({ siteId: A, key: 'cdc_feed', value: { enabled: true, retentionDays: 7 }, scope: 'site' });
    const hold = async (siteId = A, routeAfter = new Date(Date.now() - 60_000)) => {
      const res = await publicApp(db, { keys, siteId, env: { LUMIBASE_MAIL_ENABLED: 'false' } })('POST', '/contact/submissions', { data: DATA, website: 'hold' });
      const id = res.json.data.id as string;
      await db.update(formSubmissions).set({ status: 'received', flags: [], routeAfter }).where(eq(formSubmissions.id, id));
      return id;
    };
    const flow = () => db.execute(sql`insert into lumibase_flows (id, site_id, name, trigger_type, status, trigger_options, graph) values ('flow_forms_limits', ${A}, 'all', 'event', 'active', '{"formSubmission":"*"}', '{"nodes":[],"edges":[]}')`);

    it('🔒 gives up the event and the flows after a fixed number of tries, visibly, and writes the feed event once', async () => {
      await feedOn();
      await make({ settings: { notifyEmails: ['ops@example.com'] } });
      await flow();
      const id = await hold();
      await db.update(formSubmissions).set({ notifyStatus: 'pending' }).where(eq(formSubmissions.id, id));
      const queue = { enqueue: async (name: string) => { if (name === 'flow-events') throw new Error('queue down'); }, process: () => undefined } as never;
      const send = vi.fn(async () => ({ ok: true }));
      let clock = Date.now();
      // The tries are counted on the row: the worker of each try has a cache of its own.
      const deps = (): RoutingDeps => ({ db, emailService: mailer(send), queue, cache: new MemoryCacheProvider(), now: () => new Date(clock) });
      for (let i = 1; i < DISPATCH_MAX_ATTEMPTS; i += 1, clock += 6 * 60_000) {
        expect(await sweepFormRouting(deps()), String(i)).toBe(0);
        const [row] = await db.select().from(formSubmissions).where(eq(formSubmissions.id, id));
        expect(row).toMatchObject({ dispatchedAt: null, flags: [], notifyStatus: 'pending' });
      }
      expect(await sweepFormRouting(deps())).toBe(1);
      const [row] = await db.select().from(formSubmissions).where(eq(formSubmissions.id, id));
      expect(row!.dispatchedAt).not.toBeNull();
      expect(row).toMatchObject({ status: 'received', flags: [DISPATCH_FAILED_FLAG], notifyStatus: 'sent' });
      expect(send).toHaveBeenCalledTimes(1);
      expect(await db.select().from(cdcChangeEvents).where(eq(cdcChangeEvents.siteId, A))).toHaveLength(1);
      const audit = await db.select().from(auditLog).where(and(eq(auditLog.siteId, A), eq(auditLog.event, 'form_submission_dispatch_failed')));
      expect(audit).toHaveLength(1);
      expect(audit[0]!.metadata).toMatchObject({ submissionId: id, attempts: DISPATCH_MAX_ATTEMPTS });
      // It has left the queue for good.
      clock += 24 * 3_600_000;
      expect(await sweepFormRouting(deps())).toBe(0);
      expect(await db.select().from(cdcChangeEvents).where(eq(cdcChangeEvents.siteId, A))).toHaveLength(1);
      // Staff see the flag in the inbox.
      const inbox = await staffApp(db, { keys })('GET', `/${await formId(A)}/submissions`);
      expect(inbox.json.data[0].flags).toEqual([DISPATCH_FAILED_FLAG]);
    });

    it('🔒 counts a try when the row is taken, so a worker that dies has used one, with or without a cache', async () => {
      await make();
      await flow();
      const id = await hold();
      const enqueue = vi.fn(async () => undefined);
      const queue = { enqueue, process: () => undefined } as never;
      // The worker takes the row and is gone before it reads the form.
      const dying = new Proxy(db, { get: (target, prop, receiver) => (prop === 'select' ? () => { throw new Error('killed'); } : Reflect.get(target, prop, receiver)) }) as Database;
      let clock = Date.now();
      for (let i = 0; i < DISPATCH_MAX_ATTEMPTS; i += 1, clock += 6 * 60_000) await expect(routeSubmission({ db: dying, emailService: null, queue, now: () => new Date(clock) }, A, id)).rejects.toThrow('killed');
      expect((await db.select().from(formSubmissions).where(eq(formSubmissions.id, id)))[0]).toMatchObject({ dispatchedAt: null, dispatchAttempts: DISPATCH_MAX_ATTEMPTS, flags: [] });
      // Every try is used: the next worker gives up instead of starting the flows after all.
      expect(await routeSubmission({ db, emailService: null, queue, now: () => new Date(clock) }, A, id)).toBe(true);
      expect(enqueue).not.toHaveBeenCalled();
      const [row] = await db.select().from(formSubmissions).where(eq(formSubmissions.id, id));
      expect(row!.dispatchedAt).not.toBeNull();
      expect(row!.flags).toEqual([DISPATCH_FAILED_FLAG]);
    });

    it('🔒 gives up a submission whose form cannot be read, instead of taking it for ever', async () => {
      await make({ settings: { notifyEmails: ['ops@example.com'] } });
      await flow();
      const id = await hold();
      await db.update(formSubmissions).set({ notifyStatus: 'pending' }).where(eq(formSubmissions.id, id));
      // What is stored for the form does not pass its schema: reading it throws, every time.
      await db.execute(sql`update lumibase_form_definitions set fields = '"nonsense"'::jsonb where site_id = ${A}`);
      const enqueue = vi.fn(async () => undefined);
      const send = vi.fn(async () => ({ ok: true }));
      let clock = Date.now();
      const deps = (): RoutingDeps => ({ db, emailService: mailer(send), queue: { enqueue, process: () => undefined } as never, cache: new MemoryCacheProvider(), now: () => new Date(clock) });
      for (let i = 0; i < DISPATCH_MAX_ATTEMPTS; i += 1, clock += 6 * 60_000) await expect(routeSubmission(deps(), A, id), String(i)).rejects.toThrow();
      // The event and the flows are given up before the form is read ...
      await expect(routeSubmission(deps(), A, id)).rejects.toThrow();
      let [row] = await db.select().from(formSubmissions).where(eq(formSubmissions.id, id));
      expect(row!.dispatchedAt).not.toBeNull();
      expect(row).toMatchObject({ flags: [DISPATCH_FAILED_FLAG], notifyStatus: 'pending' });
      expect(await db.select().from(auditLog).where(and(eq(auditLog.siteId, A), eq(auditLog.event, 'form_submission_dispatch_failed')))).toHaveLength(1);
      // ... and so is the email, after its own tries.
      for (let i = 0; i < 2 * NOTIFY_MAX_ATTEMPTS; i += 1) {
        clock += 6 * 60_000;
        await routeSubmission(deps(), A, id).catch(() => undefined);
      }
      [row] = await db.select().from(formSubmissions).where(eq(formSubmissions.id, id));
      expect(row).toMatchObject({ notifyStatus: 'failed' });
      expect(row!.notifyAttempts).toBe(NOTIFY_MAX_ATTEMPTS + 1);
      clock += 86_400_000;
      expect(await sweepFormRouting(deps())).toBe(0);
      expect(enqueue).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    });

    it('🔒 writes the feed event and its mark together, so a mark that fails leaves no second event', async () => {
      await feedOn();
      await make();
      const id = await hold();
      // The mark cannot be written on the first try.
      let fail = true;
      const wrap = <T extends object>(target: T): T =>
        new Proxy(target, {
          get(t, prop, receiver) {
            if (prop === 'transaction') return (fn: (tx: Database) => Promise<unknown>) => (t as unknown as { transaction(f: (tx: Database) => Promise<unknown>): Promise<unknown> }).transaction((tx) => fn(wrap(tx)));
            if (prop !== 'update') return Reflect.get(t, prop, receiver);
            return (table: never) => {
              const builder = (t as unknown as Database).update(table);
              return new Proxy(builder, {
                get(b, p, r) {
                  if (p !== 'set') return Reflect.get(b, p, r);
                  return (values: { feedWrittenAt?: Date }) => {
                    if (fail && values.feedWrittenAt) {
                      fail = false;
                      throw new Error('database down');
                    }
                    return (b as { set(v: unknown): unknown }).set(values);
                  };
                },
              });
            };
          },
        });
      let clock = Date.now();
      await expect(routeSubmission({ db: wrap(db), emailService: null, cache: new MemoryCacheProvider(), now: () => new Date(clock) }, A, id)).rejects.toThrow('database down');
      expect(await db.select().from(cdcChangeEvents).where(eq(cdcChangeEvents.siteId, A))).toHaveLength(0);
      clock += 6 * 60_000;
      expect(await routeSubmission({ db: wrap(db), emailService: null, cache: new MemoryCacheProvider(), now: () => new Date(clock) }, A, id)).toBe(true);
      expect(await db.select().from(cdcChangeEvents).where(eq(cdcChangeEvents.siteId, A))).toHaveLength(1);
    });

    it('🔒 deals a batch round robin, so the queue of one site does not keep another waiting', async () => {
      await make();
      await make({}, B);
      // Site A has the older and the longer queue.
      for (let i = 0; i < 6; i += 1) await hold(A, new Date(Date.now() - 3_600_000 + i));
      const waiting = await hold(B, new Date(Date.now() - 60_000));
      expect(await sweepFormRouting({ db, emailService: null, cache: new MemoryCacheProvider() }, { limit: 4 })).toBe(4);
      const rows = await db.select().from(formSubmissions).where(inArray(formSubmissions.siteId, [A, B]));
      expect(rows.find((r) => r.id === waiting)!.dispatchedAt).not.toBeNull();
      expect(rows.filter((r) => r.siteId === A && r.dispatchedAt !== null)).toHaveLength(3);
    });

    it('stops a retention pass at its budget and goes on in the next one', async () => {
      await make({ settings: { retentionDays: 1 } });
      for (let i = 0; i < 3; i += 1) await hold();
      const later = new Date(Date.now() + 3 * 86_400_000);
      expect(await sweepFormRetention({ db, scope: { include: [A] } }, later, { maxBatches: 0 })).toBe(0);
      expect(await sweepFormRetention({ db, scope: { include: [A] } }, later, { budgetMs: -1 })).toBe(0);
      expect(await stored()).toBe(3);
      expect(await sweepFormRetention({ db, scope: { include: [A] } }, later)).toBe(3);
      expect(await stored()).toBe(0);
    });
  });
});
