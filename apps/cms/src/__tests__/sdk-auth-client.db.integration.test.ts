import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { settings, sites, users, type Database } from '@lumibase/database';
import {
  createAuthClient,
  memoryStorage,
  verifyAccessToken,
  AuthError,
  type AuthClient,
} from '@lumibase/sdk';

import { STANDARD_LOCKOUT_POLICY } from '../modules/setup/policy-codec';
import { signVerificationToken } from '../services/auth/email-verification';
import { base32Decode } from '../services/auth/totp';
import { connectDbIntegration, hasDbIntegrationUrl } from './helpers/db-harness';

/**
 * `@lumibase/sdk`'s auth client against the real CMS (#1248): the default Hono
 * `app` with every middleware layer, a real Postgres, and ES256 session
 * signing so the JWKS path is the real one too.
 *
 *   sign-up → verify email → sign in → refresh (rotation) → sign out
 *   TOTP: enrol → confirm → sign out → sign in → mfa_required → verify
 *
 * Only the email inbox is simulated: the verification token is signed the way
 * the email link's token is (`signVerificationToken`).
 *
 * Needs `DATABASE_URL` (skips without it) and Redis at `REDIS_URL` (the Docker
 * runtime's cache holds TOTP setup and MFA challenges) — CI provides both.
 */

const CMS = 'http://cms.sdk-auth.test';
const JWT_SECRET = 'sdk-auth-client-integration-only';
const ADMIN = { email: 'sdk-auth-admin@example.test', password: 'Sdk-Auth-Admin-Pass-1!' };
const MEMBER = { email: 'sdk-auth-member@example.test', password: 'Sdk-Auth-Member-Pass-1!' };

// ES256 signing key, set before the app (and its runtime) is imported.
const pair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as CryptoKeyPair;
const privateJwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
const ENV_OVERRIDES: Record<string, string> = {
  LUMIBASE_RUNTIME: 'docker',
  LUMIBASE_ENV: 'development',
  JWT_SECRET,
  LUMIBASE_PUBLIC_URL: CMS,
  TOKEN_SIGNING_KEY_sdkit: JSON.stringify({ kty: 'EC', crv: 'P-256', x: privateJwk.x, y: privateJwk.y, d: privateJwk.d }),
  TOKEN_SIGNING_ACTIVE_KEY_ID: 'sdkit',
  ENCRYPTION_KEY: 'c2RrLWF1dGgtY2xpZW50LWludGVncmF0aW9uLWtleSE=', // 32 bytes, base64
};
const SAVED_ENV = Object.fromEntries(Object.keys(ENV_OVERRIDES).map((k) => [k, process.env[k]]));
// Only touch the process env (and boot the app) when the suite will run.
if (hasDbIntegrationUrl) Object.assign(process.env, ENV_OVERRIDES);
const app = hasDbIntegrationUrl ? (await import('../index')).default : null;
const { SetupService } = await import('../modules/setup/service');
const ENV = { ...process.env, ...ENV_OVERRIDES } as unknown as Record<string, unknown>;

// A client address of its own per run (documentation range): the auth rate
// limits live in Redis and outlast a run, so a rerun within the hour would
// otherwise start out throttled.
const hex = () => Math.floor(Math.random() * 0xffff).toString(16);
const CLIENT_IP = `2001:db8::${hex()}:${hex()}:${hex()}`;

/** The SDK's fetch, served in-process by the real app. */
const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const request = new Request(input instanceof Request ? input : new Request(input, init));
  request.headers.set('cf-connecting-ip', CLIENT_IP);
  return app!.request(request, undefined, ENV);
}) as typeof fetch;

/** RFC 6238 code, so the test can act as the authenticator app. */
async function totp(secret: string, atMs = Date.now()): Promise<string> {
  const counter = Math.floor(atMs / 30_000);
  const buf = new ArrayBuffer(8);
  new DataView(buf).setUint32(0, Math.floor(counter / 0x100000000));
  new DataView(buf).setUint32(4, counter >>> 0);
  const key = await crypto.subtle.importKey('raw', Uint8Array.from(base32Decode(secret)), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, buf));
  const o = mac[mac.length - 1]! & 0x0f;
  const bin = ((mac[o]! & 0x7f) << 24) | (mac[o + 1]! << 16) | (mac[o + 2]! << 8) | mac[o + 3]!;
  return (bin % 1_000_000).toString().padStart(6, '0');
}

describe.skipIf(!hasDbIntegrationUrl)('SDK auth client against the real CMS (PostgreSQL)', () => {
  let db: Database;
  let siteId: string;
  let auth: AuthClient;

  const reset = async () => {
    await db.execute(
      sql`TRUNCATE TABLE lumibase_login_attempts, lumibase_login_baselines, lumibase_audit_log, lumibase_refresh_tokens, lumibase_system_state, lumibase_settings, lumibase_user_sites, lumibase_sites, lumibase_users RESTART IDENTITY CASCADE`,
    );
  };

  beforeAll(async () => {
    db = await connectDbIntegration('sdk-auth-client');
    await reset();
    const outcome = await new SetupService({ db, requireSetupToken: false, smtpAvailable: false, encryptionAvailable: true }).complete(
      {
        account: { email: ADMIN.email, password: ADMIN.password, firstName: 'Ada', lastName: 'Admin' },
        adminPath: '/lumi-sdk-auth-7f3c',
        policy: { ...STANDARD_LOCKOUT_POLICY, notifyChannels: [...STANDARD_LOCKOUT_POLICY.notifyChannels] },
      },
      { requestId: 'req-sdk-auth', ip: '127.0.0.1', userAgent: 'vitest' },
    );
    if (!outcome.ok) throw new Error('setup failed');
    siteId = (await db.select({ id: sites.id }).from(sites).limit(1))[0]!.id;
    // End-user second factors are opt-in per site.
    await db.insert(settings).values({ siteId, key: 'auth.frontendMfa', value: { mode: 'optional' } });
    auth = createAuthClient({ url: CMS, siteId, fetcher, storage: memoryStorage(), crossTab: false, autoRefresh: false });
  });

  afterAll(async () => {
    auth?.close();
    if (db) await reset();
    // Do not leak the ES256 key or the dev runtime into suites that share this worker.
    for (const [k, v] of Object.entries(SAVED_ENV)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('sign-up → verify email → sign in → refresh → sign out', async () => {
    await expect(auth.signUp({ email: MEMBER.email, password: MEMBER.password, firstName: 'Mo' })).resolves.toMatchObject({
      status: 'pending_verification',
    });
    // Unverified accounts cannot sign in yet.
    await expect(auth.signIn.password(MEMBER)).rejects.toBeInstanceOf(AuthError);

    const [member] = await db.select({ id: users.id }).from(users).where(eq(users.email, MEMBER.email));
    const token = await signVerificationToken({ userId: member!.id, siteId }, JWT_SECRET);
    await expect(auth.email.verify({ token })).resolves.toMatchObject({ status: 'verified' });

    await expect(auth.signIn.password({ email: MEMBER.email, password: 'wrong-password' })).rejects.toMatchObject({
      code: 'INVALID_CREDENTIALS',
      status: 401,
    });
    const result = await auth.signIn.password(MEMBER);
    expect(result.status).toBe('signed_in');
    const first = auth.getState().session!;
    expect(first.user?.email).toBe(MEMBER.email);
    await expect(auth.getUser()).resolves.toMatchObject({ email: MEMBER.email, isFrontendUser: true, siteId });

    // The access token verifies against the CMS's own JWKS.
    const jwks = await fetcher(`${CMS}/.well-known/jwks.json`);
    expect(jwks.status).toBe(200);
    const claims = await verifyAccessToken(first.accessToken, {
      issuer: CMS,
      audience: 'frontend',
      jwksUrl: `${CMS}/.well-known/jwks.json`,
      fetcher,
    });
    expect(claims).toMatchObject({ userId: member!.id, siteId });

    // Refresh rotates: the old refresh token is dead afterwards.
    const second = await auth.refreshSession();
    expect(second!.refreshToken).not.toBe(first.refreshToken);
    await expect(auth.getUser()).resolves.toMatchObject({ email: MEMBER.email });

    await auth.signOut();
    expect(auth.getState().status).toBe('signed_out');
    const stale = await fetcher(`${CMS}/api/v1/auth/me`, {
      headers: { authorization: `Bearer ${second!.accessToken}`, 'x-lumi-site': siteId },
    });
    expect(stale.status).toBe(401);
    const reused = await fetcher(`${CMS}/api/v1/auth/refresh`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-lumi-site': siteId },
      body: JSON.stringify({ refreshToken: second!.refreshToken }),
    });
    expect(reused.status).toBe(401);
  });

  it('TOTP: enrol, confirm, then sign in with a second factor', async () => {
    const signedIn = await auth.signIn.password(MEMBER);
    expect(signedIn.status).toBe('signed_in');

    await expect(auth.mfa.totp.enroll({ password: 'wrong-password' })).rejects.toMatchObject({ code: 'INVALID_CREDENTIALS' });
    const { secret, otpauthUrl } = await auth.mfa.totp.enroll({ password: MEMBER.password });
    expect(otpauthUrl).toMatch(/^otpauth:\/\/totp\//);
    // One code for both uses below: computed twice, it changes when the test
    // crosses a 30-second boundary, and the replay is then a valid new code.
    const enrolmentCode = await totp(secret);
    const { recoveryCodes } = await auth.mfa.totp.confirm({ secret, code: enrolmentCode });
    expect(recoveryCodes.length).toBeGreaterThan(0);
    await expect(auth.mfa.totp.status()).resolves.toMatchObject({ enabled: true });
    await auth.signOut();

    const challenge = await auth.signIn.password(MEMBER);
    if (challenge.status !== 'mfa_required') throw new Error('expected a second-factor challenge');
    expect(challenge.challenge.methods).toContain('totp');
    await expect(
      auth.mfa.verifyTotp({ challengeToken: challenge.challenge.challengeToken, code: '000000' }),
    ).rejects.toMatchObject({ code: 'INVALID_CODE' });
    // A wrong code leaves the challenge usable (#1250); the enrolment code's
    // time step is spent (replay protection), so it is refused on its own.
    await expect(
      auth.mfa.verifyTotp({ challengeToken: challenge.challenge.challengeToken, code: enrolmentCode }),
    ).rejects.toMatchObject({ code: 'INVALID_CODE' });
    // The next time step signs in on the same challenge, which a right answer spends.
    const session = await auth.mfa.verifyTotp({
      challengeToken: challenge.challenge.challengeToken,
      code: await totp(secret, Date.now() + 30_000),
    });
    expect(session.accessToken).toBeTruthy();
    await expect(auth.getUser()).resolves.toMatchObject({ email: MEMBER.email });

    // And a recovery code works as the second factor too.
    await auth.signOut();
    const again = await auth.signIn.password(MEMBER);
    if (again.status !== 'mfa_required') throw new Error('expected a second-factor challenge');
    await auth.mfa.verifyRecoveryCode({ challengeToken: again.challenge.challengeToken, recoveryCode: recoveryCodes[0]! });
    expect(auth.getState().status).toBe('signed_in');
    await auth.signOut();
  });
});
