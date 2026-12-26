import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { formSubmissions, type Database } from '@lumibase/database';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../../__tests__/helpers/db-harness';
import { verifyChallenge } from '../challenge';
import { openAnswers } from '../crypto';
import { spamFlags } from '../submit';
import { A, B, cleanForms, CONTACT, publicApp, seedForms, staffApp, testKeys } from './forms-harness';

/** Public submissions (#921): checks, limits, spam, consent, encryption at rest. */

describe('bot checks', () => {
  it('flags a filled honeypot and an instant submit, but not a missing timer', () => {
    expect(spamFlags({ website: 'http://x' }, 2)).toEqual(['honeypot']);
    expect(spamFlags({ elapsedMs: 100 }, 2)).toEqual(['too_fast']);
    expect(spamFlags({ elapsedMs: 100 }, 0)).toEqual([]);
    expect(spamFlags({ website: ' ' }, 2)).toEqual([]);
  });

  it('verifies a challenge and fails closed', async () => {
    const cfg = { provider: 'turnstile', siteKey: 's', secret: 'x' } as const;
    const answer = (body: unknown, status = 200) => vi.fn(async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
    await expect(verifyChallenge(cfg, 't', answer({ success: true }))).resolves.toBeUndefined();
    await expect(verifyChallenge(cfg, 't', answer({ success: false }))).rejects.toMatchObject({ code: 'CHALLENGE_FAILED', status: 422 });
    await expect(verifyChallenge(cfg, undefined, answer({ success: true }))).rejects.toMatchObject({ code: 'CHALLENGE_FAILED' });
    await expect(verifyChallenge(cfg, 't', answer({}, 500))).rejects.toMatchObject({ code: 'CHALLENGE_UNAVAILABLE', status: 503 });
    await expect(verifyChallenge(null, 't', answer({ success: true }))).rejects.toMatchObject({ status: 503 });
    const down = vi.fn(async () => { throw new Error('offline'); }) as unknown as typeof fetch;
    await expect(verifyChallenge(cfg, 't', down)).rejects.toMatchObject({ status: 503 });
  });
});

describe.skipIf(!hasDbIntegrationUrl)('form submissions — DB integration', () => {
  let db: Database;
  beforeAll(async () => {
    db = await connectDbIntegration('forms-submit');
  });
  beforeEach(async () => seedForms(db));
  afterEach(() => vi.unstubAllGlobals());
  afterAll(async () => {
    if (db) await cleanForms(db);
  });

  const DATA = { name: 'Ada', email: 'Ada@Example.com', message: 'Hello' };
  const make = async (over: Record<string, unknown> = {}, env?: Record<string, string>) => {
    const res = await staffApp(db, { keys: testKeys(), env })('POST', '/', { ...CONTACT, ...over });
    expect(res.status, res.text).toBe(201);
    return res.json.data as { id: string; key: string };
  };
  const rows = () => db.select().from(formSubmissions).where(eq(formSubmissions.siteId, A));
  const send = publicSend;
  function publicSend(id: string, body: unknown, o: Parameters<typeof publicApp>[1] = {}) {
    return publicApp(db, { keys: testKeys(), ...o })('POST', `/${id}/submissions`, body);
  }

  it('stores a valid submission with personal data encrypted', async () => {
    const form = await make();
    const res = await send('contact', { data: DATA, elapsedMs: 5_000 });
    expect(res.status, res.text).toBe(201);
    const [row] = await rows();
    expect(res.json.data).toEqual({ id: row!.id });
    expect(row).toMatchObject({ formId: form.id, status: 'received', sensitiveFields: ['email'], flags: [], dispatchedAt: null });
    expect(JSON.stringify(row)).not.toMatch(/ada@example/i);
    expect(JSON.stringify(row)).not.toContain('203.0.113.7');
    expect(row!.subjectHashes[0]).toMatch(/^k1:[0-9a-f]{64}$/);
    expect(await openAnswers(testKeys(), row!)).toEqual(DATA);
  });

  it('answers 422 with the path of every bad field and stores nothing', async () => {
    await make();
    const res = await send('contact', { data: { email: 'nope', extra: 1 } });
    expect(res.status).toBe(422);
    expect(res.json.errors?.map((e) => e.field)).toEqual(expect.arrayContaining(['data.name', 'data.email']));
    expect(await rows()).toHaveLength(0);
  });

  it('keeps spam apart, drops it when asked, and answers the same either way', async () => {
    await make();
    await make({ key: 'strict', settings: { spamAction: 'drop' } });
    const good = await send('contact', { data: DATA });
    const bot = await send('contact', { data: DATA, website: 'http://spam' });
    const fast = await send('contact', { data: DATA, elapsedMs: 10 });
    const dropped = await send('strict', { data: DATA, website: 'http://spam' });
    const junk = await send('contact', { data: { nonsense: true }, website: 'http://spam' });
    for (const r of [good, bot, fast, dropped, junk]) {
      expect(r.status).toBe(201);
      expect(Object.keys(r.json.data)).toEqual(['id']);
      expect(r.json.data.id).toHaveLength(good.json.data.id.length);
    }
    expect((await rows()).map((r) => r.status).sort()).toEqual(['received', 'spam', 'spam']);
  });

  it('stores one row for a repeated idempotency key', async () => {
    await make();
    const body = { data: DATA, idempotencyKey: 'retry-0001' };
    const [a, b, c] = await Promise.all([send('contact', body), send('contact', body), send('contact', body)]);
    expect(new Set([a, b, c].map((r) => r.json.data.id)).size).toBe(1);
    expect(await rows()).toHaveLength(1);
  });

  it('hides a draft form, says a closed one is closed, and keeps sites apart', async () => {
    const form = await make();
    const staff = staffApp(db, { keys: testKeys() });
    for (const ref of [form.id, 'contact']) expect((await send(ref, { data: DATA }, { siteId: B })).status).toBe(404);
    await staff('PATCH', `/${form.id}`, { status: 'draft' });
    expect((await send('contact', { data: DATA })).status).toBe(404);
    await staff('PATCH', `/${form.id}`, { status: 'closed' });
    expect((await send('contact', { data: DATA })).json.errors?.[0]?.code).toBe('FORM_CLOSED');
    expect(await rows()).toHaveLength(0);
  });

  it('asks for the current consent text', async () => {
    const form = await make({ consent: { text: 'I agree' } });
    const missing = await send('contact', { data: DATA });
    expect(missing.json.errors?.[0]).toMatchObject({ code: 'CONSENT_REQUIRED', field: 'consent' });
    expect((await send('contact', { data: DATA, consent: { version: 1, accepted: true } })).status).toBe(201);
    await staffApp(db, { keys: testKeys() })('PATCH', `/${form.id}`, { consent: { text: 'New text' } });
    expect((await send('contact', { data: DATA, consent: { version: 1, accepted: true } })).json.errors?.[0]?.code).toBe('CONSENT_OUTDATED');
    const [row] = await rows();
    expect(row).toMatchObject({ consentAccepted: true });
    expect(row!.consentVersionId).toBeTruthy();
  });

  it('refuses simple requests, foreign origins and oversized bodies', async () => {
    await make();
    const raw = publicApp(db, { keys: testKeys() });
    expect((await raw('POST', '/contact/submissions', { data: DATA }, { 'content-type': 'text/plain' })).status).toBe(415);
    const prod = { env: { LUMIBASE_ENV: 'production', CORS_ALLOWED_ORIGINS: 'https://shop.example' } };
    const from = (origin: string) => publicApp(db, { keys: testKeys(), ...prod })('POST', '/contact/submissions', { data: DATA }, { origin });
    expect((await from('https://evil.example')).json.errors?.[0]?.code).toBe('ORIGIN_NOT_ALLOWED');
    expect((await from('https://shop.example')).status).toBe(201);
    expect((await from('http://localhost')).status).toBe(201); // the site's own host
    expect((await raw('POST', '/contact/submissions', { data: { message: 'x'.repeat(300_000) } })).status).toBe(413);
    expect((await raw('POST', '/contact/submissions', { nope: 1 })).status).toBe(400);
  });

  it('honours the origins listed on the form', async () => {
    await make({ settings: { allowedOrigins: ['https://only.example'] } });
    const app = publicApp(db, { keys: testKeys(), env: { CORS_ALLOWED_ORIGINS: 'https://shop.example' } });
    expect((await app('POST', '/contact/submissions', { data: DATA }, { origin: 'https://shop.example' })).status).toBe(403);
    expect((await app('POST', '/contact/submissions', { data: DATA }, { origin: 'https://only.example' })).status).toBe(201);
  });

  it('limits per address, then per form', async () => {
    await make();
    const seen: string[] = [];
    const limiter = (blocked: string) => ({
      consume: async (key: string, max: number) => {
        seen.push(key);
        return { allowed: !key.startsWith(blocked), remaining: max, resetAt: Math.ceil(Date.now() / 1000) + 30 };
      },
    });
    const from = { 'cf-connecting-ip': '198.51.100.7' };
    const post = (o: Parameters<typeof publicApp>[1]) => publicApp(db, { keys: testKeys(), ...o })('POST', '/contact/submissions', { data: DATA }, from);
    const ip = await post({ rateLimiter: limiter('rl:forms:ip:') });
    expect(ip.status).toBe(429);
    expect(Number(ip.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(seen).toHaveLength(1);
    expect((await post({ rateLimiter: limiter('rl:forms:form:') })).status).toBe(429);
    expect(seen.at(-1)).toContain(A);
    // The limits are the control of an anonymous write: without them nothing is stored.
    const broken = { consume: async () => { throw new Error('down'); } };
    // Refused with and without the deployment-wide setting (E07 R5.3).
    expect((await post({ rateLimiter: broken })).status).toBe(503);
    expect((await post({ rateLimiter: broken, env: { LUMIBASE_RATE_LIMIT_FAIL_CLOSED: 'true' } })).status).toBe(503);
  });

  it('accepts nothing when personal data cannot be encrypted', async () => {
    await make();
    const res = await publicApp(db, {})('POST', '/contact/submissions', { data: DATA });
    expect(res.status).toBe(503);
    expect(res.json.errors?.[0]?.code).toBe('ENCRYPTION_UNAVAILABLE');
    expect(await rows()).toHaveLength(0);
  });

  it('requires the challenge where the form asks for it', async () => {
    const env = { LUMIBASE_FORMS_CHALLENGE_PROVIDER: 'hcaptcha', LUMIBASE_FORMS_CHALLENGE_SITE_KEY: 'site', LUMIBASE_FORMS_CHALLENGE_SECRET: 'top-secret' };
    await make({ settings: { requireChallenge: true } }, env);
    const pub = publicApp(db, { keys: testKeys(), env });
    expect((await pub('GET', '/contact/public')).json.data.challenge).toEqual({ provider: 'hcaptcha', siteKey: 'site' });
    expect((await pub('POST', '/contact/submissions', { data: DATA })).json.errors?.[0]?.code).toBe('CHALLENGE_FAILED');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ success: true }))));
    expect((await pub('POST', '/contact/submissions', { data: DATA, challengeToken: 'tok' })).status).toBe(201);
  });

  it('publishes nothing staff-only with the form', async () => {
    await make({ settings: { notifyEmails: ['ops@example.com'], successMessage: 'Thanks', allowedOrigins: [] } });
    const res = await publicApp(db, {})('GET', '/contact/public');
    expect(res.status).toBe(200);
    expect(res.json.data.success).toEqual({ message: 'Thanks', redirectUrl: null });
    for (const secret of ['ops@example.com', 'notifyEmails', 'classification', 'retentionDays', 'spamAction', 'minFillSeconds']) expect(res.text).not.toContain(secret);
  });
});
