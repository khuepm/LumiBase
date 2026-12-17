import { createHmac } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { decodeJwt, jwtVerify } from 'jose';
import {
  EnvKeyProvider,
  MemoryCacheProvider,
  MemoryRateLimiter,
  type CacheProvider,
} from '@lumibase/runtime';
import {
  roles,
  settings,
  userSites,
  userTotpCredentials,
  userTotpRecoveryCodes,
  users,
  type Database,
} from '@lumibase/database';
import type { AppEnv } from '../../env';
import { createMiniDb, type MiniDb } from '../../test-utils/mini-drizzle-db';
import { hashPassword } from '../../services/auth/password';
import { base32Decode, currentTotpStep } from '../../services/auth/totp';
import { TOKEN_AUDIENCE } from '../../services/auth/token-audience';
import { MFA_CHALLENGE_MAX_ATTEMPTS } from '../../modules/mfa/totp-service';

/**
 * #145 — the frontend (end-user) realm's TOTP and recovery codes end to end,
 * with nothing in the factor path mocked: real password hashing, real TOTP
 * secret sealing (EnvKeyProvider), real RFC 6238 verification with replay
 * protection, real recovery-code hashing and single-use consumption, real
 * challenge and session JWTs, over an in-memory DB.
 *
 * `frontend-mfa-login.test.ts` covers the per-mode login decisions with the
 * TOTP check stubbed; this suite proves the factor itself, enrolled from a
 * frontend session. Stubbed: login guard, anomaly detectors, refresh-token
 * persistence, audit sink, auth events, new-device notices.
 */

const stub = vi.hoisted(() => ({
  events: [] as unknown[],
  issueRefreshToken: vi.fn(),
  stepUpSessionFamily: vi.fn(),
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
  recordLoginSuccess: vi.fn(),
  recordAnomalyBlock: vi.fn(),
}));
vi.mock('../../modules/anomaly/detector', () => ({ runDetectors: async () => ({ score: 0, baselineWarmup: false }) }));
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
    revokeOtherSessions: async () => 0,
    revokeAllRefreshTokens: async () => 0,
    stepUpSessionFamily: stub.stepUpSessionFamily,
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

const { authRouter } = await import('../auth');
const { tfaAuthRouter, tfaMeRouter } = await import('../tfa');
const { withStudioAccess } = await import('../../middleware/studio-access');

const JWT_SECRET = 'test-secret-for-frontend-totp-0123456789';
const ENV = { JWT_SECRET };
const PASSWORD = 'Correct-Horse-9';
const KEYS = new EnvKeyProvider(new Map([['v0', Buffer.alloc(32, 9).toString('base64')]]), 'v0');

let mini: MiniDb;
let cache: CacheProvider;

/**
 * The CMS for one site. `/api/v1/me` reads a bearer session the way the auth
 * middleware hands it on (claims verified, `raw` = the payload); `/studio/*`
 * is a Studio-only route behind the real `withStudioAccess` gate.
 */
function buildApp(siteId = 'site-a'): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    const db = mini.db as Database;
    c.set('db', db);
    c.set('systemDb', db);
    c.set('siteId', siteId);
    c.set('requestId', 'req-1');
    c.set('runtime', { cache, keys: KEYS, rateLimiter: new MemoryRateLimiter() } as never);
    const bearer = c.req.header('authorization')?.replace(/^Bearer /, '');
    if (bearer) {
      const { payload } = await jwtVerify(bearer, new TextEncoder().encode(JWT_SECRET));
      c.set('auth', {
        userId: payload.userId as string,
        email: payload.email as string,
        roles: payload.roles as string[],
        raw: payload,
      } as never);
    }
    await next();
  });
  app.route('/api/v1/auth', tfaAuthRouter);
  app.route('/api/v1/auth', authRouter);
  app.route('/api/v1/me', tfaMeRouter);
  app.use('/api/v1/collections/*', withStudioAccess());
  app.get('/api/v1/collections/posts', (c) => c.json({ data: 'studio-only' }));
  return app;
}

function send(app: Hono<AppEnv>, method: string, path: string, body?: unknown, token?: string) {
  return app.request(
    path,
    {
      method,
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
    ENV,
  );
}

type Body<T = Record<string, unknown>> = { data?: T; errors?: { code: string }[] };
type LoginData = { token?: string; status?: string; challengeToken?: string; methods?: string[] };

async function json<T>(res: Response): Promise<Body<T>> {
  return (await res.json()) as Body<T>;
}

async function login(app: Hono<AppEnv>, email = 'sub@example.test') {
  const res = await send(app, 'POST', '/api/v1/auth/login', { email, password: PASSWORD });
  return { status: res.status, body: await json<LoginData>(res) };
}

/** What an authenticator app shows for `step` (RFC 6238, SHA-1, 6 digits). */
function totpAt(secret: string, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac('sha1', Buffer.from(base32Decode(secret))).update(counter).digest();
  const offset = mac[mac.length - 1]! & 0x0f;
  return String((mac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

/** A frontend session that enrolls TOTP. Returns the secret, the step it confirmed with, and the codes. */
async function enroll(app: Hono<AppEnv>) {
  const first = await login(app);
  expect(first.status).toBe(200);
  const token = first.body.data!.token!;
  expect(decodeJwt(token).aud).toBe(TOKEN_AUDIENCE.frontend);

  const setup = await send(app, 'POST', '/api/v1/me/tfa/setup', { password: PASSWORD }, token);
  expect(setup.status).toBe(200);
  const { secret, otpauthUrl } = (await json<{ secret: string; otpauthUrl: string }>(setup)).data!;
  const step = currentTotpStep();
  const confirm = await send(app, 'POST', '/api/v1/me/tfa/confirm', { secret, code: totpAt(secret, step) }, token);
  expect(confirm.status).toBe(200);
  const confirmed = (await json<{ recoveryCodes: string[]; session: { token: string } | null }>(confirm)).data!;
  return { token, secret, otpauthUrl, step, ...confirmed };
}

async function challenge(app: Hono<AppEnv>): Promise<string> {
  const { status, body } = await login(app);
  expect(status).toBe(200);
  expect(body.data).toMatchObject({ status: 'mfa_required', methods: ['totp'] });
  expect(body.data!.token).toBeUndefined();
  return body.data!.challengeToken!;
}

beforeEach(async () => {
  stub.events.length = 0;
  stub.issueRefreshToken.mockReset();
  stub.stepUpSessionFamily.mockReset();
  stub.stepUpSessionFamily.mockImplementation(async (_db: unknown, input: { familyId: string; method: string }) => ({
    token: 'rt_stepped_up',
    expiresAt: new Date(Date.now() + 60_000),
    familyId: input.familyId,
    audience: TOKEN_AUDIENCE.frontend,
    amr: ['pwd', input.method],
  }));
  mini = createMiniDb();
  cache = new MemoryCacheProvider();
  const passwordHash = await hashPassword(PASSWORD);
  mini.seed(users, [
    { id: 'usr_sub', email: 'sub@example.test', status: 'active', tfa: {}, tokenVersion: 0, isBootstrap: false, passwordHash },
  ]);
  mini.seed(roles, [
    { id: 'role_subscriber', siteId: 'site-a', appAccess: false },
    { id: 'role_editor_b', siteId: 'site-b', appAccess: true },
  ]);
  mini.seed(userSites, [{ userId: 'usr_sub', siteId: 'site-a', roleId: 'role_subscriber' }]);
  mini.seed(settings, [
    { siteId: 'site-a', key: 'auth.frontendMfa', value: { mode: 'optional' } },
    { siteId: 'site-b', key: 'auth.frontendMfa', value: { mode: 'optional' } },
  ]);
});

describe('frontend TOTP enrollment from a frontend session', () => {
  it('begins with the step-up password and refuses a wrong one', async () => {
    const app = buildApp();
    const token = (await login(app)).body.data!.token!;
    const bad = await send(app, 'POST', '/api/v1/me/tfa/setup', { password: 'wrong-password-1' }, token);
    expect(bad.status).toBe(401);
    expect((await json(bad)).errors![0]!.code).toBe('INVALID_CREDENTIALS');
    expect(mini.rows(userTotpCredentials)).toHaveLength(0);
  });

  it('confirms with a valid code, stores the secret sealed, and upgrades this frontend session', async () => {
    const app = buildApp();
    const enrolled = await enroll(app);

    expect(enrolled.otpauthUrl).toMatch(/^otpauth:\/\/totp\//);
    const [cred] = mini.rows(userTotpCredentials);
    expect(cred).toMatchObject({ userId: 'usr_sub', lastUsedStep: enrolled.step });
    expect(cred!.verifiedAt).toBeInstanceOf(Date);
    expect(JSON.stringify(cred)).not.toContain(enrolled.secret);

    // The upgraded session stays in the frontend realm.
    expect(decodeJwt(enrolled.session!.token)).toMatchObject({
      aud: TOKEN_AUDIENCE.frontend,
      userId: 'usr_sub',
      tfaVerified: true,
      amr: ['pwd', 'totp'],
    });
    expect(stub.events).toContainEqual({ type: 'mfa.enrolled', userId: 'usr_sub', method: 'totp' });

    const status = await send(app, 'GET', '/api/v1/me/tfa', undefined, enrolled.token);
    expect((await json(status)).data).toMatchObject({ enabled: true, recoveryCodesRemaining: 8 });
  });

  it('rejects an invalid code and keeps the setup open for a retry', async () => {
    const app = buildApp();
    const token = (await login(app)).body.data!.token!;
    const { secret } = (await json<{ secret: string }>(
      await send(app, 'POST', '/api/v1/me/tfa/setup', { password: PASSWORD }, token),
    )).data!;
    const step = currentTotpStep();
    const valid = new Set([-1, 0, 1].map((d) => totpAt(secret, step + d)));
    const wrong = ['000000', '111111', '222222', '333333'].find((c) => !valid.has(c))!;

    const bad = await send(app, 'POST', '/api/v1/me/tfa/confirm', { secret, code: wrong }, token);
    expect(bad.status).toBe(400);
    expect((await json(bad)).errors![0]!.code).toBe('INVALID_CODE');
    // A code from far outside the window is refused too.
    const stale = await send(app, 'POST', '/api/v1/me/tfa/confirm', { secret, code: totpAt(secret, step - 10) }, token);
    expect(stale.status).toBe(400);
    expect(mini.rows(userTotpCredentials)).toHaveLength(0);
    expect(mini.rows(userTotpRecoveryCodes)).toHaveLength(0);

    const good = await send(app, 'POST', '/api/v1/me/tfa/confirm', { secret, code: totpAt(secret, step) }, token);
    expect(good.status).toBe(200);
  });

  it('a replayed confirm finds the factor already enabled and mints no second set of codes', async () => {
    const app = buildApp();
    const enrolled = await enroll(app);
    const hashes = mini.rows(userTotpRecoveryCodes).map((r) => r.codeHash);

    const again = await send(
      app,
      'POST',
      '/api/v1/me/tfa/confirm',
      { secret: enrolled.secret, code: totpAt(enrolled.secret, enrolled.step) },
      enrolled.token,
    );
    expect(again.status).toBe(400);
    expect((await json(again)).errors![0]!.code).toBe('TFA_ALREADY_ENABLED');
    expect(mini.rows(userTotpRecoveryCodes).map((r) => r.codeHash)).toEqual(hashes);
  });
});

describe('frontend sign-in through the TOTP challenge', () => {
  it('challenges instead of issuing a token, then signs in with the next code', async () => {
    const app = buildApp();
    const enrolled = await enroll(app);
    const challengeToken = await challenge(app);
    expect(decodeJwt(challengeToken)).toMatchObject({ aud: TOKEN_AUDIENCE.mfaChallenge, loginAudience: TOKEN_AUDIENCE.frontend });

    const res = await send(app, 'POST', '/api/v1/auth/verify-totp', {
      challengeToken,
      code: totpAt(enrolled.secret, enrolled.step + 1),
    });
    expect(res.status).toBe(200);
    expect(decodeJwt((await json<LoginData>(res)).data!.token!)).toMatchObject({
      aud: TOKEN_AUDIENCE.frontend,
      userId: 'usr_sub',
      siteId: 'site-a',
      tfaVerified: true,
      amr: ['pwd', 'totp'],
    });
  });

  it('refuses the code already spent at enrollment (replay), and a spent sign-in code', async () => {
    const app = buildApp();
    const enrolled = await enroll(app);

    const replayEnroll = await send(app, 'POST', '/api/v1/auth/verify-totp', {
      challengeToken: await challenge(app),
      code: totpAt(enrolled.secret, enrolled.step),
    });
    expect(replayEnroll.status).toBe(401);
    expect((await json(replayEnroll)).errors![0]!.code).toBe('INVALID_CODE');

    const next = totpAt(enrolled.secret, enrolled.step + 1);
    const ok = await send(app, 'POST', '/api/v1/auth/verify-totp', { challengeToken: await challenge(app), code: next });
    expect(ok.status).toBe(200);
    const replayLogin = await send(app, 'POST', '/api/v1/auth/verify-totp', { challengeToken: await challenge(app), code: next });
    expect(replayLogin.status).toBe(401);
    expect((await json(replayLogin)).errors![0]!.code).toBe('INVALID_CODE');
  });

  it('a wrong code leaves the challenge usable; a right one spends it (#1250)', async () => {
    const app = buildApp();
    const enrolled = await enroll(app);
    const challengeToken = await challenge(app);
    const good = totpAt(enrolled.secret, enrolled.step + 1);
    const wrong = good === '000000' ? '111111' : '000000';

    expect((await send(app, 'POST', '/api/v1/auth/verify-totp', { challengeToken, code: wrong })).status).toBe(401);
    const retry = await send(app, 'POST', '/api/v1/auth/verify-totp', { challengeToken, code: good });
    expect(retry.status).toBe(200);
    const reuse = await send(app, 'POST', '/api/v1/auth/verify-totp', { challengeToken, code: good });
    expect(reuse.status).toBe(401);
    expect((await json(reuse)).errors![0]!.code).toBe('INVALID_TOKEN');
  });

  it('a challenge allows MFA_CHALLENGE_MAX_ATTEMPTS answers, then is spent even for the right code', async () => {
    const app = buildApp();
    const enrolled = await enroll(app);
    const challengeToken = await challenge(app);
    const good = totpAt(enrolled.secret, enrolled.step + 1);
    const wrong = good === '000000' ? '111111' : '000000';

    for (let i = 0; i < MFA_CHALLENGE_MAX_ATTEMPTS; i++) {
      expect((await send(app, 'POST', '/api/v1/auth/verify-totp', { challengeToken, code: wrong })).status).toBe(401);
    }
    const late = await send(app, 'POST', '/api/v1/auth/verify-totp', { challengeToken, code: good });
    expect(late.status).toBe(401);
    expect((await json(late)).errors![0]!.code).toBe('INVALID_TOKEN');
  });
});

describe('frontend recovery codes', () => {
  it('are generated at enrollment: eight distinct codes, stored only as hashes', async () => {
    const app = buildApp();
    const { recoveryCodes } = await enroll(app);
    expect(recoveryCodes).toHaveLength(8);
    expect(new Set(recoveryCodes).size).toBe(8);
    for (const code of recoveryCodes) expect(code).toMatch(/^[A-Z2-9]{8}-[A-Z2-9]{8}$/);
    const stored = mini.rows(userTotpRecoveryCodes);
    expect(stored).toHaveLength(8);
    expect(stored.every((r) => r.userId === 'usr_sub' && r.usedAt == null)).toBe(true);
    const dump = JSON.stringify(stored);
    for (const code of recoveryCodes) expect(dump).not.toContain(code.replace('-', ''));
  });

  it('sign in through the challenge with a recovery code, in the frontend realm', async () => {
    const app = buildApp();
    const enrolled = await enroll(app);
    const res = await send(app, 'POST', '/api/v1/auth/verify-totp', {
      challengeToken: await challenge(app),
      // Typed loosely, as a person would.
      recoveryCode: ` ${enrolled.recoveryCodes[0]!.toLowerCase()} `,
    });
    expect(res.status).toBe(200);
    expect(decodeJwt((await json<LoginData>(res)).data!.token!)).toMatchObject({
      aud: TOKEN_AUDIENCE.frontend,
      userId: 'usr_sub',
      tfaVerified: true,
    });
    expect(mini.rows(userTotpRecoveryCodes).filter((r) => r.usedAt != null)).toHaveLength(1);
    const status = await send(app, 'GET', '/api/v1/me/tfa', undefined, enrolled.token);
    expect((await json(status)).data).toMatchObject({ recoveryCodesRemaining: 7 });
  });

  it('are single-use: the second use of the same code is refused', async () => {
    const app = buildApp();
    const enrolled = await enroll(app);
    const code = enrolled.recoveryCodes[2]!;
    const first = await send(app, 'POST', '/api/v1/auth/verify-totp', { challengeToken: await challenge(app), recoveryCode: code });
    expect(first.status).toBe(200);

    const second = await send(app, 'POST', '/api/v1/auth/verify-totp', { challengeToken: await challenge(app), recoveryCode: code });
    expect(second.status).toBe(401);
    expect((await json(second)).errors![0]!.code).toBe('INVALID_CODE');
    // The other codes still work.
    const other = await send(app, 'POST', '/api/v1/auth/verify-totp', {
      challengeToken: await challenge(app),
      recoveryCode: enrolled.recoveryCodes[3]!,
    });
    expect(other.status).toBe(200);
  });

  it('never yield a Studio token: the session is refused by the Studio gate', async () => {
    const app = buildApp();
    const enrolled = await enroll(app);
    const res = await send(app, 'POST', '/api/v1/auth/verify-totp', {
      challengeToken: await challenge(app),
      recoveryCode: enrolled.recoveryCodes[0]!,
    });
    const token = (await json<LoginData>(res)).data!.token!;
    expect(decodeJwt(token).aud).not.toBe(TOKEN_AUDIENCE.studio);

    const studio = await app.request(
      '/api/v1/collections/posts',
      { headers: { authorization: `Bearer ${token}`, 'x-lumi-client': 'studio' } },
      ENV,
    );
    expect(studio.status).toBe(403);
    expect((await json(studio)).errors![0]!.code).toBe('APP_ACCESS_DENIED');
  });

  it('a frontend challenge edited to claim the Studio audience is refused, and the code is not spent', async () => {
    const app = buildApp();
    const enrolled = await enroll(app);
    const challengeToken = await challenge(app);
    const [header, payload, signature] = challengeToken.split('.');
    const claims = JSON.parse(Buffer.from(payload!, 'base64url').toString()) as Record<string, unknown>;
    const forged = [
      header,
      Buffer.from(JSON.stringify({ ...claims, loginAudience: TOKEN_AUDIENCE.studio })).toString('base64url'),
      signature,
    ].join('.');

    const res = await send(app, 'POST', '/api/v1/auth/verify-totp', { challengeToken: forged, recoveryCode: enrolled.recoveryCodes[0]! });
    expect(res.status).toBe(401);
    expect((await json(res)).errors![0]!.code).toBe('INVALID_TOKEN');
    expect(mini.rows(userTotpRecoveryCodes).every((r) => r.usedAt == null)).toBe(true);
  });

  it('a site-A frontend challenge cannot be redeemed on a site where the account has Studio access', async () => {
    mini.seed(userSites, [{ userId: 'usr_sub', siteId: 'site-b', roleId: 'role_editor_b' }]);
    const enrolled = await enroll(buildApp('site-a'));
    const challengeToken = await challenge(buildApp('site-a'));

    const res = await send(buildApp('site-b'), 'POST', '/api/v1/auth/verify-totp', {
      challengeToken,
      recoveryCode: enrolled.recoveryCodes[0]!,
    });
    expect(res.status).toBe(401);
    expect((await json(res)).errors![0]!.code).toBe('INVALID_TOKEN');
    expect(stub.issueRefreshToken).toHaveBeenCalledTimes(1); // the enrollment sign-in only
    expect(mini.rows(userTotpRecoveryCodes).every((r) => r.usedAt == null)).toBe(true);
  });
});
