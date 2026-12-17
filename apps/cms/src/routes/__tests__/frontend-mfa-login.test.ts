import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { decodeJwt } from 'jose';
import { MemoryCacheProvider, MemoryRateLimiter, type CacheProvider } from '@lumibase/runtime';
import {
  organizationMembers,
  roles,
  settings,
  userSites,
  userTotpCredentials,
  users,
  type Database,
} from '@lumibase/database';
import type { AppEnv } from '../../env';
import { createMiniDb, type MiniDb } from '../../test-utils/mini-drizzle-db';
import { hashPassword } from '../../services/auth/password';
import { TOKEN_AUDIENCE } from '../../services/auth/token-audience';

/**
 * #145 — `/auth/login` for the frontend realm under each `auth.frontendMfa`
 * mode, and the email second factor (`/auth/email-otp/send` +
 * `/auth/verify-email-otp`) and TOTP for a frontend challenge, over an
 * in-memory DB. Real password hashing, real challenge and session JWTs, real
 * email-OTP store; the login guard, anomaly detectors, refresh-token insert,
 * audit sink, auth events and mail are stubbed.
 */

const stub = vi.hoisted(() => ({
  anomaly: { score: 0, baselineWarmup: false },
  recordLoginSuccess: vi.fn(),
  recordAnomalyBlock: vi.fn(),
  issueRefreshToken: vi.fn(),
  sendLoginCodeEmail: vi.fn(),
  sendLoginLinkEmail: vi.fn(),
  events: [] as unknown[],
  verifyUserTotpCode: vi.fn(),
}));

vi.mock('../../modules/login-guard/middleware', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../modules/login-guard/middleware')>();
  const { STANDARD_LOCKOUT_POLICY: standard } = await import('../../modules/setup/policy-codec');
  return {
    ...actual,
    loginGuardMiddleware: () => async (_c: unknown, next: () => Promise<void>) => next(),
    loadLockoutPolicyFromSettings: async () => ({ ...standard, loginStallMs: 0, anomalyAction: 'notify_only' }),
  };
});
vi.mock('../../modules/login-guard/counter', () => ({ createCounterStore: () => ({}) }));
vi.mock('../../modules/login-guard/hooks', () => ({
  recordLoginFailure: vi.fn(),
  recordLoginSuccess: stub.recordLoginSuccess,
  recordAnomalyBlock: stub.recordAnomalyBlock,
}));
vi.mock('../../modules/anomaly/detector', () => ({ runDetectors: async () => stub.anomaly }));
vi.mock('../../modules/anomaly/geo', () => ({ createGeoSubscore: () => async () => ({}) }));
vi.mock('../../modules/anomaly/time', () => ({ createTimeSubscore: () => async () => ({}) }));
vi.mock('../../modules/anomaly/device', () => ({ createDeviceSubscore: () => async () => ({}) }));
vi.mock('../../modules/notifications/security-dispatcher', () => ({
  getSecurityNotificationDispatcher: () => ({}),
  scheduleWorkersDrain: () => {},
}));
vi.mock('../../modules/security-history/new-device', () => ({
  detectNewDevice: async () => ({ isNew: false }),
  scheduleNewDeviceNotice: () => {},
}));
vi.mock('../../modules/email-identity/service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../modules/email-identity/service')>();
  const { users: u } = await import('@lumibase/database');
  const { eq: eqOp } = await import('drizzle-orm');
  return { ...actual, emailLookup: async (_db: unknown, email: string) => ({ mode: 'exact', where: eqOp(u.email, email) }) };
});
vi.mock('../../services/auth/refresh-token', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/auth/refresh-token')>();
  return {
    ...actual,
    issueRefreshToken: async (...args: unknown[]) => {
      stub.issueRefreshToken(...args);
      return { token: 'refresh-token', expiresAt: new Date(Date.now() + 60_000) };
    },
  };
});
vi.mock('../../services/auth/auth-events', () => ({
  emitAuthEvent: (_c: unknown, event: unknown) => stub.events.push(event),
}));
vi.mock('../../modules/audit/logger', () => ({
  AuditLogger: class {
    write() {
      return Promise.resolve();
    }
  },
}));
vi.mock('../../modules/email/login-code', () => ({
  sendLoginCodeEmail: async (opts: unknown) => {
    stub.sendLoginCodeEmail(opts);
    return { attempted: true, ok: true };
  },
  sendLoginLinkEmail: async (opts: unknown) => {
    stub.sendLoginLinkEmail(opts);
    return { attempted: true, ok: true };
  },
}));
vi.mock('../../modules/mfa/totp-service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../modules/mfa/totp-service')>();
  return { ...actual, verifyUserTotpCode: stub.verifyUserTotpCode };
});

const { authRouter } = await import('../auth');
const { tfaAuthRouter } = await import('../tfa');
const { frontendOtpAuthRouter } = await import('../frontend-otp');

const JWT_SECRET = 'test-secret-for-frontend-mfa-0123456789';
const ENV = { JWT_SECRET };
const PASSWORD = 'Correct-Horse-9';

let mini: MiniDb;
let cache: CacheProvider;
let failSettingsRead = false;

function dbFor(): Database {
  const db = mini.db as Database;
  // A settings read that throws, to prove the frontend path fails closed.
  return new Proxy(db, {
    get(target, prop, receiver) {
      if (prop !== 'select') return Reflect.get(target, prop, receiver);
      return (fields?: Record<string, unknown>) => {
        const sel = target.select(fields as never);
        return {
          from(table: unknown) {
            if (table === settings && failSettingsRead) throw new Error('settings unavailable');
            return (sel as unknown as { from(t: unknown): unknown }).from(table);
          },
        };
      };
    },
  });
}

function buildApp(): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    const db = dbFor();
    c.set('db', db);
    c.set('systemDb', db);
    c.set('siteId', 'site-a');
    c.set('requestId', 'req-1');
    c.set('runtime', { cache, rateLimiter: new MemoryRateLimiter() } as never);
    await next();
  });
  app.route('/api/v1/auth', tfaAuthRouter);
  app.route('/api/v1/auth', frontendOtpAuthRouter);
  app.route('/api/v1/auth', authRouter);
  return app;
}

const post = (app: Hono<AppEnv>, path: string, body: unknown) =>
  app.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, ENV);

type LoginBody = {
  data?: { token?: string; status?: string; challengeToken?: string; methods?: string[] };
  errors?: { code: string }[];
};

async function login(app: Hono<AppEnv>, email: string): Promise<{ status: number; body: LoginBody }> {
  const res = await post(app, '/api/v1/auth/login', { email, password: PASSWORD });
  return { status: res.status, body: await res.json() as LoginBody };
}

function setMode(value: unknown) {
  const rows = mini.rows(settings);
  rows.splice(0, rows.length);
  if (value !== undefined) mini.seed(settings, [{ siteId: 'site-a', key: 'auth.frontendMfa', value }]);
}

beforeEach(async () => {
  for (const fn of [stub.recordLoginSuccess, stub.recordAnomalyBlock, stub.issueRefreshToken, stub.sendLoginCodeEmail, stub.sendLoginLinkEmail, stub.verifyUserTotpCode]) {
    fn.mockReset();
  }
  stub.events.length = 0;
  stub.anomaly = { score: 0, baselineWarmup: false };
  failSettingsRead = false;
  mini = createMiniDb();
  cache = new MemoryCacheProvider();
  const passwordHash = await hashPassword(PASSWORD);
  mini.seed(users, [
    { id: 'usr_sub', email: 'sub@example.test', status: 'active', tfa: {}, tokenVersion: 0, isBootstrap: false, passwordHash },
    { id: 'usr_staff', email: 'staff@example.test', status: 'active', tfa: {}, tokenVersion: 0, isBootstrap: false, passwordHash },
  ]);
  mini.seed(roles, [
    { id: 'role_subscriber', siteId: 'site-a', appAccess: false },
    { id: 'role_editor', siteId: 'site-a', appAccess: true },
  ]);
  mini.seed(userSites, [
    { userId: 'usr_sub', siteId: 'site-a', roleId: 'role_subscriber' },
    { userId: 'usr_staff', siteId: 'site-a', roleId: 'role_editor' },
  ]);
});

describe('mode off (absent or malformed setting): today’s behaviour', () => {
  it.each([undefined, { mode: 'off' }, { mode: 'nonsense' }, 'required'])('issues a frontend token from the password (%j)', async (value) => {
    setMode(value);
    const { status, body } = await login(buildApp(), 'sub@example.test');
    expect(status).toBe(200);
    expect(decodeJwt(body.data!.token!)).toMatchObject({ aud: TOKEN_AUDIENCE.frontend, userId: 'usr_sub', roles: ['role_subscriber'] });
    expect(Object.keys(body.data!).sort()).toEqual(['refreshToken', 'refreshTokenExpiresAt', 'token', 'user']);
  });

  it('a frontend user with a TOTP is still not challenged', async () => {
    mini.seed(userTotpCredentials, [{ userId: 'usr_sub', secretCiphertext: 'x', secretKeyId: 'k', verifiedAt: new Date() }]);
    const { status, body } = await login(buildApp(), 'sub@example.test');
    expect(status).toBe(200);
    expect(body.data!.token).toBeTruthy();
  });

  it('a frontend TOTP challenge is refused at verify-totp, as before', async () => {
    const { signMfaChallengeToken } = await import('../../services/auth/mfa-challenge');
    const { token } = await signMfaChallengeToken({ userId: 'usr_sub', siteId: 'site-a', loginAudience: 'frontend' }, JWT_SECRET);
    stub.verifyUserTotpCode.mockResolvedValue(true);
    const res = await post(buildApp(), '/api/v1/auth/verify-totp', { challengeToken: token, code: '123456' });
    expect(res.status).toBe(403);
    expect((await res.json() as LoginBody).errors![0]!.code).toBe('MFA_NOT_SUPPORTED');
  });

  it('the email second factor is refused', async () => {
    const { signMfaChallengeToken } = await import('../../services/auth/mfa-challenge');
    const { token } = await signMfaChallengeToken({ userId: 'usr_sub', siteId: 'site-a', loginAudience: 'frontend' }, JWT_SECRET);
    const res = await post(buildApp(), '/api/v1/auth/email-otp/send', { challengeToken: token });
    expect(res.status).toBe(403);
    expect(stub.sendLoginCodeEmail).not.toHaveBeenCalled();
  });
});

describe('mode required', () => {
  beforeEach(() => setMode({ mode: 'required' }));

  it('issues no frontend token without step two, then signs in with the emailed code', async () => {
    const app = buildApp();
    const { status, body } = await login(app, 'sub@example.test');
    expect(status).toBe(200);
    expect(body.data).toMatchObject({ status: 'mfa_required', methods: ['email_otp'] });
    expect(body.data!.token).toBeUndefined();
    expect(stub.issueRefreshToken).not.toHaveBeenCalled();
    expect(stub.recordLoginSuccess).not.toHaveBeenCalled();

    const challengeToken = body.data!.challengeToken!;
    const sent = await post(app, '/api/v1/auth/email-otp/send', { challengeToken });
    expect(sent.status).toBe(202);
    const { code, email } = stub.sendLoginCodeEmail.mock.calls[0]![0] as { code: string; email: string };
    expect(email).toBe('sub@example.test');
    expect(code).toMatch(/^\d{6}$/);

    const res = await post(app, '/api/v1/auth/verify-email-otp', { challengeToken, code });
    expect(res.status).toBe(200);
    const claims = decodeJwt((await res.json() as LoginBody).data!.token!);
    expect(claims).toMatchObject({ aud: TOKEN_AUDIENCE.frontend, userId: 'usr_sub', tfaVerified: true, amr: ['pwd', 'otp'] });
    expect(stub.recordLoginSuccess).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ method: 'email_otp' }), expect.anything());
  });

  it('a wrong code does not spend the challenge; the right one does (#1250, item 10)', async () => {
    const app = buildApp();
    const challengeToken = (await login(app, 'sub@example.test')).body.data!.challengeToken!;
    await post(app, '/api/v1/auth/email-otp/send', { challengeToken });
    const { code } = stub.sendLoginCodeEmail.mock.calls[0]![0] as { code: string };
    const wrong = code === '000000' ? '111111' : '000000';
    const bad = await post(app, '/api/v1/auth/verify-email-otp', { challengeToken, code: wrong });
    expect(bad.status).toBe(401);
    expect((await bad.json() as LoginBody).errors![0]!.code).toBe('INVALID_CODE');
    expect(stub.events).toContainEqual({ type: 'user.login_failed', userId: 'usr_sub', reason: 'invalid_credentials' });
    const retry = await post(app, '/api/v1/auth/verify-email-otp', { challengeToken, code });
    expect(retry.status).toBe(200);
    // Spent by the success: the same challenge opens no second session.
    await post(app, '/api/v1/auth/email-otp/send', { challengeToken });
    const { code: again } = stub.sendLoginCodeEmail.mock.calls.at(-1)![0] as { code: string };
    const replay = await post(app, '/api/v1/auth/verify-email-otp', { challengeToken, code: again });
    expect(replay.status).toBe(401);
    expect((await replay.json() as LoginBody).errors![0]!.code).toBe('INVALID_TOKEN');
  });

  it('the fifth wrong second factor spends the challenge (#1250, item 10)', async () => {
    mini.seed(userTotpCredentials, [{ userId: 'usr_sub', secretCiphertext: 'x', secretKeyId: 'k', verifiedAt: new Date() }]);
    const app = buildApp();
    const challengeToken = (await login(app, 'sub@example.test')).body.data!.challengeToken!;
    stub.verifyUserTotpCode.mockResolvedValue(false);
    for (let i = 0; i < 5; i++) {
      const wrong = await post(app, '/api/v1/auth/verify-totp', { challengeToken, code: '000000' });
      expect((await wrong.json() as LoginBody).errors![0]!.code).toBe('INVALID_CODE');
    }
    stub.verifyUserTotpCode.mockResolvedValue(true);
    const late = await post(app, '/api/v1/auth/verify-totp', { challengeToken, code: '123456' });
    expect(late.status).toBe(401);
    expect((await late.json() as LoginBody).errors![0]!.code).toBe('INVALID_TOKEN');
  });

  it('offers the user’s TOTP too, and verify-totp accepts the frontend challenge', async () => {
    mini.seed(userTotpCredentials, [{ userId: 'usr_sub', secretCiphertext: 'x', secretKeyId: 'k', verifiedAt: new Date() }]);
    const app = buildApp();
    const { body } = await login(app, 'sub@example.test');
    // The emailed code never stands in for an enrolled factor.
    expect(body.data!.methods).toEqual(['totp']);
    stub.verifyUserTotpCode.mockResolvedValue(true);
    const res = await post(app, '/api/v1/auth/verify-totp', { challengeToken: body.data!.challengeToken, code: '123456' });
    expect(res.status).toBe(200);
    expect(decodeJwt((await res.json() as LoginBody).data!.token!)).toMatchObject({ aud: TOKEN_AUDIENCE.frontend, amr: ['pwd', 'totp'] });
  });

  it('Studio sign-in is unchanged', async () => {
    const { status, body } = await login(buildApp(), 'staff@example.test');
    expect(status).toBe(200);
    expect(decodeJwt(body.data!.token!).aud).toBe(TOKEN_AUDIENCE.studio);
  });

  it('a studio challenge cannot use the email factor', async () => {
    const { signMfaChallengeToken } = await import('../../services/auth/mfa-challenge');
    const { token } = await signMfaChallengeToken({ userId: 'usr_staff', siteId: 'site-a', loginAudience: 'studio' }, JWT_SECRET);
    const res = await post(buildApp(), '/api/v1/auth/email-otp/send', { challengeToken: token });
    expect(res.status).toBe(403);
  });
});

describe('modes optional and risk', () => {
  it('optional: no factor → token; TOTP → challenge', async () => {
    setMode({ mode: 'optional', emailOtp: true });
    expect((await login(buildApp(), 'sub@example.test')).body.data!.token).toBeTruthy();
    mini.seed(userTotpCredentials, [{ userId: 'usr_sub', secretCiphertext: 'x', secretKeyId: 'k', verifiedAt: new Date() }]);
    const { body } = await login(buildApp(), 'sub@example.test');
    expect(body.data).toMatchObject({ status: 'mfa_required', methods: ['totp'] });
  });

  it('risk: challenges only when the anomaly detector triggers', async () => {
    setMode({ mode: 'risk', emailOtp: true });
    expect((await login(buildApp(), 'sub@example.test')).body.data!.token).toBeTruthy();
    stub.anomaly = { score: 1, baselineWarmup: false };
    const { body } = await login(buildApp(), 'sub@example.test');
    expect(body.data).toMatchObject({ status: 'mfa_required', methods: ['email_otp'] });
  });

  it('risk without any factor to offer: 401 MFA_REQUIRED, no token', async () => {
    setMode({ mode: 'risk' });
    stub.anomaly = { score: 1, baselineWarmup: false };
    const { status, body } = await login(buildApp(), 'sub@example.test');
    expect(status).toBe(401);
    expect(body.errors![0]!.code).toBe('MFA_REQUIRED');
  });
});

describe('policy read failure', () => {
  it('fails closed on the frontend path (503) and leaves Studio alone', async () => {
    failSettingsRead = true;
    const front = await login(buildApp(), 'sub@example.test');
    expect(front.status).toBe(503);
    expect(front.body.errors![0]!.code).toBe('AUTH_POLICY_UNAVAILABLE');
    const studio = await login(buildApp(), 'staff@example.test');
    expect(studio.status).toBe(200);
  });
});

describe('passwordless email code and sign-in link', () => {
  const ORIGIN = 'https://shop.example.com';

  it('is off unless passwordless is on', async () => {
    setMode({ mode: 'required' });
    const res = await post(buildApp(), '/api/v1/auth/otp/request', { email: 'sub@example.test' });
    expect(res.status).toBe(404);
  });

  it('answers 202 for anyone, mails only an eligible member, and signs in with frontend audience', async () => {
    setMode({ mode: 'optional', passwordless: true, origins: [ORIGIN] });
    const app = buildApp();
    for (const email of ['nobody@example.test', 'staff@example.test', 'sub@example.test']) {
      const res = await post(app, '/api/v1/auth/otp/request', { email });
      expect(res.status).toBe(202);
      expect(await res.json()).toEqual({ data: { status: 'requested' } });
    }
    expect(stub.sendLoginCodeEmail).toHaveBeenCalledTimes(1);
    const { code } = stub.sendLoginCodeEmail.mock.calls[0]![0] as { code: string };
    const res = await post(app, '/api/v1/auth/otp/verify', { email: 'sub@example.test', code });
    expect(res.status).toBe(200);
    const claims = decodeJwt((await res.json() as LoginBody).data!.token!);
    expect(claims).toMatchObject({ aud: TOKEN_AUDIENCE.frontend, userId: 'usr_sub', amr: ['email_otp'] });
    expect(claims.tfaVerified).toBeUndefined();
    // The code came to the mailbox: the address is proven (#1250, item 4).
    expect(mini.rows(users).find((u) => u.id === 'usr_sub')!.emailVerifiedAt).toBeInstanceOf(Date);
    // Single use.
    expect((await post(app, '/api/v1/auth/otp/verify', { email: 'sub@example.test', code })).status).toBe(401);
  });

  it('refuses a locked account even with the right code', async () => {
    setMode({ mode: 'optional', passwordless: true });
    const app = buildApp();
    await post(app, '/api/v1/auth/otp/request', { email: 'sub@example.test' });
    const { code } = stub.sendLoginCodeEmail.mock.calls[0]![0] as { code: string };
    (mini.rows(users).find((u) => u.id === 'usr_sub')!).lockedUntil = new Date(Date.now() + 60_000);
    const res = await post(app, '/api/v1/auth/otp/verify', { email: 'sub@example.test', code });
    expect(res.status).toBe(423);
  });

  it('magic link: only to a configured origin, then one frontend session', async () => {
    setMode({ mode: 'optional', passwordless: true, origins: [ORIGIN] });
    const app = buildApp();
    const evil = await post(app, '/api/v1/auth/magic-link/request', { email: 'sub@example.test', redirectUrl: 'https://evil.test/cb' });
    expect(evil.status).toBe(400);
    expect(stub.sendLoginLinkEmail).not.toHaveBeenCalled();
    const ok = await post(app, '/api/v1/auth/magic-link/request', { email: 'sub@example.test', redirectUrl: `${ORIGIN}/welcome` });
    expect(ok.status).toBe(202);
    const { link } = stub.sendLoginLinkEmail.mock.calls[0]![0] as { link: string };
    const url = new URL(link);
    expect(url.origin + url.pathname).toBe(`${ORIGIN}/welcome`);
    const token = url.searchParams.get('token')!;
    const res = await post(app, '/api/v1/auth/magic-link/verify', { token });
    expect(res.status).toBe(200);
    expect(decodeJwt((await res.json() as LoginBody).data!.token!)).toMatchObject({ aud: TOKEN_AUDIENCE.frontend, amr: ['email_link'] });
    expect(mini.rows(users).find((u) => u.id === 'usr_sub')!.emailVerifiedAt).toBeInstanceOf(Date);
    expect((await post(app, '/api/v1/auth/magic-link/verify', { token })).status).toBe(401);
  });

  it('a staff account gets no passwordless session', async () => {
    setMode({ mode: 'optional', passwordless: true });
    const app = buildApp();
    await post(app, '/api/v1/auth/otp/request', { email: 'staff@example.test' });
    expect(stub.sendLoginCodeEmail).not.toHaveBeenCalled();
    // Nothing to redeem either.
    expect((await post(app, '/api/v1/auth/otp/verify', { email: 'staff@example.test', code: '123456' })).status).toBe(401);
  });
});

/**
 * GHSA-hvhg-5rfv-j5f5 (frontend passwordless, #145): the code and the link go
 * out through this site's own template, to an origin this site's admin lists.
 * An account that reaches beyond the site (`accountReach` = `instance`) would
 * hand that admin a session usable everywhere, so it never signs in here
 * without its password, and its second-factor code skips the site template.
 */
describe('an account that reaches beyond the site', () => {
  const ORIGIN = 'https://shop.example.com';
  // The bootstrap account signs in to the Studio (no frontend challenge), so it
  // has no frontend second factor to test.
  const reaches: Array<[string, () => void, { frontendLogin: boolean }]> = [
    ['a membership on another site', () => mini.seed(userSites, [{ userId: 'usr_sub', siteId: 'site-b', roleId: null }]), { frontendLogin: true }],
    ['an organization membership', () => mini.seed(organizationMembers, [{ userId: 'usr_sub', organizationId: 'org-x', role: 'member' }]), { frontendLogin: true }],
    ['the bootstrap account', () => {
      mini.rows(users).find((u) => u.id === 'usr_sub')!.isBootstrap = true;
    }, { frontendLogin: false }],
  ];

  describe.each(reaches)('through %s', (_label, reachFurther, { frontendLogin }) => {
    it('gets no sign-in code, and a code sent before is refused', async () => {
      setMode({ mode: 'optional', passwordless: true });
      const app = buildApp();
      await post(app, '/api/v1/auth/otp/request', { email: 'sub@example.test' });
      const { code } = stub.sendLoginCodeEmail.mock.calls[0]![0] as { code: string };
      stub.sendLoginCodeEmail.mockReset();

      reachFurther();
      const again = await post(app, '/api/v1/auth/otp/request', { email: 'sub@example.test' });
      expect(again.status).toBe(202);
      expect(await again.json()).toEqual({ data: { status: 'requested' } });
      expect(stub.sendLoginCodeEmail).not.toHaveBeenCalled();

      const res = await post(app, '/api/v1/auth/otp/verify', { email: 'sub@example.test', code });
      expect(res.status).toBe(403);
      expect(((await res.json()) as LoginBody).errors?.[0]?.code).toBe('PASSWORDLESS_NOT_ALLOWED');
      expect(stub.issueRefreshToken).not.toHaveBeenCalled();
    });

    it('gets no sign-in link, and a link sent before is refused', async () => {
      setMode({ mode: 'optional', passwordless: true, origins: [ORIGIN] });
      const app = buildApp();
      await post(app, '/api/v1/auth/magic-link/request', { email: 'sub@example.test', redirectUrl: `${ORIGIN}/welcome` });
      const { link } = stub.sendLoginLinkEmail.mock.calls[0]![0] as { link: string };
      stub.sendLoginLinkEmail.mockReset();

      reachFurther();
      await post(app, '/api/v1/auth/magic-link/request', { email: 'sub@example.test', redirectUrl: `${ORIGIN}/welcome` });
      expect(stub.sendLoginLinkEmail).not.toHaveBeenCalled();

      const res = await post(app, '/api/v1/auth/magic-link/verify', { token: new URL(link).searchParams.get('token')! });
      expect(res.status).toBe(403);
      expect(((await res.json()) as LoginBody).errors?.[0]?.code).toBe('PASSWORDLESS_NOT_ALLOWED');
      expect(stub.issueRefreshToken).not.toHaveBeenCalled();
    });

    it.runIf(frontendLogin)('still gets its second-factor code after the password, in the built-in message only', async () => {
      setMode({ mode: 'required' });
      reachFurther();
      const app = buildApp();
      const challengeToken = (await login(app, 'sub@example.test')).body.data!.challengeToken!;
      expect((await post(app, '/api/v1/auth/email-otp/send', { challengeToken })).status).toBe(202);
      expect(stub.sendLoginCodeEmail.mock.calls[0]![0]).toMatchObject({ email: 'sub@example.test', builtInOnly: true });
    });
  });

  it("an account of this site alone keeps the site's template for its second-factor code", async () => {
    setMode({ mode: 'required' });
    const app = buildApp();
    const challengeToken = (await login(app, 'sub@example.test')).body.data!.challengeToken!;
    await post(app, '/api/v1/auth/email-otp/send', { challengeToken });
    expect(stub.sendLoginCodeEmail.mock.calls[0]![0]).toMatchObject({ builtInOnly: false });
  });
});

describe('unverified is not suspended (#1250, item 4)', () => {
  beforeEach(() => setMode(undefined));

  it('a self-registrant that has not verified gets ACCOUNT_NOT_VERIFIED, only after the right password', async () => {
    const row = mini.rows(users).find((u) => u.id === 'usr_sub')!;
    row.status = 'invited';
    const app = buildApp();
    const ok = await login(app, 'sub@example.test');
    expect(ok.status).toBe(403);
    expect(ok.body.errors?.[0]?.code).toBe('ACCOUNT_NOT_VERIFIED');
    // A wrong password answers as for any account: nothing about its state.
    const wrong = await post(app, '/api/v1/auth/login', { email: 'sub@example.test', password: 'Wrong-Horse-9' });
    expect(wrong.status).toBe(401);
    expect(((await wrong.json()) as LoginBody).errors?.[0]?.code).toBe('INVALID_CREDENTIALS');
  });

  it('a suspended account keeps ACCOUNT_DISABLED', async () => {
    mini.rows(users).find((u) => u.id === 'usr_sub')!.status = 'suspended';
    const res = await login(buildApp(), 'sub@example.test');
    expect(res.status).toBe(403);
    expect(res.body.errors?.[0]?.code).toBe('ACCOUNT_DISABLED');
  });
});

describe('access token never outlives its session (#1250, item 25)', () => {
  it('a password sign-in caps the access token at the refresh token\'s expiry', async () => {
    setMode(undefined);
    // The refresh stub ends the session in 60 s; the frontend access TTL is 30 d.
    const res = await login(buildApp(), 'sub@example.test');
    expect(res.status).toBe(200);
    const { exp, iat } = decodeJwt(res.body.data!.token!);
    expect(exp! - iat!).toBeLessThanOrEqual(60);
    expect(exp! - iat!).toBeGreaterThanOrEqual(58);
  });
});
