import { readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { auditLog, cdcChangeEvents, formSubmissions, settings, userSites, users, type Database } from '@lumibase/database';
import { CacheBackedRateLimiter, MemoryCacheProvider, MemoryRateLimiter } from '@lumibase/runtime';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../../__tests__/helpers/db-harness';
import type { EmailService } from '../../../services/email/email-service';
import { bodyLimit, notifyHourlyLimit, siteDailyIpLimit, siteDailyLimit } from '../limits';
import { assertSettingWritable } from '../../../services/settings-write-guard';
import { FORMS_MAIL_SETTING_KEY, notifyBudgetKey, notifyMailsPerDay, validateFormsMailSetting } from '../notify-policy';
import { sweepFormRetention } from '../privacy';
import { DISPATCH_FAILED_FLAG, DISPATCH_MAX_ATTEMPTS, routeSubmission, sweepFormRouting, type RoutingDeps } from '../routing';
import { A, B, cleanForms, CONTACT, EDITOR, OPS, publicApp, seedForms, setFormsFlag, staffApp, testKeys } from './forms-harness';

/** Limits of the anonymous write and of what it causes (E07 R5.1–R5.6; SEC-01, 02, 03, 05; epic #870). */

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
    return { keysSeen, daily: () => keysSeen.filter((k) => k.includes('site-day')), consume: (key: string, max: number, window: number) => (keysSeen.push(key), inner.consume(key, max, window)) };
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
    const daily = publicApp(db, { keys, rateLimiter: lost((key) => key.includes('site-day')) });
    expect((await daily('POST', '/contact/submissions', { data: DATA })).status).toBe(503);
    expect(counted.filter((key) => key.includes('site-day'))).toEqual([]);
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
    for (const prefix of ['rl:forms:ip:', 'rl:forms:form:', 'rl:forms:site-day-ip:', 'rl:forms:site-day:']) {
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
    expect(rateLimiter.keysSeen.filter((k) => /unknown|:ip:|site-day-ip/.test(k))).toEqual([]);
    expect(new Set(rateLimiter.keysSeen)).toEqual(new Set([`rl:forms:form:${A}:${await formId(A)}`, `rl:forms:site-day:${A}`, `rl:forms:form:${B}:${await formId(B)}`, `rl:forms:site-day:${B}`]));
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

  it('🔒 stores up to the daily limit of the site, and one address only a tenth of it', async () => {
    await make();
    await make({}, B);
    const rateLimiter = new MemoryRateLimiter();
    const env = { LUMIBASE_FORMS_SITE_DAILY_LIMIT: '20' };
    const send = sender({ rateLimiter, env });
    expect([(await send(1)).status, (await send(1)).status]).toEqual([201, 201]);
    const third = await send(1);
    expect(third.status).toBe(429);
    expect(third.json.errors?.[0]?.code).toBe('RATE_LIMITED');
    for (let n = 2; n <= 10; n += 1) for (const i of [1, 2]) expect((await send(n)).status, `${n}/${i}`).toBe(201);
    expect(await stored()).toBe(20);
    const over = await send(99);
    expect(over.status).toBe(429);
    expect(Number(over.headers.get('retry-after'))).toBeGreaterThan(3_600);
    expect(await stored()).toBe(20);
    expect((await sender({ rateLimiter, env, siteId: B })(99)).status).toBe(201);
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
    expect(rateLimiter.daily()).toEqual([`rl:forms:site-day-ip:${A}:198.51.100.1`, `rl:forms:site-day:${A}`]);
    // A retry of a stored answer gets the same id and takes nothing.
    const again = await send(1, { data: DATA, idempotencyKey: 'retry-0001' });
    expect(again.json.data).toEqual(first.json.data);
    expect(rateLimiter.daily()).toHaveLength(2);
    // Spam that is kept takes space, so it counts.
    expect((await send(2, { data: DATA, website: 'http://spam' })).status).toBe(201);
    expect(rateLimiter.daily()).toHaveLength(4);
  });

  it('🔒 refuses a character the database cannot store before it takes from the daily limits', async () => {
    await make();
    const rateLimiter = recorder();
    const send = sender({ rateLimiter });
    for (const bad of ['x\u0000', '\ud800', 'a\udc00b']) {
      for (const field of ['name', 'message', 'email']) {
        const res = await send(1, { data: { ...DATA, [field]: bad } });
        expect(res.status, `${field} ${JSON.stringify(bad)}`).toBe(422);
        expect(res.json.errors?.[0]).toMatchObject({ field: `data.${field}` });
      }
    }
    expect(await stored()).toBe(0);
    expect(rateLimiter.daily()).toEqual([]);
    // A whole pair is an ordinary character.
    expect((await send(1, { data: { ...DATA, name: 'Ada 😀' } })).status).toBe(201);
    expect(rateLimiter.daily()).toHaveLength(2);
  });

  it('answers a form id with such a character like any unknown form', async () => {
    const app = publicApp(db, { keys });
    expect((await app('GET', '/a%00/public')).status).toBe(404);
    expect((await app('POST', '/a%00/submissions', { data: DATA })).status).toBe(404);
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

  it('🔒 hands the websites of the form to the human check', async () => {
    await make({ settings: { requireChallenge: true, allowedOrigins: ['https://shop.example:8443'] } });
    const send = (hostname: string) => {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ success: true, hostname }))));
      return publicApp(db, { keys, env: CHALLENGE })('POST', '/contact/submissions', { data: DATA, challengeToken: 'tok' });
    };
    const foreign = await send('evil.example');
    expect(foreign.status).toBe(422);
    expect(foreign.json.errors?.[0]?.code).toBe('CHALLENGE_FAILED');
    expect(await stored()).toBe(0);
    expect((await send('shop.example')).status).toBe(201);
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
      expect(third).toMatchObject({ status: 'received', notifyAttempts: 0, notifyError: null });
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
      // A user of another site only, a user who is not active, and an anonymous one.
      await db.insert(users).values([{ id: 'usr_forms_b_only', email: 'b-only@forms.test', status: 'active' }, { id: 'usr_forms_invited', email: 'invited@forms.test', status: 'invited' }, { id: 'usr_forms_anon', email: 'anon@forms.test', status: 'active', isAnonymous: true }]);
      try {
        await db.insert(userSites).values([{ siteId: B, userId: 'usr_forms_b_only' }, { siteId: A, userId: 'usr_forms_invited' }, { siteId: A, userId: 'usr_forms_anon' }]);
        for (const email of ['b-only@forms.test', 'invited@forms.test', 'anon@forms.test']) expect((await staff('PATCH', `/${id}`, { settings: { notifyEmails: [email] } })).status, email).toBe(422);
        expect((await staff('PATCH', `/${id}`, { settings: { notifyEmails: [' OPS@example.com'] } })).status).toBe(200);
      } finally {
        await db.delete(users).where(inArray(users.id, ['usr_forms_b_only', 'usr_forms_invited', 'usr_forms_anon']));
      }
    });

    it('🔒 checks the recipients again for every email, and leaves out who is no longer of the site', async () => {
      await make({ settings: { notifyEmails: TEAM } });
      // The editor leaves the site; a recipient written straight into the form never was of it.
      await db.delete(userSites).where(and(eq(userSites.siteId, A), eq(userSites.userId, EDITOR)));
      await db.execute(sql`update lumibase_form_definitions set settings = jsonb_set(settings, '{notifyEmails}', settings->'notifyEmails' || '["victim@elsewhere.example"]'::jsonb) where site_id = ${A}`);
      const ids = await store(1);
      const send = vi.fn(async (_m: { to: readonly string[] }) => ({ ok: true }));
      await sweepFormRouting({ db, emailService: mailer(send as never), cache: new MemoryCacheProvider() });
      expect(send.mock.calls.map((c) => c[0].to)).toEqual([['ops@example.com'], ['admin@forms.test']]);
      const [row] = await db.select().from(formSubmissions).where(eq(formSubmissions.id, ids[0]!));
      expect(row).toMatchObject({ notifyStatus: 'sent', notifyError: expect.stringContaining('2 recipient(s) left out') });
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
      expect(held).toMatchObject({ notifyAttempts: 0, notifyError: expect.stringContaining('daily') });
      expect(held.dispatchedAt).not.toBeNull();
      // It is not sent later either, and another site has its own day.
      await sweepFormRouting({ ...deps, now: () => new Date(Date.now() + 3_600_000) });
      expect(send).toHaveBeenCalledTimes(6);
      expect(await cache.increment(notifyBudgetKey(B, Date.now()), 0)).toBe(0);
      // `0` sends none.
      const [more] = await store(1);
      await sweepFormRouting({ ...deps, cache: new MemoryCacheProvider(), notifyMailsPerDay: 0 });
      expect(send).toHaveBeenCalledTimes(6);
      expect(await statuses([more!])).toEqual(['suppressed']);
    });

    it('🔒 also writes to the flow mail allow-list of the site, by address or by domain, and to nobody else', async () => {
      const staff = staffApp(db, { keys });
      await db.insert(settings).values({ siteId: A, key: 'flowsMail', value: { allowedRecipients: ['desk@partner.example', '@agency.example'] }, scope: 'site' });
      const allowed = ['desk@partner.example', 'Anyone@agency.example', 'ops@example.com'];
      expect((await staff('POST', '/', { ...CONTACT, settings: { notifyEmails: allowed } })).status).toBe(201);
      const id = await formId(A);
      for (const email of ['other@partner.example', 'x@sub.agency.example', 'x@agency.example.evil.test']) {
        expect((await staff('PATCH', `/${id}`, { settings: { notifyEmails: [email] } })).status, email).toBe(422);
      }
      // The list of another site allows nothing here.
      expect((await staffApp(db, { keys, siteId: B })('POST', '/', { ...CONTACT, settings: { notifyEmails: ['desk@partner.example'] } })).status).toBe(422);
      const ids = await store(1);
      const send = vi.fn(async (_m: { to: readonly string[] }) => ({ ok: true }));
      await sweepFormRouting({ db, emailService: mailer(send as never), cache: new MemoryCacheProvider() });
      expect(send.mock.calls.map((c) => c[0].to[0])).toEqual(['desk@partner.example', 'anyone@agency.example', 'ops@example.com']);
      // The admin takes the entries back: the next email leaves them out.
      await db.update(settings).set({ value: { allowedRecipients: [] } }).where(and(eq(settings.siteId, A), eq(settings.key, 'flowsMail')));
      const [next] = await store(1);
      await sweepFormRouting({ db, emailService: mailer(send as never), cache: new MemoryCacheProvider() });
      expect(send.mock.calls.slice(3).map((c) => c[0].to[0])).toEqual(['ops@example.com']);
      expect(await statuses([...ids, next!])).toEqual(['sent', 'sent']);
    });

    it('🔒 lets a site lower its daily number, never raise it', async () => {
      await make({ settings: { notifyEmails: TEAM } });
      const cache = new MemoryCacheProvider();
      const send = vi.fn(async () => ({ ok: true }));
      const deps: RoutingDeps = { db, emailService: mailer(send), cache, notifyMailsPerDay: 7, notifyHourlyLimit: 0 };
      const own = (value: unknown) => db.insert(settings).values({ siteId: A, key: FORMS_MAIL_SETTING_KEY, value, scope: 'site' }).onConflictDoUpdate({ target: [settings.siteId, settings.key], set: { value } });
      await own({ recipientsPerDay: 3 });
      const ids = await store(2);
      await sweepFormRouting(deps);
      expect(send).toHaveBeenCalledTimes(3);
      expect((await statuses(ids)).sort()).toEqual(['sent', 'suppressed']);
      // A number above the platform's, written past the guard, still reads as the platform's.
      await own({ recipientsPerDay: 1_000 });
      const more = await store(2);
      await sweepFormRouting(deps);
      expect(send).toHaveBeenCalledTimes(6);
      expect((await statuses(more)).sort()).toEqual(['sent', 'suppressed']);
      // A value nobody can read sends none.
      await own({ recipientsPerDay: 'many' });
      const [last] = await store(1);
      await sweepFormRouting({ ...deps, cache: new MemoryCacheProvider() });
      expect(send).toHaveBeenCalledTimes(6);
      expect(await statuses([last!])).toEqual(['suppressed']);
      // The settings store refuses both.
      expect(validateFormsMailSetting({ recipientsPerDay: 501 }, undefined)).toContain('may only lower');
      expect(validateFormsMailSetting({ recipientsPerDay: 41 }, { FORMS_NOTIFY_MAILS_PER_DAY: '40' })).toContain('(40)');
      expect(validateFormsMailSetting({ recipientsPerDay: 'many' }, undefined)).toContain('whole number');
      expect(validateFormsMailSetting({ perDay: 1 }, undefined)).toContain('not a known limit');
      expect([validateFormsMailSetting({ recipientsPerDay: 0 }, undefined), validateFormsMailSetting({}, undefined)]).toEqual([null, null]);
      expect(() => assertSettingWritable(FORMS_MAIL_SETTING_KEY, { recipientsPerDay: 501 })).toThrow('may only lower');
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
      expect(await cache.increment(notifyBudgetKey(A, Date.now()), 0) + await cache.increment(notifyBudgetKey(A, clock), 0)).toBeLessThanOrEqual(6);
      expect(await today(cache)).toBeGreaterThanOrEqual(2);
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
      const cache = new MemoryCacheProvider();
      const send = vi.fn(async () => ({ ok: true }));
      let clock = Date.now();
      const deps: RoutingDeps = { db, emailService: mailer(send), queue, cache, now: () => new Date(clock) };
      for (let i = 1; i < DISPATCH_MAX_ATTEMPTS; i += 1, clock += 6 * 60_000) {
        expect(await sweepFormRouting(deps), String(i)).toBe(0);
        const [row] = await db.select().from(formSubmissions).where(eq(formSubmissions.id, id));
        expect(row).toMatchObject({ dispatchedAt: null, flags: [], notifyStatus: 'pending' });
      }
      expect(await sweepFormRouting(deps)).toBe(1);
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
      expect(await sweepFormRouting(deps)).toBe(0);
      expect(await db.select().from(cdcChangeEvents).where(eq(cdcChangeEvents.siteId, A))).toHaveLength(1);
      // Staff see the flag in the inbox.
      const inbox = await staffApp(db, { keys })('GET', `/${await formId(A)}/submissions`);
      expect(inbox.json.data[0].flags).toEqual([DISPATCH_FAILED_FLAG]);
    });

    it('keeps trying, a lease apart, where the tries cannot be counted', async () => {
      await make();
      await flow();
      const id = await hold();
      const queue = { enqueue: async (name: string) => { if (name === 'flow-events') throw new Error('queue down'); }, process: () => undefined } as never;
      let clock = Date.now();
      for (let i = 0; i < DISPATCH_MAX_ATTEMPTS + 2; i += 1, clock += 6 * 60_000) await expect(routeSubmission({ db, emailService: null, queue, now: () => new Date(clock) }, A, id)).rejects.toThrow('queue down');
      const [row] = await db.select().from(formSubmissions).where(eq(formSubmissions.id, id));
      expect(row).toMatchObject({ dispatchedAt: null, flags: [] });
    });

    it('🔒 deals a batch round robin, so the queue of one site does not keep another waiting', async () => {
      await make();
      await make({}, B);
      await setFormsFlag(db, B, true);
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
