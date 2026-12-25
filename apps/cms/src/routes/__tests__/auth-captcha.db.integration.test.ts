import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { eq, inArray } from 'drizzle-orm';
import { loginAttempts, organizations, settings, sites, userSites, users, type Database } from '@lumibase/database';
import {
  MemoryCacheProvider,
  MemoryRateLimiter,
  type CaptchaVerdict,
  type CaptchaVerifier,
  type CaptchaVerifyInput,
} from '@lumibase/runtime';

import type { AppEnv } from '../../env';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import { withTenant } from '../../middleware/tenant';
import { hashPassword } from '../../services/auth/password';
import { provisionSite, upsertSiteRole } from '../../services/site-provisioning';
import { authRouter } from '../auth';
import { frontendOtpAuthRouter } from '../frontend-otp';

/**
 * Captcha on the end-user auth endpoints (#1261), through the real
 * routers on Postgres. The provider is a stub: `ok:<action>` passes for that
 * action, `down` is an outage, anything else is refused. No Turnstile call.
 * Skips without DATABASE_URL.
 */
const ORG = 'org_auth_captcha';
const SITE = 'site_auth_captcha';
const MEMBER = 'user_captcha_member';
const STAFF = 'user_captcha_staff';
const MEMBER_EMAIL = 'member@captcha.test';
const STAFF_EMAIL = 'staff@captcha.test';
const NEW_EMAIL = 'nobody@captcha.test';
// An account of the same identity pool that is not a member of this site, and a
// suspended member: the staff-realm deferral must not answer them differently
// from a wrong password either.
const OUTSIDER = 'user_captcha_outsider';
const OUTSIDER_EMAIL = 'outsider@captcha.test';
const SUSPENDED = 'user_captcha_suspended';
const SUSPENDED_EMAIL = 'suspended@captcha.test';
const PASSWORD = 'Captcha-Password-1!';
const SECRET = 'auth-captcha-integration-signing-test-only';
const ORIGIN = 'https://shop.captcha.test';

class StubVerifier implements CaptchaVerifier {
  readonly provider = 'stub';
  health: 'up' | 'down' = 'up';
  readonly calls: CaptchaVerifyInput[] = [];

  async verify(input: CaptchaVerifyInput): Promise<CaptchaVerdict> {
    this.calls.push(input);
    if (input.token === 'down') return { outcome: 'unavailable', reason: 'timeout', errorCodes: [] };
    if (input.token === `ok:${input.expectedAction}`) return { outcome: 'pass', action: input.expectedAction, hostname: null };
    if (input.token.startsWith('ok:')) return { outcome: 'fail', reason: 'action_mismatch', errorCodes: [] };
    return { outcome: 'fail', reason: 'invalid', errorCodes: ['invalid-input-response'] };
  }

  async probe(): Promise<'up' | 'down'> {
    return this.health;
  }
}

describe.skipIf(!hasDbIntegrationUrl)('auth captcha (Postgres)', () => {
  let db: Database;
  let app: Hono<AppEnv>;
  let verifier: StubVerifier;
  // Per test: the degraded budget and the remembered provider health live here.
  let runtime: Record<string, unknown>;
  let ipSeq = 0;
  // A fresh IP per request: the per-IP brakes of each endpoint are not under test.
  const nextIp = () => `198.51.100.${(ipSeq++ % 250) + 1}`;

  const clean = async () => {
    await db.delete(loginAttempts).where(inArray(loginAttempts.emailLower, [MEMBER_EMAIL, STAFF_EMAIL, NEW_EMAIL, OUTSIDER_EMAIL, SUSPENDED_EMAIL]));
    await db.delete(sites).where(eq(sites.id, SITE));
    await db.delete(organizations).where(eq(organizations.id, ORG));
    await db.delete(users).where(inArray(users.email, [MEMBER_EMAIL, STAFF_EMAIL, NEW_EMAIL, OUTSIDER_EMAIL, SUSPENDED_EMAIL]));
  };

  const request = (path: string, init: { method?: string; body?: unknown; ip?: string } = {}) =>
    Promise.resolve(
      app.request(
        `/api/v1/auth/${path}`,
        {
          method: init.method ?? 'POST',
          headers: { 'content-type': 'application/json', 'X-Lumi-Site': SITE, 'cf-connecting-ip': init.ip ?? nextIp() },
          ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        },
        { JWT_SECRET: SECRET } as AppEnv['Bindings'],
      ),
    );
  const post = (path: string, body: unknown, ip?: string) => request(path, { body, ip });

  const setCaptcha = async (value: Record<string, unknown> | null) => {
    await db.delete(settings).where(eq(settings.key, 'auth.captcha'));
    if (value) await db.insert(settings).values({ siteId: SITE, key: 'auth.captcha', value });
  };
  const captchaOn = (over: Record<string, unknown> = {}) =>
    setCaptcha({ enabled: true, provider: 'turnstile', siteKey: '0x4AAAAAAA-captcha', ...over });

  const text = async (res: Response) => ({ status: res.status, body: await res.text() });

  beforeAll(async () => {
    db = await connectDbIntegration('auth-captcha');
    verifier = new StubVerifier();
    app = new Hono<AppEnv>();
    app.use('*', async (c, next) => {
      c.set('db', db);
      c.set('runtime', runtime as never);
      await next();
    });
    app.use('*', withTenant());
    // As in `index.ts`: passwordless routes live on the auth router.
    const auth = new Hono<AppEnv>();
    auth.route('/', authRouter);
    auth.route('/', frontendOtpAuthRouter);
    app.route('/api/v1/auth', auth);
  });

  beforeEach(async () => {
    runtime = {
      cache: new MemoryCacheProvider(),
      rateLimiter: new MemoryRateLimiter(),
      captcha: verifier,
      queue: { enqueue: async () => 'job' },
    };
    verifier.health = 'up';
    verifier.calls.length = 0;
    await clean();
    await db.insert(organizations).values({ id: ORG, slug: ORG, name: 'Auth captcha' });
    await provisionSite(db, { id: SITE, name: 'Auth captcha site', organizationId: ORG });
    const hash = await hashPassword(PASSWORD);
    await db.insert(users).values([
      { id: MEMBER, email: MEMBER_EMAIL, passwordHash: hash, status: 'active' },
      { id: STAFF, email: STAFF_EMAIL, passwordHash: hash, status: 'active' },
      { id: OUTSIDER, email: OUTSIDER_EMAIL, passwordHash: hash, status: 'active' },
      { id: SUSPENDED, email: SUSPENDED_EMAIL, passwordHash: hash, status: 'suspended' },
    ]);
    const staffRole = await upsertSiteRole(db, SITE, 'member');
    await db.insert(userSites).values([
      { userId: MEMBER, siteId: SITE },
      { userId: STAFF, siteId: SITE, roleId: staffRole },
      { userId: SUSPENDED, siteId: SITE },
    ]);
    await db.insert(settings).values({
      siteId: SITE,
      key: 'auth.frontendMfa',
      value: { mode: 'optional', emailOtp: true, passwordless: true, origins: [ORIGIN] },
    });
  });
  afterAll(async () => {
    if (db) await clean();
  });

  it('off: every endpoint behaves as before, without a token', async () => {
    await setCaptcha(null);
    expect((await post('register', { email: NEW_EMAIL, password: PASSWORD })).status).toBe(202);
    expect((await post('forgot-password', { email: MEMBER_EMAIL })).status).toBe(202);
    expect((await post('login', { email: MEMBER_EMAIL, password: PASSWORD })).status).toBe(200);
    expect((await post('otp/request', { email: MEMBER_EMAIL })).status).toBe(202);
    expect(verifier.calls).toHaveLength(0);
  });

  describe.each([
    ['register', 'register', (email: string) => ({ email, password: PASSWORD })],
    ['forgot-password', 'forgot_password', (email: string) => ({ email })],
    ['otp/request', 'otp_request', (email: string) => ({ email })],
    ['magic-link/request', 'magic_link', (email: string) => ({ email, redirectUrl: `${ORIGIN}/signin` })],
    ['login', 'login', (email: string) => ({ email, password: 'Wrong-Password-1!' })],
    // Review of #1263 (owner decision): it sends mail, so it is protected too.
    ['resend-verification', 'resend_verification', (email: string) => ({ email })],
  ])('POST /auth/%s', (path, action, body) => {
    it('refuses a missing token with the same answer whether or not the email exists', async () => {
      await captchaOn();
      const known = await text(await post(path, body(MEMBER_EMAIL)));
      const unknown = await text(await post(path, body(NEW_EMAIL)));
      expect(known.status).toBe(403);
      expect(JSON.parse(known.body).errors[0].code).toBe('CAPTCHA_REQUIRED');
      expect(unknown).toEqual(known);
    });

    it('refuses a forged token and a token for another action, the same way for both emails', async () => {
      await captchaOn();
      const forged = await text(await post(path, { ...body(MEMBER_EMAIL), captchaToken: 'forged' }));
      expect(forged.status).toBe(403);
      expect(JSON.parse(forged.body).errors[0]).toMatchObject({ code: 'CAPTCHA_INVALID', reason: 'invalid' });
      expect(await text(await post(path, { ...body(NEW_EMAIL), captchaToken: 'forged' }))).toEqual(forged);
      const other = action === 'register' ? 'ok:login' : 'ok:register';
      const mismatch = await text(await post(path, { ...body(MEMBER_EMAIL), captchaToken: other }));
      expect(JSON.parse(mismatch.body).errors[0]).toMatchObject({ code: 'CAPTCHA_INVALID', reason: 'action_mismatch' });
    });

    it('with a valid token, answers exactly as without captcha (uniform for both emails)', async () => {
      await captchaOn();
      const known = await text(await post(path, { ...body(MEMBER_EMAIL), captchaToken: `ok:${action}` }));
      const unknown = await text(await post(path, { ...body(NEW_EMAIL), captchaToken: `ok:${action}` }));
      expect(known.status).toBe(path === 'login' ? 401 : 202);
      expect(unknown).toEqual(known);
      expect(verifier.calls.at(-1)).toMatchObject({ expectedAction: action, secretRef: 'LUMIBASE_CAPTCHA_SECRET' });
      expect(verifier.calls.at(-1)?.remoteIp).toMatch(/^198\.51\.100\./);
    });

    it('is not required when the site leaves this endpoint out', async () => {
      await captchaOn({
        endpoints: ['register', 'login', 'forgot_password', 'otp_request', 'magic_link', 'resend_verification'].filter((a) => a !== action),
      });
      expect((await post(path, body(NEW_EMAIL))).status).not.toBe(403);
    });
  });

  it('login with a valid token signs the end user in', async () => {
    await captchaOn();
    const res = await post('login', { email: MEMBER_EMAIL, password: PASSWORD, captchaToken: 'ok:login' });
    expect(res.status).toBe(200);
  });

  describe('staff realm (out of scope, unchanged for Studio and the native shell)', () => {
    it('a Studio sign-in (realm studio, no token) of a staff account works with captcha on', async () => {
      await captchaOn({ failurePolicy: 'fail_closed' });
      verifier.health = 'down';
      const res = await post('login', { email: STAFF_EMAIL, password: PASSWORD, realm: 'studio' });
      expect(res.status).toBe(200);
      expect(verifier.calls).toHaveLength(0);
    });

    it('naming the staff realm is no bypass for an end user: answered like a wrong password', async () => {
      await captchaOn();
      const bypass = await text(await post('login', { email: MEMBER_EMAIL, password: PASSWORD, realm: 'studio' }));
      const wrong = await text(await post('login', { email: MEMBER_EMAIL, password: 'Wrong-Password-1!', realm: 'studio' }));
      expect(bypass.status).toBe(401);
      expect(bypass).toEqual(wrong);
      // With a token the end user signs in as before.
      expect((await post('login', { email: MEMBER_EMAIL, password: PASSWORD, realm: 'studio', captchaToken: 'ok:login' })).status).toBe(200);
    });

    // Review of #1263: the deferral was decided only once the audience was
    // known, after the status and membership checks. A correct password for an
    // account outside this site (403 TENANT_ACCESS_DENIED) or a suspended one
    // (403 ACCOUNT_DISABLED) was therefore confirmed without any captcha: a
    // free credential-stuffing oracle for the whole identity pool.
    it.each([
      ['not a member of this site', OUTSIDER_EMAIL],
      ['suspended', SUSPENDED_EMAIL],
    ])('no password oracle through the staff realm for an account that is %s', async (_label, email) => {
      await captchaOn();
      const right = await text(await post('login', { email, password: PASSWORD, realm: 'studio' }));
      const wrong = await text(await post('login', { email, password: 'Wrong-Password-1!', realm: 'studio' }));
      const unknown = await text(await post('login', { email: NEW_EMAIL, password: PASSWORD, realm: 'studio' }));
      expect(right.status).toBe(401);
      expect(right).toEqual(wrong);
      expect(right).toEqual(unknown);
    });

    it('without captcha, a suspended account still reads 403 ACCOUNT_DISABLED (unchanged)', async () => {
      // Without the captcha deferral (setting off) the same account reads 403:
      // the disguise only applies while the deferral is in effect.
      await setCaptcha(null);
      expect((await post('login', { email: SUSPENDED_EMAIL, password: PASSWORD, realm: 'studio' })).status).toBe(403);
    });
  });

  describe('provider outage', () => {
    it('fail_closed: 503 CAPTCHA_UNAVAILABLE on every protected endpoint', async () => {
      await captchaOn({ failurePolicy: 'fail_closed' });
      const login = await post('login', { email: MEMBER_EMAIL, password: PASSWORD, captchaToken: 'down' });
      expect(login.status).toBe(503);
      expect(login.headers.get('retry-after')).toBeTruthy();
      expect(((await login.json()) as { errors: Array<{ code: string }> }).errors[0]?.code).toBe('CAPTCHA_UNAVAILABLE');
      expect((await post('register', { email: NEW_EMAIL, password: PASSWORD, captchaToken: 'down' })).status).toBe(503);
      verifier.health = 'down';
      // Without a token too: the widget cannot load during the outage.
      expect((await post('forgot-password', { email: MEMBER_EMAIL })).status).toBe(503);
      expect((await post('resend-verification', { email: MEMBER_EMAIL })).status).toBe(503);
    });

    it('resend-verification under fail_open: the stricter per-IP budget, then 429, the same for both emails', async () => {
      await captchaOn({ degradedLimit: { maxPerWindow: 2, windowSeconds: 600 } });
      verifier.health = 'down';
      const ip = '203.0.113.210';
      expect((await post('resend-verification', { email: MEMBER_EMAIL }, ip)).status).toBe(202);
      expect((await post('resend-verification', { email: NEW_EMAIL }, ip)).status).toBe(202);
      const known = await post('resend-verification', { email: MEMBER_EMAIL }, ip);
      const third = { status: known.status, body: await known.text(), retryAfter: known.headers.get('retry-after') };
      expect(third.status).toBe(429);
      expect(JSON.parse(third.body).errors[0].code).toBe('RATE_LIMITED');
    });

    it('fail_open_with_stricter_limits (default): sign-ins keep working, within the stricter per-IP limit', async () => {
      await captchaOn({ degradedLimit: { maxPerWindow: 2, windowSeconds: 600 } });
      const ip = '203.0.113.200';
      const first = await post('login', { email: MEMBER_EMAIL, password: PASSWORD, captchaToken: 'down' }, ip);
      expect(first.status).toBe(200);
      verifier.health = 'down';
      // Token-less (the widget could not load): admitted, uniform.
      expect((await post('login', { email: MEMBER_EMAIL, password: 'Wrong-Password-1!' }, ip)).status).toBe(401);
      const third = await post('login', { email: MEMBER_EMAIL, password: PASSWORD }, ip);
      expect(third.status).toBe(429);
      expect(((await third.json()) as { errors: Array<{ code: string }> }).errors[0]?.code).toBe('RATE_LIMITED');
      // Another IP is not locked out.
      expect((await post('login', { email: MEMBER_EMAIL, password: PASSWORD }, '203.0.113.201')).status).toBe(200);
    });
  });

  describe('public config (GET /auth/password-policy)', () => {
    it('publishes the site key and the action per protected endpoint, never the secret', async () => {
      await captchaOn({ endpoints: ['register', 'login'], secretRef: 'LUMIBASE_CAPTCHA_SECRET_SHOP' });
      const res = await request('password-policy', { method: 'GET' });
      expect(res.status).toBe(200);
      const raw = await res.text();
      expect(raw).not.toContain('LUMIBASE_CAPTCHA_SECRET');
      expect(JSON.parse(raw).data.captcha).toEqual({
        provider: 'turnstile',
        siteKey: '0x4AAAAAAA-captcha',
        actions: { register: 'register', login: 'login' },
      });
    });

    it('is null when off, and for the staff realm', async () => {
      await setCaptcha({ enabled: false });
      expect(((await (await request('password-policy', { method: 'GET' })).json()) as { data: { captcha: unknown } }).data.captcha).toBeNull();
      await captchaOn();
      expect(((await (await request('password-policy?realm=studio', { method: 'GET' })).json()) as { data: { captcha: unknown } }).data.captcha).toBeNull();
    });
  });
});
