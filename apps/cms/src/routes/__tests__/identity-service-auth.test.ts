import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { decodeJwt } from 'jose';
import { MemoryCacheProvider, MemoryRateLimiter, type CacheProvider } from '@lumibase/runtime';
import { identityPools, refreshTokens, roles, sites, userSites, users, type Database } from '@lumibase/database';
import type { IdentityService } from '@lumibase/contracts/platform';
import type { AppEnv } from '../../env';
import { createMiniDb, type MiniDb } from '../../test-utils/mini-drizzle-db';
import { TOKEN_AUDIENCE } from '../../services/auth/token-audience';

/**
 * Identity service (#1241) end to end on the public auth surface: an account
 * the service provisions signs in on its home site, a disabled one cannot
 * renew, an enabled one signs in again, and a deleted one is gone. The service
 * and the auth routes share one in-memory store; refresh tokens are real
 * (issued, rotated and revoked on that store). The harness (stubbed login
 * guard, anomaly detectors, audit sink, events, mail) is the one of
 * `identity-pools-auth.test.ts`.
 */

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
  const { and: andOp, eq: eqOp } = await import('drizzle-orm');
  return {
    ...actual,
    emailLookup: async (_db: unknown, email: string, poolId: string) => ({
      mode: 'exact',
      where: andOp(eqOp(u.email, email.trim().toLowerCase()), eqOp(u.poolId, poolId)),
    }),
  };
});
vi.mock('../../services/auth/auth-events', () => ({ emitAuthEvent: () => {} }));
vi.mock('../../modules/audit/logger', () => ({
  AuditLogger: class {
    write() {
      return Promise.resolve();
    }
  },
}));
vi.mock('../../services/auth/frontend-role', () => ({
  ensureSubscriberRole: async (_db: unknown, siteId: string) => `role_sub_${siteId}`,
}));
vi.mock('../../modules/account-filter/service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../modules/account-filter/service')>()),
  noteRequestMembers: async () => undefined,
}));
vi.mock('../../services/account-deletion', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/account-deletion')>()),
  // Its own tests cover the cross-site statements; here only the outcome matters.
  findDeletionBlockers: async () => [],
}));

const { authRouter } = await import('../auth');
const { withAuth } = await import('../../middleware/auth');
const { identityService } = await import('../../platform/identity');

const JWT_SECRET = 'test-secret-for-identity-service-0123456789';
const ENV = { JWT_SECRET, LUMIBASE_PUBLIC_URL: 'https://cms.example.test' };
const EMAIL = 'member@example.test';
const PASSWORD = 'Member-Correct-Horse-Battery-47';

let mini: MiniDb;
let cache: CacheProvider;

function withContext(siteId: string, app: Hono<AppEnv>): Hono<AppEnv> {
  app.use('*', async (c, next) => {
    const db = mini.db as Database;
    c.set('db', db);
    c.set('systemDb', db);
    c.set('siteId', siteId);
    c.set('requestId', 'req-1');
    c.set('runtime', { cache, rateLimiter: new MemoryRateLimiter() } as never);
    await next();
  });
  return app;
}

const post = (siteId: string, path: string, body: unknown) => {
  const app = withContext(siteId, new Hono<AppEnv>());
  app.route('/api/v1/auth', authRouter);
  return app.request(
    `/api/v1/auth/${path}`,
    { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) },
    ENV,
  );
};

/** `GET /auth/me` behind the real `withAuth`, with an access token. */
const me = (siteId: string, token: string) => {
  const app = withContext(siteId, new Hono<AppEnv>());
  app.use('/api/v1/auth/me', withAuth());
  app.route('/api/v1/auth', authRouter);
  return app.request('/api/v1/auth/me', { headers: { authorization: `Bearer ${token}` } }, ENV);
};

/** Run `fn` with the identity service of `siteId`, as a host route would. */
async function host<T>(siteId: string, fn: (s: IdentityService) => Promise<T>): Promise<T> {
  let out = { error: new Error('host route did not run') } as { value: T } | { error: unknown };
  const app = withContext(siteId, new Hono<AppEnv>());
  app.get('/', async (c) => {
    try {
      out = { value: await fn(identityService(c, { actorEmail: 'operator@example.test' })) };
    } catch (error) {
      out = { error };
    }
    return c.json({});
  });
  await app.request('/', {}, ENV);
  if ('error' in out) throw out.error;
  return out.value;
}

type Body = { data?: { token?: string; refreshToken?: string }; errors?: { code: string }[] };
const json = async (res: Response) => (await res.json()) as Body;

async function provision(): Promise<string> {
  const res = await host('site-home', (s) => s.users.provision({ email: EMAIL, password: PASSWORD, firstName: 'Mai' }));
  if (!res.ok) throw new Error(`provision failed: ${res.error.code}`);
  return res.data.id;
}

async function signIn(siteId = 'site-home') {
  return post(siteId, 'login', { email: EMAIL, password: PASSWORD });
}

beforeEach(() => {
  mini = createMiniDb();
  cache = new MemoryCacheProvider();
  mini.seed(identityPools, [
    { id: '__default__', name: 'Default', policy: {} },
    { id: 'pool_1', name: 'Members', policy: {} },
  ]);
  mini.seed(sites, [
    { id: 'site-home', organizationId: 'org', name: 'Home', endUserPoolId: 'pool_1' },
    // Same pool, but the account has no membership here.
    { id: 'site-sibling', organizationId: 'org', name: 'Sibling', endUserPoolId: 'pool_1' },
  ]);
  mini.seed(roles, [
    { id: 'role_sub_site-home', siteId: 'site-home', appAccess: false },
    { id: 'role_sub_site-sibling', siteId: 'site-sibling', appAccess: false },
  ]);
});

describe('identity service — account lifecycle on the auth surface', () => {
  it('provision → the account signs in on its home site with a frontend token', async () => {
    const id = await provision();
    expect(mini.rows(userSites)).toEqual([expect.objectContaining({ userId: id, siteId: 'site-home', roleId: 'role_sub_site-home' })]);

    const res = await signIn();
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(decodeJwt(body.data!.token!)).toMatchObject({ userId: id, aud: TOKEN_AUDIENCE.frontend });
    expect(body.data!.refreshToken).toEqual(expect.any(String));

    // The membership is what lets it in: a sibling site on the same pool refuses.
    expect((await signIn('site-sibling')).status).not.toBe(200);
  });

  it('deactivate → the next refresh is refused and sign-in fails; reactivate → sign-in works again', async () => {
    const id = await provision();
    const first = await json(await signIn());
    const refreshToken = first.data!.refreshToken!;

    // Renewal works while the account is active.
    const renewed = await post('site-home', 'refresh', { refreshToken });
    expect(renewed.status).toBe(200);
    const nextRefresh = (await json(renewed)).data!.refreshToken!;

    const disabled = await host('site-home', (s) => s.users.disable(id));
    expect(disabled).toMatchObject({ ok: true, data: { status: 'suspended' } });
    expect(mini.rows(refreshTokens).every((t) => t.revokedAt != null)).toBe(true);

    const refused = await post('site-home', 'refresh', { refreshToken: nextRefresh });
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect((await json(refused)).data?.token).toBeUndefined();
    expect((await signIn()).status).not.toBe(200);

    const enabled = await host('site-home', (s) => s.users.enable(id, { source: 'admin' }));
    expect(enabled).toMatchObject({ ok: true, data: { status: 'active' } });
    const again = await signIn();
    expect(again.status).toBe(200);
    // The new session carries the bumped generation, so tokens from before the
    // deactivation stay dead.
    expect(decodeJwt((await json(again)).data!.token!)).toMatchObject({ userId: id, tokenVersion: 1 });
  });

  it('disable → an access token issued before it is refused on the next request, not at expiry; enable does not revive it', async () => {
    const id = await provision();
    const token = (await json(await signIn())).data!.token!;
    expect((await me('site-home', token)).status).toBe(200);

    expect(await host('site-home', (s) => s.users.disable(id))).toMatchObject({ ok: true });
    // withAuth reads the account on every request: suspended, and the token's
    // generation is behind the bumped tokenVersion.
    expect((await me('site-home', token)).status).toBe(401);

    expect(await host('site-home', (s) => s.users.enable(id, { source: 'admin' }))).toMatchObject({ ok: true });
    expect((await me('site-home', token)).status).toBe(401);
  });

  it('revokeSessions → an issued access token is refused on the next request', async () => {
    const id = await provision();
    const token = (await json(await signIn())).data!.token!;
    expect((await me('site-home', token)).status).toBe(200);
    expect(await host('site-home', (s) => s.users.revokeSessions(id))).toMatchObject({ ok: true });
    expect((await me('site-home', token)).status).toBe(401);
  });

  it('revokeSessions → the refresh token is dead, the account can sign in again', async () => {
    const id = await provision();
    const refreshToken = (await json(await signIn())).data!.refreshToken!;
    expect(await host('site-home', (s) => s.users.revokeSessions(id))).toMatchObject({ ok: true });
    expect((await post('site-home', 'refresh', { refreshToken })).status).toBeGreaterThanOrEqual(400);
    expect((await signIn()).status).toBe(200);
  });

  it('delete → sign-in fails for good; hardDelete → the account row is gone', async () => {
    const id = await provision();
    expect(await host('site-home', (s) => s.users.delete(id))).toMatchObject({ ok: true });
    expect((await signIn()).status).not.toBe(200);
    expect(await host('site-home', (s) => s.users.enable(id, { source: 'admin' }))).toMatchObject({ ok: false, error: { code: 'ACCOUNT_DELETED' } });

    expect(await host('site-home', (s) => s.users.hardDelete(id))).toEqual({ ok: true, data: { userId: id, removed: true } });
    expect(mini.rows(users).find((u) => u.id === id)).toBeUndefined();
    expect(await host('site-home', (s) => s.users.get(id))).toBeNull();
  });

  it('hardDelete of an active account removes it in one step', async () => {
    const id = await provision();
    expect(await host('site-home', (s) => s.users.hardDelete(id))).toMatchObject({ ok: true });
    expect(mini.rows(users)).toHaveLength(0);
    expect((await signIn()).status).not.toBe(200);
    // The address is free again in the pool.
    expect(await provision()).not.toBe(id);
  });
});
