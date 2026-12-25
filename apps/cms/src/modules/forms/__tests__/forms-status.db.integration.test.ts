import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { count, eq, sql } from 'drizzle-orm';
import { auditLog, formDefinitions, formSubmissions, settings, type Database } from '@lumibase/database';
import { CacheBackedRateLimiter, MemoryRateLimiter } from '@lumibase/runtime';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../../__tests__/helpers/db-harness';
import type { FormsStatus } from '../status';
import { A, B, cleanForms, CONTACT, EDITOR, publicApp, seedForms, setFormsFlag, staffApp, testKeys, type AppOptions } from './forms-harness';

/** `GET /api/v1/forms/status` (E07 R6). */

describe.skipIf(!hasDbIntegrationUrl)('forms status — DB integration', () => {
  let db: Database;
  beforeAll(async () => {
    db = await connectDbIntegration('forms-status');
  });
  beforeEach(async () => seedForms(db));
  afterAll(async () => {
    if (db) await cleanForms(db);
  });

  const keys = testKeys();
  const IP = { 'cf-connecting-ip': '198.51.100.1' };
  const get = async (o: AppOptions = {}, over: Database = db, headers: Record<string, string> = IP) => {
    const res = await staffApp(over, { keys, ...o })('GET', '/status', undefined, headers);
    const data = res.json.data as FormsStatus | undefined;
    const check = (id: string) => data!.checks.find((c) => c.id === id);
    return { ...res, data: data!, check };
  };
  const make = async (over: Record<string, unknown> = {}, siteId = A, env?: Record<string, string>) => {
    const res = await staffApp(db, { siteId, keys, env })('POST', '/', { ...CONTACT, ...over });
    expect(res.status, res.text).toBe(201);
    return res.json.data.id as string;
  };
  const submission = (siteId: string, formId: string, over: Partial<typeof formSubmissions.$inferInsert> = {}) =>
    db.insert(formSubmissions).values({ siteId, formId, data: {}, dispatchedAt: new Date(), ...over } as typeof formSubmissions.$inferInsert);

  it('says everything is fine when it is', async () => {
    await make();
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.data).toMatchObject({ released: true, enabled: true, status: 'ok' });
    expect(res.data.checks.map((c) => c.id)).toEqual(['release', 'site', 'migration', 'rate_limiter', 'encryption', 'client_ip', 'challenge', 'email', 'routing']);
    expect(res.data.checks.every((c) => c.status === 'ok' && c.code === null)).toBe(true);
  });

  it('does not exist until the deployment has forms, and answers a site that has them off', async () => {
    const dark = await get({ env: { LUMIBASE_RELEASE_FLAGS: '' }, storedFlag: true });
    expect([dark.status, dark.text]).toEqual([404, '{"errors":[{"code":"NOT_FOUND","message":"Route not found."}]}']);
    const id = await make({ settings: { notifyEmails: [] } });
    await submission(A, id, { dispatchedAt: null, routeAfter: new Date(Date.now() - 3 * 3_600_000) });
    await setFormsFlag(db, A, false);
    const off = await get({ storedFlag: true });
    expect(off.data).toMatchObject({ released: true, enabled: false, status: 'warn' });
    expect(off.check('site')).toMatchObject({ status: 'warn', code: 'FORMS_DISABLED' });
    // What waits while the site is off waits on purpose.
    expect(off.check('routing')).toMatchObject({ status: 'ok' });
    expect(off.data.counts?.routingDue).toBe(1);
  });

  it('is for site admins only', async () => {
    expect((await get({ userId: EDITOR })).status).toBe(403);
    expect((await get({ userId: null })).status).toBe(403);
    // While dark, a person without rights cannot tell the route exists either.
    expect((await get({ userId: EDITOR, env: { LUMIBASE_RELEASE_FLAGS: '' } })).status).toBe(404);
  });

  it('🔒 fails without a rate limiter that answers', async () => {
    const down = { consume: async () => { throw new Error('down'); } };
    for (const rateLimiter of [null, down]) {
      const res = await get({ rateLimiter });
      expect(res.check('rate_limiter')).toMatchObject({ status: 'fail', code: 'RATE_LIMIT_UNAVAILABLE' });
      expect(res.data.status).toBe('fail');
    }
  });

  it('🔒 fails when the limiter only counts in memory', async () => {
    const noCounter = { increment: async () => { throw new Error('no counter binding'); } };
    const res = await get({ rateLimiter: new CacheBackedRateLimiter(noCounter as never, new MemoryRateLimiter()) });
    expect(res.check('rate_limiter')).toMatchObject({ status: 'fail', code: 'RATE_LIMIT_NOT_SHARED' });
    expect(res.data.status).toBe('fail');
    const shared = { increment: async () => 1 };
    expect((await get({ rateLimiter: new CacheBackedRateLimiter(shared as never) })).check('rate_limiter')).toMatchObject({ status: 'ok' });
  });

  it('answers while the tables are missing', async () => {
    const undo = new Error('undo');
    let seen: Awaited<ReturnType<typeof get>> | undefined;
    await db
      .transaction(async (tx) => {
        await tx.execute(sql`drop table lumibase_form_submissions, lumibase_form_consent_versions, lumibase_form_definitions cascade`);
        seen = await get({}, tx as unknown as Database);
        throw undo;
      })
      .catch((err: unknown) => {
        if (err !== undo) throw err;
      });
    expect(seen!.status).toBe(200);
    expect(seen!.check('migration')).toMatchObject({ status: 'fail', code: 'FORMS_MIGRATION_MISSING' });
    expect(seen!.data).toMatchObject({ status: 'fail', counts: null });
    for (const id of ['challenge', 'email', 'routing']) expect(seen!.check(id), id).toBeUndefined();
  });

  it('warns about what the deployment lacks, and only when a form needs it', async () => {
    const challenge = { LUMIBASE_FORMS_CHALLENGE_PROVIDER: 'hcaptcha', LUMIBASE_FORMS_CHALLENGE_SITE_KEY: 'site', LUMIBASE_FORMS_CHALLENGE_SECRET: 'top-secret' };
    expect((await get({ keys: undefined })).check('encryption')).toMatchObject({ status: 'warn', code: 'ENCRYPTION_UNAVAILABLE' });
    expect((await get({}, db, {})).check('client_ip')).toMatchObject({ status: 'warn', code: 'CLIENT_IP_UNKNOWN' });
    await make({ settings: { requireChallenge: true, notifyEmails: ['ops@example.com'] } }, A, challenge);
    const bare = await get();
    expect(bare.check('challenge')).toMatchObject({ status: 'warn', code: 'CHALLENGE_NOT_CONFIGURED' });
    expect(bare.check('email')).toMatchObject({ status: 'warn', code: 'EMAIL_NOT_CONFIGURED' });
    const full = await get({ env: { ...challenge, LUMIBASE_SMTP_URL: 'smtp://user:hunter2@mail.internal' } });
    expect(full.data.status).toBe('ok');
    for (const secret of ['top-secret', 'hunter2', 'mail.internal', 'ops@example.com']) expect(full.text + bare.text).not.toContain(secret);
    // The neighbour asks for neither.
    expect((await get({ siteId: B })).data.checks.filter((c) => c.status !== 'ok')).toEqual([]);
  });

  it('warns when submissions wait, and counts this site only', async () => {
    const id = await make({ status: 'draft' });
    await make({ key: 'open' });
    const other = await make({}, B);
    const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000);
    await submission(A, id, { dispatchedAt: null, routeAfter: minutesAgo(9) });
    await submission(A, id, { status: 'spam', dispatchedAt: null, routeAfter: minutesAgo(60) });
    await submission(A, id, { status: 'processed', notifyStatus: 'failed', routeAfter: minutesAgo(60) });
    for (let i = 0; i < 3; i += 1) await submission(B, other, { dispatchedAt: null, routeAfter: minutesAgo(60) });
    const soon = await get();
    expect(soon.check('routing')).toMatchObject({ status: 'ok' });
    expect(soon.data.counts).toEqual({ forms: { draft: 1, active: 1, closed: 0 }, submissions: { received: 1, processed: 1, spam: 1 }, routingDue: 1, notifyFailed: 1 });
    await db.update(formSubmissions).set({ routeAfter: minutesAgo(11) }).where(eq(formSubmissions.status, 'received'));
    expect((await get()).check('routing')).toMatchObject({ status: 'warn', code: 'FORMS_ROUTING_BACKLOG' });
  });

  it('writes nothing', async () => {
    await make();
    await publicApp(db, { keys })('POST', '/contact/submissions', { data: { name: 'Ada', email: 'ada@example.com' } });
    const totals = () => Promise.all([formDefinitions, formSubmissions, settings, auditLog].map(async (t) => (await db.select({ n: count() }).from(t))[0]!.n));
    await new Promise((r) => setTimeout(r, 200)); // The detached routing of the request above.
    const before = await totals();
    await get();
    await get({ rateLimiter: null });
    expect(await totals()).toEqual(before);
  });
});
