import { readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { formSubmissions, type Database } from '@lumibase/database';
import { CacheBackedRateLimiter, MemoryRateLimiter } from '@lumibase/runtime';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../../__tests__/helpers/db-harness';
import type { EmailService } from '../../../services/email/email-service';
import { bodyLimit, notifyHourlyLimit, siteDailyIpLimit, siteDailyLimit } from '../limits';
import { sweepFormRouting, type RoutingDeps } from '../routing';
import { A, B, cleanForms, CONTACT, publicApp, seedForms, staffApp, testKeys } from './forms-harness';

/** Limits of the anonymous write and of what it causes (E07 R5.1–R5.6; SEC-01, 02, 03, 05). */

describe('limit settings', () => {
  it('has safe defaults, reads the environment and ignores nonsense', () => {
    expect([siteDailyLimit(undefined), siteDailyIpLimit(undefined), notifyHourlyLimit({}), bodyLimit({})]).toEqual([5_000, 500, 60, 65_536]);
    expect(siteDailyLimit({ LUMIBASE_FORMS_SITE_DAILY_LIMIT: '-3' })).toBe(5_000);
    expect(siteDailyIpLimit({ LUMIBASE_FORMS_SITE_DAILY_LIMIT: '15' })).toBe(2);
    expect(siteDailyIpLimit({ LUMIBASE_FORMS_SITE_DAILY_LIMIT: '0' })).toBe(0);
    // The body limit has no off switch.
    for (const [set, got] of [['0', 1_024], ['2048', 2_048], ['999999999', 262_144], ['many', 65_536]] as const) expect(bodyLimit({ LUMIBASE_FORMS_MAX_BODY_BYTES: set })).toBe(got);
  });

  it('is wired on both runtimes and in the request', () => {
    const source = (file: string) => readFileSync(new URL(`../../../${file}`, import.meta.url), 'utf8');
    for (const file of ['serve.ts', 'cloudflare-cron-parity.ts']) {
      const call = source(file).split('sweepFormRouting(').at(-1)!.slice(0, 400);
      expect(call, file).toMatch(/rateLimiter: runtime\.rateLimiter, notifyHourlyLimit: /);
    }
    expect(source('modules/forms/routes.ts')).toContain('rateLimiter: runtime?.rateLimiter, notifyHourlyLimit: notifyHourlyLimit(c.env)');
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
    expect([(await read('GET', '/contact/public')).status, (await read('GET', '/contact/public')).status]).toEqual([200, 429]);
    // The same limiter with a counter that answers.
    expect((await publicApp(db, { keys, rateLimiter: lost(() => false) })('POST', '/contact/submissions', { data: DATA })).status).toBe(201);
  });

  it('🔒 fails closed at every limit of the write, not only the first', async () => {
    await make();
    for (const prefix of ['rl:forms:ip:', 'rl:forms:form:', 'rl:forms:site-day-ip:', 'rl:forms:site-day:']) {
      const rateLimiter = { consume: async (key: string, max: number) => { if (key.startsWith(prefix)) throw new Error('down'); return { allowed: true, remaining: max, resetAt: 0 }; } };
      expect((await publicApp(db, { keys, rateLimiter })('POST', '/contact/submissions', { data: DATA })).status, prefix).toBe(503);
    }
    expect(await stored()).toBe(0);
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
    const store = async (n: number) => {
      const ids: string[] = [];
      for (let i = 0; i < n; i += 1) {
        const res = await publicApp(db, { keys, env: OFF })('POST', '/contact/submissions', { data: DATA, website: 'hold' });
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
    const mailer = (send: () => Promise<unknown>) => ({ send }) as unknown as EmailService;

    it('🔒 sends at most the hourly number per form; the rest stays in the inbox without one', async () => {
      await make({ settings: { notifyEmails: ['ops@example.com'] } });
      const ids = await store(3);
      const send = vi.fn(async () => ({ ok: true }));
      const deps: RoutingDeps = { db, emailService: mailer(send), rateLimiter: new MemoryRateLimiter(), notifyHourlyLimit: 2 };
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
      const deps: RoutingDeps = { db, emailService: mailer(async () => ({ ok: ++calls === 5, error: 'busy' })), rateLimiter, notifyHourlyLimit: 1, now: () => new Date(clock) };
      for (let i = 0; i < 5; i += 1, clock += 3 * 3_600_000) await sweepFormRouting(deps);
      expect(calls).toBe(5);
      expect(await statuses(ids)).toEqual(['sent']);
      expect(rateLimiter.keysSeen).toHaveLength(1);
    });

    it('sends when the limiter is down', async () => {
      await make({ settings: { notifyEmails: ['ops@example.com'] } });
      const ids = await store(1);
      await sweepFormRouting({ db, emailService: mailer(async () => ({ ok: true })), rateLimiter: { consume: async () => { throw new Error('down'); } } });
      expect(await statuses(ids)).toEqual(['sent']);
    });
  });
});
