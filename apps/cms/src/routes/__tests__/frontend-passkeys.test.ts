import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { decodeJwt } from 'jose';
import { MemoryCacheProvider, type CacheProvider } from '@lumibase/runtime';
import { roles, settings, userPasskeys, userSites, users, type Database } from '@lumibase/database';
import type { AuthenticationResponseJSON } from '@simplewebauthn/server';
import type { AppEnv, AuthPrincipal } from '../../env';
import { createMiniDb, type MiniDb } from '../../test-utils/mini-drizzle-db';
import { hashPassword } from '../../services/auth/password';
import { signMfaChallengeToken } from '../../services/auth/mfa-challenge';
import { TOKEN_AUDIENCE } from '../../services/auth/token-audience';

/**
 * #145 — passkeys in the frontend realm: per-site relying party, passkeys
 * bound to the site that registered them, and never a Studio token from a
 * frontend passkey. Same harness as `passkeys.test.ts` (real options, ceremony
 * cache and JWTs; the authenticator signature check is stubbed), so every
 * refusal below comes from the realm/site/RP binding, not the signature.
 *
 * Sites A and B deliberately share one RP ID (`example.com`) with the Studio,
 * so a refusal cannot be explained by an RP ID mismatch alone.
 */

const stub = vi.hoisted(() => ({
  verifyRegistrationResponse: vi.fn(),
  verifyAuthenticationResponse: vi.fn(),
  recordLoginSuccess: vi.fn(),
  issueRefreshToken: vi.fn(),
}));

vi.mock('@simplewebauthn/server', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@simplewebauthn/server')>();
  return {
    ...actual,
    verifyRegistrationResponse: stub.verifyRegistrationResponse,
    verifyAuthenticationResponse: stub.verifyAuthenticationResponse,
  };
});
vi.mock('../../modules/login-guard/hooks', () => ({ recordLoginSuccess: stub.recordLoginSuccess }));
vi.mock('../../services/auth/refresh-token', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/auth/refresh-token')>();
  return {
    ...actual,
    issueRefreshToken: async (...args: unknown[]) => {
      stub.issueRefreshToken(...args);
      return { token: 'refresh-token', expiresAt: new Date(Date.now() + 60_000) };
    },
    revokeOtherSessions: async () => 0,
    stepUpSessionFamily: async () => null,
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

const { passkeyAuthRouter, passkeyMeRouter } = await import('../passkeys');

const JWT_SECRET = 'test-secret-for-frontend-passkeys-0123';
const STUDIO = 'https://studio.example.com';
const SHOP_A = 'https://a.example.com';
const SHOP_B = 'https://b.example.com';
const ENV = { JWT_SECRET, WEBAUTHN_ORIGINS: STUDIO, WEBAUTHN_RP_ID: 'example.com', LUMIBASE_ENV: 'production' };
const PASSWORD = 'Correct-Horse-9';

let mini: MiniDb;
let cache: CacheProvider;

function buildApp(siteId: string, auth?: Partial<AuthPrincipal>): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    c.set('db', mini.db as Database);
    c.set('systemDb', mini.db as Database);
    c.set('siteId', siteId);
    c.set('requestId', 'req-1');
    c.set('runtime', { cache } as never);
    if (auth) c.set('auth', { roles: ['member'], raw: {}, ...auth } as never);
    await next();
  });
  app.route('/api/v1/auth', passkeyAuthRouter);
  app.route('/api/v1/me', passkeyMeRouter);
  return app;
}

const post = (app: Hono<AppEnv>, path: string, body: unknown, origin = SHOP_A) =>
  app.request(
    path,
    { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify(body) },
    ENV,
  );

const assertion = (id: string): AuthenticationResponseJSON => ({
  id,
  rawId: id,
  type: 'public-key',
  response: { clientDataJSON: 'x', authenticatorData: 'y', signature: 'z' },
  clientExtensionResults: {},
});

const verified = (newCounter: number) => ({
  verified: true,
  authenticationInfo: {
    credentialID: 'x',
    newCounter,
    userVerified: true,
    credentialDeviceType: 'multiDevice',
    credentialBackedUp: true,
    origin: SHOP_A,
    rpID: 'example.com',
  },
});

type Body = { data?: { ceremonyId: string; token?: string; options?: { rpId?: string; rp?: { id: string }; allowCredentials?: { id: string }[] } }; errors?: { code: string }[] };

async function passwordless(app: Hono<AppEnv>, credentialId: string, realm?: 'frontend', origin = SHOP_A) {
  const opts = await post(app, '/api/v1/auth/passkey/options', realm ? { realm } : {}, origin);
  const optsBody = await opts.json() as Body;
  if (opts.status !== 200) return { status: opts.status, body: optsBody };
  const res = await post(app, '/api/v1/auth/passkey/verify', { ceremonyId: optsBody.data!.ceremonyId, response: assertion(credentialId) }, origin);
  return { status: res.status, body: await res.json() as Body };
}

beforeEach(async () => {
  stub.verifyAuthenticationResponse.mockReset();
  stub.verifyRegistrationResponse.mockReset();
  stub.recordLoginSuccess.mockReset();
  stub.issueRefreshToken.mockReset();
  stub.verifyAuthenticationResponse.mockResolvedValue(verified(10));
  mini = createMiniDb();
  cache = new MemoryCacheProvider();
  mini.seed(users, [
    { id: 'usr_sub', email: 'sub@example.test', status: 'active', tfa: {}, tokenVersion: 0, isBootstrap: false, passwordHash: await hashPassword(PASSWORD) },
    { id: 'usr_staff', email: 'staff@example.test', status: 'active', tfa: {}, tokenVersion: 0, isBootstrap: false },
  ]);
  mini.seed(roles, [
    { id: 'role_sub_a', siteId: 'site-a', appAccess: false },
    { id: 'role_sub_b', siteId: 'site-b', appAccess: false },
    { id: 'role_editor_a', siteId: 'site-a', appAccess: true },
  ]);
  mini.seed(userSites, [
    { userId: 'usr_sub', siteId: 'site-a', roleId: 'role_sub_a' },
    { userId: 'usr_sub', siteId: 'site-b', roleId: 'role_sub_b' },
    { userId: 'usr_staff', siteId: 'site-a', roleId: 'role_editor_a' },
  ]);
  mini.seed(settings, [
    { siteId: 'site-a', key: 'auth.frontendMfa', value: { mode: 'optional', passkeys: true, origins: [SHOP_A], rpId: 'example.com' } },
    { siteId: 'site-b', key: 'auth.frontendMfa', value: { mode: 'optional', passkeys: true, origins: [SHOP_B], rpId: 'example.com' } },
  ]);
  mini.seed(userPasskeys, [
    // usr_sub registered this one on site A's frontend.
    { userId: 'usr_sub', credentialId: 'sub-a-cred', publicKey: 'AQID', counter: 1, name: 'Phone', rpId: 'example.com', siteId: 'site-a' },
    // A frontend passkey on site A held by an account with Studio access there.
    { userId: 'usr_staff', credentialId: 'staff-front-cred', publicKey: 'AQID', counter: 1, name: 'Phone', rpId: 'example.com', siteId: 'site-a' },
    // A staff (Studio) passkey.
    { userId: 'usr_staff', credentialId: 'staff-cred', publicKey: 'AQID', counter: 1, name: 'Mac', rpId: 'example.com', siteId: null },
  ]);
});

describe('frontend passwordless passkey', () => {
  it('signs a member in to site A with a frontend session', async () => {
    const { status, body } = await passwordless(buildApp('site-a'), 'sub-a-cred', 'frontend');
    expect(status).toBe(200);
    const claims = decodeJwt(body.data!.token!);
    expect(claims).toMatchObject({ aud: TOKEN_AUDIENCE.frontend, userId: 'usr_sub', siteId: 'site-a', roles: ['role_sub_a'], amr: ['webauthn'] });
    // The ceremony ran on the site's RP and the site's origins.
    expect(stub.verifyAuthenticationResponse.mock.calls[0]![0]).toMatchObject({ expectedRPID: 'example.com', expectedOrigin: [SHOP_A] });
  });

  it('a site-A passkey is refused on site B (same RP ID, same user, member of both)', async () => {
    const { status, body } = await passwordless(buildApp('site-b'), 'sub-a-cred', 'frontend', SHOP_B);
    expect(status).toBe(401);
    expect(body.errors![0]!.code).toBe('INVALID_PASSKEY');
    expect(stub.verifyAuthenticationResponse).not.toHaveBeenCalled();
  });

  it('a frontend passkey never yields a Studio token', async () => {
    // Studio ceremony: the frontend credential is not a staff passkey.
    const studio = await passwordless(buildApp('site-a'), 'staff-front-cred', undefined, STUDIO);
    expect(studio.status).toBe(401);
    // Frontend ceremony for an account with Studio access: refused, not upgraded.
    const front = await passwordless(buildApp('site-a'), 'staff-front-cred', 'frontend');
    expect(front.status).toBe(403);
    expect(front.body.errors![0]!.code).toBe('PASSKEY_REALM_MISMATCH');
    expect(stub.issueRefreshToken).not.toHaveBeenCalled();
  });

  it('a staff passkey does not answer a frontend ceremony', async () => {
    const { status } = await passwordless(buildApp('site-a'), 'staff-cred', 'frontend');
    expect(status).toBe(401);
  });

  it('Studio passwordless is unchanged for a staff passkey', async () => {
    const { status, body } = await passwordless(buildApp('site-a'), 'staff-cred', undefined, STUDIO);
    expect(status).toBe(200);
    expect(decodeJwt(body.data!.token!).aud).toBe(TOKEN_AUDIENCE.studio);
  });

  it('refuses the frontend realm when the site keeps passkeys off', async () => {
    mini.rows(settings).find((r) => r.siteId === 'site-a')!.value = { mode: 'optional' };
    const { status, body } = await passwordless(buildApp('site-a'), 'sub-a-cred', 'frontend');
    expect(status).toBe(403);
    expect(body.errors![0]!.code).toBe('PASSKEY_NOT_ENABLED');
  });
});

describe('frontend passkey as second factor', () => {
  const challenge = async (siteId: string, loginAudience: string) =>
    (await signMfaChallengeToken({ userId: 'usr_sub', siteId, loginAudience }, JWT_SECRET)).token;

  it('runs on the site RP, offers only this site’s passkeys, and mints a frontend session', async () => {
    const app = buildApp('site-a');
    const challengeToken = await challenge('site-a', TOKEN_AUDIENCE.frontend);
    const opts = await post(app, '/api/v1/auth/passkey/options', { challengeToken });
    expect(opts.status).toBe(200);
    const { data } = await opts.json() as Body;
    expect(data!.options!.rpId).toBe('example.com');
    expect(data!.options!.allowCredentials!.map((c) => c.id)).toEqual(['sub-a-cred']);
    const res = await post(app, '/api/v1/auth/passkey/verify', { challengeToken, ceremonyId: data!.ceremonyId, response: assertion('sub-a-cred') });
    expect(res.status).toBe(200);
    expect(decodeJwt((await res.json() as Body).data!.token!)).toMatchObject({ aud: TOKEN_AUDIENCE.frontend, amr: ['pwd', 'webauthn'], tfaVerified: true });
  });

  it('a site-B challenge has no passkey to offer for a site-A-only user', async () => {
    const res = await post(buildApp('site-b'), '/api/v1/auth/passkey/options', { challengeToken: await challenge('site-b', TOKEN_AUDIENCE.frontend) }, SHOP_B);
    expect(res.status).toBe(409);
    expect((await res.json() as Body).errors![0]!.code).toBe('NO_PASSKEY');
  });
});

describe('frontend passkey registration', () => {
  const frontendUser = { userId: 'usr_sub', email: 'sub@example.test', raw: { sid: 'fam-1', aud: TOKEN_AUDIENCE.frontend } };

  it('registers against the site RP and binds the passkey to the site', async () => {
    const app = buildApp('site-b', frontendUser);
    const opts = await post(app, '/api/v1/me/passkeys/registration-options', { password: PASSWORD }, SHOP_B);
    expect(opts.status).toBe(200);
    const { data } = await opts.json() as Body;
    expect(data!.options!.rp!.id).toBe('example.com');
    stub.verifyRegistrationResponse.mockResolvedValue({
      verified: true,
      registrationInfo: {
        aaguid: '00000000-0000-0000-0000-000000000000',
        credential: { id: 'new-b-cred', publicKey: new Uint8Array([1]), counter: 0, transports: ['internal'] },
        credentialDeviceType: 'multiDevice',
        credentialBackedUp: true,
      },
    });
    const res = await post(app, '/api/v1/me/passkeys', {
      ceremonyId: data!.ceremonyId,
      response: { id: 'new-b-cred', rawId: 'new-b-cred', type: 'public-key', response: { clientDataJSON: 'a', attestationObject: 'b' } },
    }, SHOP_B);
    expect(res.status).toBe(201);
    expect(stub.verifyRegistrationResponse.mock.calls[0]![0]).toMatchObject({ expectedOrigin: [SHOP_B], expectedRPID: 'example.com' });
    expect(mini.rows(userPasskeys).find((p) => p.credentialId === 'new-b-cred')).toMatchObject({ siteId: 'site-b', rpId: 'example.com' });
  });

  it('with frontend MFA off, a frontend session registers as before (instance RP, no site)', async () => {
    mini.rows(settings).splice(0, mini.rows(settings).length);
    const app = buildApp('site-a', frontendUser);
    const opts = await post(app, '/api/v1/me/passkeys/registration-options', { password: PASSWORD }, STUDIO);
    expect(opts.status).toBe(200);
    const { data } = await opts.json() as Body;
    expect(data!.options!.rp!.id).toBe('example.com');
  });
});
