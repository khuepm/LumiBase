import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { decodeJwt } from 'jose';
import { MemoryCacheProvider, MemoryRateLimiter, type CacheProvider } from '@lumibase/runtime';
import {
  identityPools,
  roles,
  settings,
  sites,
  userSites,
  users,
  type Database,
} from '@lumibase/database';
import type { AppEnv } from '../../env';
import { createMiniDb, type MiniDb } from '../../test-utils/mini-drizzle-db';
import { hashPassword, verifyPassword } from '../../services/auth/password';
import { TOKEN_AUDIENCE } from '../../services/auth/token-audience';

/**
 * #1202 — identity pools on the public auth surface, over an in-memory DB.
 *
 * Three accounts share one address: staff in the default pool (a Studio
 * member of pooled site P1), an end user in pool_1 (site P1) and an end user
 * in pool_2 (site P2). Each path must reach only the account of the pool the
 * request resolves to. Site A has no pool and must behave as before.
 *
 * The email lookup is stubbed to its pool-confined shape (the real SQL, with
 * the canonical-email branch, is asserted in `identity-pool.test.ts`); the
 * login guard, anomaly detectors, refresh-token insert, audit sink, events and
 * mail are stubbed as in `frontend-mfa-login.test.ts`.
 */

const stub = vi.hoisted(() => ({
  recordLoginSuccess: vi.fn(),
  recordLoginFailure: vi.fn(),
  issueRefreshToken: vi.fn(),
  sendLoginCodeEmail: vi.fn(),
  sendLoginLinkEmail: vi.fn(),
  sendVerificationEmail: vi.fn(),
  sendPasswordResetEmail: vi.fn(),
  recordAnomalyBlock: vi.fn(),
}));
/** What the stubbed policy and detectors answer; reset before each test. */
const anomaly = vi.hoisted(() => ({ action: 'notify_only', score: 0 }));

vi.mock('../../modules/login-guard/middleware', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../modules/login-guard/middleware')>();
  const { STANDARD_LOCKOUT_POLICY: standard } = await import('../../modules/setup/policy-codec');
  return {
    ...actual,
    loginGuardMiddleware: () => async (_c: unknown, next: () => Promise<void>) => next(),
    loadLockoutPolicyFromSettings: async () => ({ ...standard, loginStallMs: 0, anomalyAction: anomaly.action }),
  };
});
vi.mock('../../modules/login-guard/counter', () => ({ createCounterStore: () => ({}) }));
vi.mock('../../modules/login-guard/hooks', () => ({
  recordLoginFailure: stub.recordLoginFailure,
  recordLoginSuccess: stub.recordLoginSuccess,
  recordAnomalyBlock: stub.recordAnomalyBlock,
}));
vi.mock('../../modules/anomaly/detector', () => ({ runDetectors: async () => ({ score: anomaly.score, baselineWarmup: false }) }));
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
  const { and: andOp, eq: eqOp } = await import('drizzle-orm');
  return {
    ...actual,
    emailLookup: async (_db: unknown, email: string, poolId: string) => ({
      mode: 'exact',
      where: andOp(eqOp(u.email, email.trim().toLowerCase()), eqOp(u.poolId, poolId)),
    }),
  };
});
vi.mock('../../services/auth/refresh-token', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/auth/refresh-token')>();
  return {
    ...actual,
    issueRefreshToken: async (...args: unknown[]) => {
      stub.issueRefreshToken(...args);
      // A session that outlasts every access TTL here: the access token is capped at it (#1250, item 25).
      return { token: 'refresh-token', expiresAt: new Date(Date.now() + 90 * 86_400_000) };
    },
  };
});
vi.mock('../../services/auth/auth-events', () => ({ emitAuthEvent: () => {} }));
vi.mock('../../services/auth/password', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/auth/password')>();
  return { ...actual, verifyPassword: vi.fn(actual.verifyPassword) };
});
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
vi.mock('../../modules/email/verify-email', () => ({
  sendVerificationEmail: async (opts: unknown) => {
    stub.sendVerificationEmail(opts);
    return { attempted: true, ok: true };
  },
}));
vi.mock('../../modules/email/password-reset', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../modules/email/password-reset')>();
  return {
    ...actual,
    sendPasswordResetEmail: async (opts: unknown) => {
      stub.sendPasswordResetEmail(opts);
      return { attempted: true, ok: true };
    },
    sendInstancePasswordResetEmail: async (opts: unknown) => {
      stub.sendPasswordResetEmail(opts);
      return { attempted: true, ok: true };
    },
  };
});
vi.mock('../../services/auth/frontend-role', () => ({
  ensureSubscriberRole: async (_db: unknown, siteId: string) => `role_sub_${siteId}`,
}));

const { authRouter } = await import('../auth');
const { frontendOtpAuthRouter } = await import('../frontend-otp');
const { precheckLogin } = await import('../../modules/login-guard/middleware');
const { STANDARD_LOCKOUT_POLICY } = await import('../../modules/setup/policy-codec');
const { signMfaChallengeToken } = await import('../../services/auth/mfa-challenge');
const { signPasswordResetToken } = await import('../../services/auth/password-reset');

const JWT_SECRET = 'test-secret-for-identity-pools-0123456789';
const ENV = { JWT_SECRET, LUMIBASE_PUBLIC_URL: 'https://cms.example.test' };
const EMAIL = 'alice@example.test';
const STAFF_PW = 'Staff-Correct-Horse-91';
const P1_PW = 'Pool-One-Correct-Horse-92';
const P2_PW = 'Pool-Two-Correct-Horse-93';

let mini: MiniDb;
let cache: CacheProvider;

function buildApp(siteId: string): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    const db = mini.db as Database;
    c.set('db', db);
    c.set('systemDb', db);
    c.set('siteId', siteId);
    c.set('requestId', 'req-1');
    c.set('runtime', { cache, rateLimiter: new MemoryRateLimiter() } as never);
    await next();
  });
  app.route('/api/v1/auth', frontendOtpAuthRouter);
  app.route('/api/v1/auth', authRouter);
  return app;
}

const post = (siteId: string, path: string, body: unknown) =>
  buildApp(siteId).request(
    `/api/v1/auth/${path}`,
    { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) },
    ENV,
  );

type Body = { data?: Record<string, unknown> & { token?: string }; errors?: { code: string }[] };
const json = async (res: Response) => (await res.json()) as Body;
const account = (id: string) => mini.rows(users).find((u) => u.id === id)!;

beforeEach(async () => {
  for (const fn of Object.values(stub)) fn.mockReset();
  anomaly.action = 'notify_only';
  anomaly.score = 0;
  mini = createMiniDb();
  cache = new MemoryCacheProvider();
  mini.seed(identityPools, [
    { id: '__default__', name: 'Default', policy: {} },
    { id: 'pool_1', name: 'Shop', policy: { password: { minLength: 30 }, session: { accessTtlSeconds: 600 } } },
    { id: 'pool_2', name: 'Blog', policy: {} },
  ]);
  mini.seed(sites, [
    { id: 'site-a', organizationId: 'org', name: 'A', endUserPoolId: null },
    { id: 'site-p1', organizationId: 'org', name: 'P1', endUserPoolId: 'pool_1' },
    { id: 'site-p2', organizationId: 'org', name: 'P2', endUserPoolId: 'pool_2' },
  ]);
  mini.seed(users, [
    { id: 'staff', poolId: '__default__', email: EMAIL, status: 'active', tfa: {}, tokenVersion: 0, isBootstrap: false, passwordHash: await hashPassword(STAFF_PW) },
    { id: 'end_p1', poolId: 'pool_1', email: EMAIL, status: 'active', tfa: {}, tokenVersion: 0, isBootstrap: false, passwordHash: await hashPassword(P1_PW) },
    { id: 'end_p2', poolId: 'pool_2', email: EMAIL, status: 'active', tfa: {}, tokenVersion: 0, isBootstrap: false, passwordHash: await hashPassword(P2_PW) },
    { id: 'sub_a', poolId: '__default__', email: 'sub@example.test', status: 'active', tfa: {}, tokenVersion: 0, isBootstrap: false, passwordHash: await hashPassword(P2_PW) },
  ]);
  mini.seed(roles, [
    { id: 'role_editor_p1', siteId: 'site-p1', appAccess: true },
    { id: 'role_sub_p1', siteId: 'site-p1', appAccess: false },
    { id: 'role_sub_p2', siteId: 'site-p2', appAccess: false },
    { id: 'role_editor_a', siteId: 'site-a', appAccess: true },
    { id: 'role_sub_a', siteId: 'site-a', appAccess: false },
  ]);
  mini.seed(userSites, [
    { userId: 'staff', siteId: 'site-p1', roleId: 'role_editor_p1' },
    { userId: 'staff', siteId: 'site-a', roleId: 'role_editor_a' },
    { userId: 'end_p1', siteId: 'site-p1', roleId: 'role_sub_p1' },
    { userId: 'end_p2', siteId: 'site-p2', roleId: 'role_sub_p2' },
    { userId: 'sub_a', siteId: 'site-a', roleId: 'role_sub_a' },
  ]);
});

describe('sign-in resolves the realm before the account', () => {
  it('a pooled site with no realm signs in its end user (frontend), never the staff account', async () => {
    const ok = await post('site-p1', 'login', { email: EMAIL, password: P1_PW });
    expect(ok.status).toBe(200);
    expect(decodeJwt((await json(ok)).data!.token!)).toMatchObject({ aud: TOKEN_AUDIENCE.frontend, userId: 'end_p1' });

    // The staff password does not open the frontend realm of the pooled site.
    const staff = await post('site-p1', 'login', { email: EMAIL, password: STAFF_PW });
    expect(staff.status).toBe(401);
    // Nor does the other pool's password.
    expect((await post('site-p1', 'login', { email: EMAIL, password: P2_PW })).status).toBe(401);
  });

  it('realm studio on a pooled site signs in the staff account with its Studio audience', async () => {
    const res = await post('site-p1', 'login', { email: EMAIL, password: STAFF_PW, realm: 'studio' });
    expect(res.status).toBe(200);
    expect(decodeJwt((await json(res)).data!.token!)).toMatchObject({ aud: TOKEN_AUDIENCE.studio, userId: 'staff' });
    expect((await post('site-p1', 'login', { email: EMAIL, password: P1_PW, realm: 'studio' })).status).toBe(401);
  });

  it('the same address signs in to two pools with two passwords', async () => {
    const p2 = await post('site-p2', 'login', { email: EMAIL, password: P2_PW });
    expect(p2.status).toBe(200);
    expect(decodeJwt((await json(p2)).data!.token!)).toMatchObject({ userId: 'end_p2', aud: TOKEN_AUDIENCE.frontend });
    expect((await post('site-p2', 'login', { email: EMAIL, password: P1_PW })).status).toBe(401);
  });

  it('counts a failure against the pool of the request, not the address everywhere', async () => {
    await post('site-p1', 'login', { email: EMAIL, password: 'Wrong-Password-000' });
    expect(stub.recordLoginFailure).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ userId: 'end_p1', poolId: 'pool_1' }),
      expect.anything(),
      expect.anything(),
    );
  });

  it('a pool member with a Studio role still gets only the frontend audience', async () => {
    mini.rows(userSites).find((m) => m.userId === 'end_p1')!.roleId = 'role_editor_p1';
    const res = await post('site-p1', 'login', { email: EMAIL, password: P1_PW });
    expect(res.status).toBe(200);
    expect(decodeJwt((await json(res)).data!.token!)).toMatchObject({ aud: TOKEN_AUDIENCE.frontend, userId: 'end_p1' });
  });

  it('suspending the account in one pool leaves the other pools alone', async () => {
    account('end_p1').status = 'suspended';
    expect((await post('site-p1', 'login', { email: EMAIL, password: P1_PW })).status).toBe(403);
    expect((await post('site-p2', 'login', { email: EMAIL, password: P2_PW })).status).toBe(200);
    expect((await post('site-p1', 'login', { email: EMAIL, password: STAFF_PW, realm: 'studio' })).status).toBe(200);
  });

  it('applies the pool session policy (shorter access token) only to that pool', async () => {
    const p1 = decodeJwt((await json(await post('site-p1', 'login', { email: EMAIL, password: P1_PW }))).data!.token!);
    expect(p1.exp! - p1.iat!).toBe(600);
    const p2 = decodeJwt((await json(await post('site-p2', 'login', { email: EMAIL, password: P2_PW }))).data!.token!);
    expect(p2.exp! - p2.iat!).toBeGreaterThan(600);
  });

  it('binds an MFA challenge to the pool of the account', async () => {
    mini.seed(settings, [{ siteId: 'site-p1', key: 'auth.frontendMfa', value: { mode: 'required' } }]);
    const forged = await signMfaChallengeToken({ userId: 'end_p1', siteId: 'site-p1', loginAudience: 'frontend' }, JWT_SECRET);
    const res = await post('site-p1', 'email-otp/send', { challengeToken: forged.token });
    expect(res.status).toBe(401);
    expect(stub.sendLoginCodeEmail).not.toHaveBeenCalled();

    const login = await json(await post('site-p1', 'login', { email: EMAIL, password: P1_PW }));
    expect(login.data!.status).toBe('mfa_required');
    expect(decodeJwt(String(login.data!.challengeToken))).toMatchObject({ poolId: 'pool_1' });
    expect((await post('site-p1', 'email-otp/send', { challengeToken: login.data!.challengeToken })).status).toBe(202);
  });
});

describe('end-user sign-in behind a gateway (#1250)', () => {
  const wrongBody = async () => (await post('site-p1', 'login', { email: EMAIL, password: 'Wrong-Password-000' })).text();

  it('item 9: a locked end user is answered exactly like a wrong password, even with the right one', async () => {
    const expected = await wrongBody();
    account('end_p1').lockedUntil = new Date(Date.now() + 10 * 60_000);
    stub.recordLoginFailure.mockClear();
    vi.mocked(verifyPassword).mockClear();

    const locked = await post('site-p1', 'login', { email: EMAIL, password: P1_PW });
    expect(locked.status).toBe(401);
    expect(await locked.text()).toBe(expected);
    expect(stub.issueRefreshToken).not.toHaveBeenCalled();
    // The account's own hash is never checked while locked: no password oracle.
    expect(vi.mocked(verifyPassword).mock.calls.map(([, hash]) => hash)).not.toContain(account('end_p1').passwordHash);
    expect(vi.mocked(verifyPassword)).toHaveBeenCalledTimes(1);
    expect(stub.recordLoginFailure).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ userId: 'end_p1', reason: 'account_locked', keepLock: true, poolId: 'pool_1' }),
      expect.anything(),
      expect.anything(),
    );
    // A wrong password while locked reads the same.
    expect(await wrongBody()).toBe(expected);
  });

  it('#1252: an anomaly lock on a pooled account reads like a wrong password, and still locks', async () => {
    const expected = await wrongBody();
    anomaly.action = 'lock';
    anomaly.score = 100;

    const blocked = await post('site-p1', 'login', { email: EMAIL, password: P1_PW });
    expect(blocked.status).toBe(401);
    expect(await blocked.text()).toBe(expected);
    expect(stub.issueRefreshToken).not.toHaveBeenCalled();
    expect(stub.recordAnomalyBlock).toHaveBeenCalledTimes(1);

    // Staff on the same site keep the answer that points at the recovery email.
    const staff = await post('site-p1', 'login', { email: EMAIL, password: STAFF_PW, realm: 'studio' });
    expect(staff.status).toBe(423);
    expect((await json(staff)).errors![0]!.code).toBe('ANOMALY_LOCK');
  });

  it('item 9: once the lock has expired the right password signs in again', async () => {
    account('end_p1').lockedUntil = new Date(Date.now() - 1000);
    expect((await post('site-p1', 'login', { email: EMAIL, password: P1_PW })).status).toBe(200);
  });

  it('item 9: the LoginGuard answers 423 for staff and the default pool, and leaves a pooled lock to the handler', async () => {
    const lockedDb = { select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ lockedUntil: new Date(Date.now() + 60_000) }] }) }) }) };
    const counter = { ipFailedCount: async () => 0, userFailedCount: async () => 0 };
    type Args = Parameters<typeof precheckLogin>[0];
    const base: Args = {
      db: lockedDb as unknown as Database,
      counter,
      policy: { ...STANDARD_LOCKOUT_POLICY } as Args['policy'],
      email: EMAIL,
      ip: '203.0.113.1',
      now: new Date(),
    };
    expect(await precheckLogin(base)).toMatchObject({ allow: false, status: 423, body: { errors: [{ code: 'ACCOUNT_LOCKED' }] } });
    expect(await precheckLogin({ ...base, poolId: 'pool_1', lockedAnswer: 'invalid_credentials' })).toEqual({ allow: true });
    // The IP brake still applies to a hidden lock.
    const blocked = { ...counter, ipFailedCount: async () => 99 };
    expect(await precheckLogin({ ...base, counter: blocked, poolId: 'pool_1', lockedAnswer: 'invalid_credentials' })).toMatchObject({
      allow: false,
      status: 429,
    });
  });

  it('item 16: an account without a password hash runs the dummy hash (timing parity) and answers like a wrong password', async () => {
    const expected = await wrongBody();
    account('end_p1').passwordHash = null;
    vi.mocked(verifyPassword).mockClear();
    const res = await post('site-p1', 'login', { email: EMAIL, password: P1_PW });
    expect(res.status).toBe(401);
    expect(await res.text()).toBe(expected);
    expect(vi.mocked(verifyPassword)).toHaveBeenCalledTimes(1);
    const [typed, dummy] = vi.mocked(verifyPassword).mock.calls[0]!;
    expect(typed).toBe(P1_PW);
    expect(typeof dummy).toBe('string');
    expect((dummy as string).length).toBeGreaterThan(20);
  });

  it('item 12: a password-only token carries amr [pwd], and so does its refresh family', async () => {
    const res = await post('site-p1', 'login', { email: EMAIL, password: P1_PW });
    expect(res.status).toBe(200);
    expect(decodeJwt((await json(res)).data!.token!)).toMatchObject({ amr: ['pwd'] });
    expect(stub.issueRefreshToken).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ amr: ['pwd'] }), expect.anything());
  });
});

describe('a site without a pool behaves exactly as before', () => {
  it('ignores the realm and derives the audience from the role', async () => {
    for (const realm of [undefined, 'frontend', 'studio']) {
      const staff = await post('site-a', 'login', { email: EMAIL, password: STAFF_PW, ...(realm ? { realm } : {}) });
      expect(staff.status).toBe(200);
      const body = await json(staff);
      expect(Object.keys(body.data!).sort()).toEqual(['refreshToken', 'refreshTokenExpiresAt', 'token', 'user']);
      const claims = decodeJwt(body.data!.token!);
      expect(claims).toMatchObject({ aud: TOKEN_AUDIENCE.studio, userId: 'staff' });
      expect(claims.poolId).toBeUndefined();
    }
    const sub = await post('site-a', 'login', { email: 'sub@example.test', password: P2_PW });
    expect(decodeJwt((await json(sub)).data!.token!)).toMatchObject({ aud: TOKEN_AUDIENCE.frontend, userId: 'sub_a' });
  });

  it('a pooled end user cannot sign in to a site without a pool', async () => {
    expect((await post('site-a', 'login', { email: EMAIL, password: P1_PW })).status).toBe(401);
  });

  it('rejects a realm that is not studio or frontend', async () => {
    const res = await post('site-a', 'login', { email: EMAIL, password: STAFF_PW, realm: 'admin' });
    expect(res.status).toBe(400);
  });
});

describe('registration', () => {
  const PW = 'Correct-Horse-Battery-Staple-Long-Enough-1';

  it('the same address registers separately in two pools', async () => {
    expect((await post('site-p1', 'register', { email: 'bob@example.test', password: PW })).status).toBe(202);
    expect((await post('site-p2', 'register', { email: 'bob@example.test', password: PW })).status).toBe(202);
    const bobs = mini.rows(users).filter((u) => u.email === 'bob@example.test');
    expect(bobs.map((b) => b.poolId).sort()).toEqual(['pool_1', 'pool_2']);
    const p1 = bobs.find((b) => b.poolId === 'pool_1')!;
    expect(mini.rows(userSites).filter((m) => m.userId === p1.id).map((m) => m.siteId)).toEqual(['site-p1']);
    // The verification link is bound to the pool.
    const { token } = stub.sendVerificationEmail.mock.calls[0]![0] as { token: string };
    expect(decodeJwt(token)).toMatchObject({ sub: p1.id, poolId: 'pool_1' });
  });

  it('an address that exists in another pool does not block registration, an existing one in this pool does', async () => {
    // alice exists in pool_1: nothing is created, same generic answer.
    expect((await post('site-p1', 'register', { email: EMAIL, password: PW })).status).toBe(202);
    expect(mini.rows(users).filter((u) => u.email === EMAIL)).toHaveLength(3);
    expect(stub.sendVerificationEmail).not.toHaveBeenCalled();
  });

  it('applies the pool password policy, only ever stricter', async () => {
    const short = 'Correct-Horse-Battery-9x'; // 24 chars: fine for the instance, short for pool_1
    const refused = await post('site-p1', 'register', { email: 'carol@example.test', password: short });
    expect(refused.status).toBe(400);
    expect((await json(refused)).errors![0]!.code).toBe('PASSWORD_POLICY');
    expect((await post('site-p2', 'register', { email: 'carol@example.test', password: short })).status).toBe(202);
  });

  it('a site without a pool still creates default-pool accounts without naming the pool', async () => {
    expect((await post('site-a', 'register', { email: 'dave@example.test', password: PW })).status).toBe(202);
    const dave = mini.rows(users).find((u) => u.email === 'dave@example.test')!;
    expect(dave.poolId).toBe('__default__');
    const { token } = stub.sendVerificationEmail.mock.calls[0]![0] as { token: string };
    expect(decodeJwt(token).poolId).toBeUndefined();
  });

  it('realm studio on a pooled site never creates a staff-pool account (review #1202)', async () => {
    const res = await post('site-p1', 'register', { email: 'erin@example.test', password: PW, realm: 'studio' });
    expect(res.status).toBe(202);
    const erin = mini.rows(users).filter((u) => u.email === 'erin@example.test');
    expect(erin).toHaveLength(1);
    expect(erin[0]!.poolId).toBe('pool_1');
    expect(mini.rows(userSites).filter((m) => m.userId === erin[0]!.id)).toEqual([
      expect.objectContaining({ siteId: 'site-p1', roleId: 'role_sub_site-p1' }),
    ]);
    // The pool's (stricter) password policy applies, not the staff rules.
    const short = await post('site-p1', 'register', { email: 'erin2@example.test', password: 'Correct-Horse-Battery-9x', realm: 'studio' });
    expect(short.status).toBe(400);
    // The staff address is untouched: no second default-pool row for alice.
    await post('site-p1', 'register', { email: EMAIL, password: PW, realm: 'studio' });
    expect(mini.rows(users).filter((u) => u.email === EMAIL && u.poolId === '__default__')).toHaveLength(1);
  });

  it('realm studio on a site without a pool still registers a default-pool end user, as before', async () => {
    expect((await post('site-a', 'register', { email: 'fay@example.test', password: PW, realm: 'studio' })).status).toBe(202);
    const fay = mini.rows(users).find((u) => u.email === 'fay@example.test')!;
    expect(fay.poolId).toBe('__default__');
    expect(mini.rows(userSites).find((m) => m.userId === fay.id)).toMatchObject({ siteId: 'site-a', roleId: 'role_sub_site-a' });
  });

  it('serves the pool password rules on the pooled site, the instance rules elsewhere', async () => {
    const app = (site: string) => buildApp(site);
    const p1 = await json(await app('site-p1').request('/api/v1/auth/password-policy', {}, ENV));
    expect(p1.data!.minLength).toBe(30);
    const staff = await json(await app('site-p1').request('/api/v1/auth/password-policy?realm=studio', {}, ENV));
    expect(staff.data!.minLength).toBeLessThan(30);
    const a = await json(await app('site-a').request('/api/v1/auth/password-policy', {}, ENV));
    expect(a.data!.minLength).toBe(staff.data!.minLength);
  });

  it('marks the per-site password rules private so a shared cache never serves another site (review #1202)', async () => {
    for (const site of ['site-p1', 'site-a']) {
      const res = await buildApp(site).request('/api/v1/auth/password-policy', {}, ENV);
      expect(res.headers.get('cache-control')).toBe('private, max-age=60');
      expect(res.headers.get('vary')).toMatch(/x-lumi-site/i);
    }
  });
});

describe('passwordless code and sign-in link stay in the pool', () => {
  const ORIGIN = 'https://shop.example.com';
  beforeEach(() => {
    for (const siteId of ['site-p1', 'site-p2']) {
      mini.seed(settings, [{ siteId, key: 'auth.frontendMfa', value: { mode: 'optional', passwordless: true, origins: [ORIGIN] } }]);
    }
  });

  it('mails the code to the pool member, and it signs in only that account', async () => {
    expect((await post('site-p1', 'otp/request', { email: EMAIL })).status).toBe(202);
    expect(stub.sendLoginCodeEmail).toHaveBeenCalledTimes(1);
    const { code } = stub.sendLoginCodeEmail.mock.calls[0]![0] as { code: string };
    // The studio realm on the same site is another account: the code does not verify it.
    expect((await post('site-p1', 'otp/verify', { email: EMAIL, code, realm: 'studio' })).status).toBe(401);
    const res = await post('site-p1', 'otp/verify', { email: EMAIL, code });
    expect(res.status).toBe(200);
    expect(decodeJwt((await json(res)).data!.token!)).toMatchObject({ userId: 'end_p1', aud: TOKEN_AUDIENCE.frontend });
  });

  it('a sign-in link minted for one pool is refused under another realm', async () => {
    await post('site-p1', 'magic-link/request', { email: EMAIL, redirectUrl: `${ORIGIN}/cb` });
    const { link } = stub.sendLoginLinkEmail.mock.calls[0]![0] as { link: string };
    const token = new URL(link).searchParams.get('token')!;
    expect((await post('site-p1', 'magic-link/verify', { token, realm: 'studio' })).status).toBe(401);
  });

  it('a sign-in link verifies for its pool member', async () => {
    await post('site-p1', 'magic-link/request', { email: EMAIL, redirectUrl: `${ORIGIN}/cb` });
    const { link } = stub.sendLoginLinkEmail.mock.calls[0]![0] as { link: string };
    const token = new URL(link).searchParams.get('token')!;
    const res = await post('site-p1', 'magic-link/verify', { token });
    expect(res.status).toBe(200);
    expect(decodeJwt((await json(res)).data!.token!)).toMatchObject({ userId: 'end_p1' });
  });
});

describe('recovery (forgot / reset password) stays in the pool', () => {
  const NEW_PW = 'Brand-New-Correct-Horse-Battery-Staple-55';
  const settle = () => new Promise((r) => setTimeout(r, 5));

  it('a reset requested on a pooled site mails a pool-bound link for the end user only', async () => {
    expect((await post('site-p1', 'forgot-password', { email: EMAIL })).status).toBe(202);
    await settle();
    expect(stub.sendPasswordResetEmail).toHaveBeenCalledTimes(1);
    const { token } = stub.sendPasswordResetEmail.mock.calls[0]![0] as { token: string };
    expect(decodeJwt(token)).toMatchObject({ sub: 'end_p1', poolId: 'pool_1' });
  });

  it('the link resets the pool account and leaves the staff and other-pool passwords alone', async () => {
    await post('site-p1', 'forgot-password', { email: EMAIL });
    await settle();
    const { token } = stub.sendPasswordResetEmail.mock.calls[0]![0] as { token: string };
    // Presented under the studio realm it does not resolve to its pool.
    expect((await post('site-p1', 'reset-password', { token, password: NEW_PW, realm: 'studio' })).status).toBe(400);
    expect((await post('site-p1', 'reset-password', { token, password: NEW_PW })).status).toBe(200);
    expect(await verifyPassword(NEW_PW, String(account('end_p1').passwordHash))).toBe(true);
    expect(await verifyPassword(STAFF_PW, String(account('staff').passwordHash))).toBe(true);
    expect(await verifyPassword(P2_PW, String(account('end_p2').passwordHash))).toBe(true);
  });

  it('a reset token for a pooled account without its pool claim is refused', async () => {
    const token = await signPasswordResetToken({ userId: 'end_p1', siteId: 'site-p1', delivery: 'site' }, JWT_SECRET);
    expect((await post('site-p1', 'reset-password', { token, password: NEW_PW })).status).toBe(400);
    expect(await verifyPassword(P1_PW, String(account('end_p1').passwordHash))).toBe(true);
  });

  it('a token claiming another pool is refused', async () => {
    const token = await signPasswordResetToken({ userId: 'end_p1', siteId: 'site-p1', delivery: 'site', poolId: 'pool_2' }, JWT_SECRET);
    expect((await post('site-p1', 'reset-password', { token, password: NEW_PW })).status).toBe(400);
  });

  it('the studio realm on a pooled site reaches the staff account', async () => {
    await post('site-p1', 'forgot-password', { email: EMAIL, realm: 'studio' });
    await settle();
    expect(stub.sendPasswordResetEmail).toHaveBeenCalledTimes(1);
    const { token } = stub.sendPasswordResetEmail.mock.calls[0]![0] as { token?: string; resetUrl?: string };
    const raw = token ?? new URL(String((stub.sendPasswordResetEmail.mock.calls[0]![0] as { resetUrl: string }).resetUrl)).searchParams.get('token')!;
    const claims = decodeJwt(raw);
    expect(claims.sub).toBe('staff');
    expect(claims.poolId).toBeUndefined();
  });
});

describe('lockout is per pool', () => {
  const counter = { userFailedCount: async () => 0, ipFailedCount: async () => 0 };
  const policy = { ...STANDARD_LOCKOUT_POLICY, notifyChannels: [...STANDARD_LOCKOUT_POLICY.notifyChannels] };

  it('a lock on the pool_1 account does not lock the same address in pool_2 or the default pool', async () => {
    account('end_p1').lockedUntil = new Date(Date.now() + 60_000);
    const db = mini.db as Database;
    const at = (poolId: string) => precheckLogin({ db, counter, policy, email: EMAIL, ip: '203.0.113.9', now: new Date(), poolId });
    expect(await at('pool_1')).toMatchObject({ allow: false, status: 423 });
    expect(await at('pool_2')).toEqual({ allow: true });
    expect(await at('__default__')).toEqual({ allow: true });
  });

  it('a password change in one pool leaves the other accounts as they were', async () => {
    const before = { staff: account('staff').passwordHash, p2: account('end_p2').passwordHash };
    account('end_p1').passwordHash = await hashPassword('Changed-Correct-Horse-Battery-Staple-77');
    expect(account('staff').passwordHash).toBe(before.staff);
    expect(account('end_p2').passwordHash).toBe(before.p2);
    expect(await verifyPassword(P2_PW, String(account('end_p2').passwordHash))).toBe(true);
  });
});
