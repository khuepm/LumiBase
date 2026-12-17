import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { decodeJwt } from 'jose';
import {
  EnvKeyProvider,
  MemoryCacheProvider,
  MemoryRateLimiter,
  type CacheProvider,
  type RateLimiterProvider,
} from '@lumibase/runtime';
import { createDockerRuntime } from '@lumibase/runtime/docker';
import { settings, sites, userIdentities, userSites, users, type Database } from '@lumibase/database';
import type { AppEnv } from '../../../env';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../../__tests__/helpers/db-harness';
import { ensureSubscriberRole } from '../../../services/auth/frontend-role';
import { verifyTotpCode } from '../../../services/auth/totp';
import { beginTotpSetup, confirmTotpSetup } from '../../mfa/totp-service';
import type { ProviderRuntimeConfig, SocialProvider } from '../providers';
import { depsWith, json, makeIdp, mockFetch } from './fixtures';

/**
 * A social sign-in must not bypass an enrolled second factor.
 *
 * Real Postgres (accounts, identities, TOTP credentials, refresh families) and
 * — when `REDIS_URL` is set, as in CI — the Redis cache and rate limiter the
 * Docker runtime uses. Provider endpoints are offline doubles (`fixtures.ts`):
 * no test reaches the network.
 */

const SITE = 'site_social_mfa_it';
const DOMAIN = 'social-mfa-it.test';
const APP_CB = 'https://app.social-mfa-it.test/auth/callback';
const JWT_SECRET = 'social-mfa-it-secret-not-a-real-one-0123456789';
const keys = new EnvKeyProvider(new Map([['v0', Buffer.alloc(32, 9).toString('base64')]]), 'v0');

const h = vi.hoisted(() => ({
  runtime: new Map<string, { config: ProviderRuntimeConfig; allowedRedirectUris: string[] }>(),
  mailed: [] as Array<{ email: string; code: string }>,
}));

// Capture the emailed code instead of sending it.
vi.mock('../../email/login-code', () => ({
  sendLoginCodeEmail: async (input: { email: string; code: string }) => {
    h.mailed.push({ email: input.email, code: input.code });
  },
  sendLoginLinkEmail: async () => undefined,
}));

// Provider configuration is not under test here (it has its own suite); the
// identity store, factors, challenge and session are all real.
vi.mock('../config-service', () => ({
  SocialProviderConfigService: class {
    async runtime(p: SocialProvider) {
      return h.runtime.get(p) ?? null;
    }
    async enabledProviders() {
      return [...h.runtime.keys()];
    }
  },
}));

const { socialAuthRouter, socialIdentitiesRouter } = await import('../routes');
const { tfaAuthRouter } = await import('../../../routes/tfa');
const { frontendOtpAuthRouter } = await import('../../../routes/frontend-otp');
const { signMfaChallengeToken } = await import('../../../services/auth/mfa-challenge');
const { beginPasskeyAuthentication } = await import('../../mfa/passkey-service');
const { providerDeps } = await import('../deps');
const { s256, randomToken } = await import('../pkce');

const at = (name: string) => `${name}@${DOMAIN}`;

/** The code an authenticator shows now (RFC 6238, SHA-1, 30 s, 6 digits). */
async function codeFor(secret: string, stepOffset = 0): Promise<string> {
  const { createHmac } = await import('node:crypto');
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bits = [...secret].map((ch) => alphabet.indexOf(ch).toString(2).padStart(5, '0')).join('');
  const key = Buffer.from(bits.match(/.{8}/g)!.map((b) => parseInt(b, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000) + stepOffset));
  const mac = createHmac('sha1', key).update(counter).digest();
  const offset = mac[19]! & 15;
  const code = String((mac.readUInt32BE(offset) & 0x7fffffff) % 1e6).padStart(6, '0');
  expect((await verifyTotpCode(secret, code)).valid).toBe(true);
  return code;
}

describe.skipIf(!hasDbIntegrationUrl)('social sign-in × second factor — DB integration', () => {
  let db: Database;
  let cache: CacheProvider;
  let rateLimiter: RateLimiterProvider;
  let idp: Awaited<ReturnType<typeof makeIdp>>;
  let nonce = '';
  let claims: Record<string, unknown> = {};

  function buildApp(auth?: { userId: string; email: string; aud?: string }) {
    const app = new Hono<AppEnv>();
    app.use('*', async (c, next) => {
      c.env = { JWT_SECRET } as never;
      c.set('db', db);
      c.set('siteId', SITE);
      c.set('runtime', { cache, rateLimiter, keys } as never);
      if (auth) {
        c.set('auth', {
          userId: auth.userId,
          email: auth.email,
          roles: ['role_subscriber'],
          raw: { aud: auth.aud ?? 'frontend', siteId: SITE },
        } as never);
      }
      await next();
    });
    app.route('/api/v1/auth/social', socialAuthRouter);
    app.route('/api/v1/auth', tfaAuthRouter);
    app.route('/api/v1/auth', frontendOtpAuthRouter);
    app.route('/api/v1/me/identities', socialIdentitiesRouter);
    return app;
  }

  const post = (app: Hono<AppEnv>, path: string, body: unknown) =>
    app.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

  /** start → provider → callback; returns the one-time code + the client verifier. */
  async function providerRoundTrip(app: Hono<AppEnv>, startPath: string, startBody: Record<string, unknown> = {}) {
    const verifier = randomToken(48);
    const res = await post(app, startPath, {
      redirectUri: APP_CB,
      codeChallenge: await s256(verifier),
      ...startBody,
    });
    const body = (await res.json()) as { data?: { authorizationUrl: string }; errors?: Array<{ code: string }> };
    if (!body.data) return { res, body, verifier, code: '' };
    const url = new URL(body.data.authorizationUrl);
    nonce = url.searchParams.get('nonce') ?? '';
    const back = await app.request(
      `/api/v1/auth/social/callback/${SITE}/google?code=provider-code&state=${url.searchParams.get('state')}`,
    );
    expect(back.status).toBe(303);
    const loc = new URL(back.headers.get('location')!);
    expect(loc.searchParams.get('error')).toBeNull();
    return { res, body, verifier, code: loc.searchParams.get('code')! };
  }

  async function signIn(app = buildApp()) {
    const { code, verifier } = await providerRoundTrip(app, '/api/v1/auth/social/google/start');
    return post(app, '/api/v1/auth/social/exchange', { code, codeVerifier: verifier });
  }

  async function account(name: string, opts: { totp?: boolean } = {}) {
    const [user] = await db.insert(users).values({ email: at(name), status: 'active' }).returning();
    await db.insert(userSites).values({ userId: user!.id, siteId: SITE, roleId: await ensureSubscriberRole(db, SITE) });
    let secret: string | null = null;
    if (opts.totp) {
      const begun = await beginTotpSetup(db, cache, keys, user!.id, user!.email, 'LumiBase');
      secret = begun.secret;
      // Enroll one step back, so the code the test signs in with is a fresh one.
      await confirmTotpSetup(db, cache, keys, user!.id, secret, await codeFor(secret, -1));
    }
    return { user: user!, secret };
  }

  async function linkGoogle(userId: string, subject: string) {
    await db.insert(userIdentities).values({ userId, issuer: 'https://accounts.google.com', subject, emailAtLink: null });
  }

  async function cleanup() {
    await db.execute(sql`DELETE FROM lumibase_users WHERE lower(email) LIKE ${`%@${DOMAIN}`}`);
    await db.delete(settings).where(eq(settings.siteId, SITE)).catch(() => undefined);
    await db.execute(sql`DELETE FROM lumibase_audit_log WHERE site_id = ${SITE}`).catch(() => undefined);
    await db.delete(userSites).where(eq(userSites.siteId, SITE));
    await db.delete(sites).where(eq(sites.id, SITE));
  }

  beforeAll(async () => {
    db = await connectDbIntegration('social-mfa');
    const redisUrl = process.env.REDIS_URL?.trim();
    if (redisUrl) {
      const docker = createDockerRuntime({ REDIS_URL: redisUrl });
      cache = docker.cache;
      rateLimiter = docker.rateLimiter;
    } else {
      cache = new MemoryCacheProvider();
      rateLimiter = new MemoryRateLimiter();
    }
  });

  afterAll(async () => {
    if (db) await cleanup();
  });

  beforeEach(async () => {
    await cleanup();
    await db.insert(sites).values({
      organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`,
      id: SITE,
      name: 'Social MFA IT',
    });
    h.runtime.clear();
    h.mailed.length = 0;
    h.runtime.set('google', {
      config: { provider: 'google', clientId: 'g-client', clientSecret: 'g-secret' },
      allowedRedirectUris: [APP_CB],
    });
    idp = await makeIdp();
    claims = {};
    const { fetch } = mockFetch((url) =>
      url === 'https://oauth2.googleapis.com/token'
        ? idp
            .sign({ nonce, email_verified: true, ...claims }, { iss: 'https://accounts.google.com', aud: 'g-client' })
            .then((id_token) => json({ id_token }))
        : undefined,
    );
    providerDeps.current = depsWith(fetch, idp.jwks);
  });

  type Body = { data?: Record<string, unknown>; errors?: Array<{ code: string }> };

  it('a linked account with TOTP gets the password flow’s MFA challenge, not a session', async () => {
    const { user, secret } = await account('totp-linked', { totp: true });
    await linkGoogle(user.id, 'g-totp-linked');
    claims = { sub: 'g-totp-linked', email: at('totp-linked') };

    const app = buildApp();
    const res = await signIn(app);
    const body = (await res.json()) as Body;
    expect(res.status).toBe(200);
    expect(body.data).not.toHaveProperty('token');
    expect(body.data).not.toHaveProperty('refreshToken');
    expect(res.headers.get('set-cookie') ?? '').not.toContain('lumibase_refresh');
    expect(body.data).toMatchObject({ status: 'mfa_required', expiresIn: 300, methods: ['totp'] });
    expect(Object.keys(body.data!).sort()).toEqual(['challengeToken', 'expiresIn', 'methods', 'status']);

    // The second factor completes it, and the session records both factors.
    const verified = await post(app, '/api/v1/auth/verify-totp', {
      challengeToken: body.data!.challengeToken,
      code: await codeFor(secret!),
    });
    const session = (await verified.json()) as Body;
    expect(verified.status).toBe(200);
    const jwt = decodeJwt(session.data!.token as string);
    expect(jwt.amr).toEqual(['fed', 'totp']);
    expect(jwt.tfaVerified).toBe(true);
    expect(jwt.aud).toBe('frontend');

    // The challenge is single-use, like the password one.
    const replay = await post(app, '/api/v1/auth/verify-totp', {
      challengeToken: body.data!.challengeToken,
      code: await codeFor(secret!),
    });
    expect(replay.status).toBe(401);
  });

  it('a wrong code issues nothing', async () => {
    const { user } = await account('totp-wrong', { totp: true });
    await linkGoogle(user.id, 'g-totp-wrong');
    claims = { sub: 'g-totp-wrong', email: at('totp-wrong') };
    const app = buildApp();
    const body = (await (await signIn(app)).json()) as Body;
    const res = await post(app, '/api/v1/auth/verify-totp', { challengeToken: body.data!.challengeToken, code: '000000' });
    expect(res.status).toBe(401);
    expect(((await res.json()) as Body).errors![0]!.code).toBe('INVALID_CODE');
  });

  it('auto-link to an account with TOTP waits for the factor before linking anything', async () => {
    const { user, secret } = await account('totp-autolink', { totp: true });
    claims = { sub: 'g-totp-autolink', email: at('totp-autolink') };
    const identities = () => db.select().from(userIdentities).where(eq(userIdentities.userId, user.id));

    const app = buildApp();
    const body = (await (await signIn(app)).json()) as Body;
    expect(body.data).toMatchObject({ status: 'mfa_required', methods: ['totp'] });
    // Nothing written on the strength of the mailbox alone.
    expect(await identities()).toHaveLength(0);

    const verified = await post(app, '/api/v1/auth/verify-totp', {
      challengeToken: body.data!.challengeToken,
      code: await codeFor(secret!),
    });
    expect(verified.status).toBe(200);
    expect(decodeJwt(((await verified.json()) as Body).data!.token as string).amr).toEqual(['fed', 'totp']);
    const linked = await identities();
    expect(linked.map((i) => i.subject)).toEqual(['g-totp-autolink']);
  });

  it('auto-link with an abandoned challenge never links the identity', async () => {
    const { user } = await account('totp-abandon', { totp: true });
    claims = { sub: 'g-totp-abandon', email: at('totp-abandon') };
    const app = buildApp();
    const body = (await (await signIn(app)).json()) as Body;
    const res = await post(app, '/api/v1/auth/verify-totp', { challengeToken: body.data!.challengeToken, code: '000000' });
    expect(res.status).toBe(401);
    expect(await db.select().from(userIdentities).where(eq(userIdentities.userId, user.id))).toHaveLength(0);
  });

  it('an account without a factor is unaffected: one round trip, amr fed', async () => {
    const { user } = await account('plain');
    await linkGoogle(user.id, 'g-plain');
    claims = { sub: 'g-plain', email: at('plain') };
    const res = await signIn();
    const body = (await res.json()) as Body;
    expect(res.status).toBe(200);
    expect(decodeJwt(body.data!.token as string).amr).toEqual(['fed']);
  });

  it('a brand-new account is unaffected', async () => {
    claims = { sub: 'g-new', email: at('new') };
    const res = await signIn();
    expect(res.status).toBe(200);
    expect(decodeJwt(((await res.json()) as Body).data!.token as string).amr).toEqual(['fed']);
  });

  it('a site that requires MFA challenges a factorless account with the emailed code', async () => {
    await db.insert(settings).values({ siteId: SITE, key: 'auth.frontendMfa', value: { mode: 'required' } });
    const { user } = await account('required');
    await linkGoogle(user.id, 'g-required');
    claims = { sub: 'g-required', email: at('required') };
    const body = (await (await signIn()).json()) as Body;
    expect(body.data).toMatchObject({ status: 'mfa_required', methods: ['email_otp'] });
  });

  describe('the emailed code never stands in for an enrolled factor', () => {
    // On a social challenge the provider has usually already proved the
    // mailbox, so a code sent to it would be the first factor again.
    it('a social challenge for a TOTP account cannot be finished by email', async () => {
      await db.insert(settings).values({ siteId: SITE, key: 'auth.frontendMfa', value: { mode: 'required' } });
      const { user } = await account('fed-email', { totp: true });
      await linkGoogle(user.id, 'g-fed-email');
      claims = { sub: 'g-fed-email', email: at('fed-email') };
      const app = buildApp();
      const body = (await (await signIn(app)).json()) as Body;
      expect(body.data).toMatchObject({ status: 'mfa_required', methods: ['totp'] });
      const challengeToken = body.data!.challengeToken as string;

      const sent = await post(app, '/api/v1/auth/email-otp/send', { challengeToken });
      expect(sent.status).toBe(403);
      expect(((await sent.json()) as Body).errors![0]!.code).toBe('MFA_NOT_SUPPORTED');
      expect(h.mailed).toHaveLength(0);

      const verified = await post(app, '/api/v1/auth/verify-email-otp', { challengeToken, code: '123456' });
      expect(verified.status).toBe(403);
      expect(((await verified.json()) as Body).data).toBeUndefined();
    });

    it('a social challenge with only a Studio passkey enrolled cannot be finished by email', async () => {
      await db.insert(settings).values({ siteId: SITE, key: 'auth.frontendMfa', value: { mode: 'required' } });
      const { user } = await account('fed-staff-pk');
      await db.execute(
        sql`INSERT INTO lumibase_user_passkeys (id, user_id, credential_id, public_key, counter, transports, name, rp_id)
            VALUES (${'pk_' + user.id}, ${user.id}, ${'cred-' + user.id}, ${'pub'}, 0, ${'[]'}::jsonb, ${'key'}, ${'studio.example'})`,
      );
      await linkGoogle(user.id, 'g-fed-staff-pk');
      claims = { sub: 'g-fed-staff-pk', email: at('fed-staff-pk') };
      const res = await signIn();
      // Fails closed: no factor usable here, and email is not offered.
      expect(res.status).toBe(401);
      expect(((await res.json()) as Body).errors![0]!.code).toBe('MFA_REQUIRED');
      const token = await signMfaChallengeToken(
        { userId: user.id, siteId: SITE, loginAudience: 'frontend', firstFactor: 'fed' },
        JWT_SECRET,
      );
      const sent = await post(buildApp(), '/api/v1/auth/email-otp/send', { challengeToken: token.token });
      expect(sent.status).toBe(403);
      expect(h.mailed).toHaveLength(0);
    });

    it('a password challenge for a TOTP account cannot be finished by email either', async () => {
      await db.insert(settings).values({ siteId: SITE, key: 'auth.frontendMfa', value: { mode: 'required' } });
      const { user } = await account('pwd-email', { totp: true });
      const token = await signMfaChallengeToken({ userId: user.id, siteId: SITE, loginAudience: 'frontend' }, JWT_SECRET);
      const app = buildApp();
      const sent = await post(app, '/api/v1/auth/email-otp/send', { challengeToken: token.token });
      expect(sent.status).toBe(403);
      expect(h.mailed).toHaveLength(0);
    });

    it('a factorless account on a required site still gets the emailed code', async () => {
      await db.insert(settings).values({ siteId: SITE, key: 'auth.frontendMfa', value: { mode: 'required' } });
      const { user } = await account('fed-email-ok');
      await linkGoogle(user.id, 'g-fed-email-ok');
      claims = { sub: 'g-fed-email-ok', email: at('fed-email-ok') };
      const app = buildApp();
      const body = (await (await signIn(app)).json()) as Body;
      expect(body.data).toMatchObject({ methods: ['email_otp'] });
      const challengeToken = body.data!.challengeToken as string;
      const sent = await post(app, '/api/v1/auth/email-otp/send', { challengeToken });
      expect(sent.status).toBe(202);
      await vi.waitFor(() => expect(h.mailed).toHaveLength(1));
      const verified = await post(app, '/api/v1/auth/verify-email-otp', { challengeToken, code: h.mailed[0]!.code });
      expect(verified.status).toBe(200);
      expect(decodeJwt(((await verified.json()) as Body).data!.token as string).amr).toEqual(['fed', 'otp']);
    });
  });

  describe('linking another provider from a signed-in account', () => {
    it('requires a fresh second factor when one is enrolled', async () => {
      const { user, secret } = await account('link-stepup', { totp: true });
      const app = buildApp({ userId: user.id, email: user.email });
      claims = { sub: 'g-link-stepup', email: 'someone-else@example.org' };

      const bare = await providerRoundTrip(app, '/api/v1/me/identities/google/link');
      expect(bare.res.status).toBe(401);
      expect(bare.body).toMatchObject({ errors: [{ code: 'SECOND_FACTOR_REQUIRED', methods: ['totp'] }] });

      const wrong = await providerRoundTrip(app, '/api/v1/me/identities/google/link', { code: '000000' });
      expect(wrong.res.status).toBe(401);
      expect(wrong.body.errors![0]!.code).toBe('INVALID_CODE');

      const ok = await providerRoundTrip(app, '/api/v1/me/identities/google/link', { code: await codeFor(secret!) });
      expect(ok.res.status).toBe(200);
      const done = await post(app, '/api/v1/me/identities/complete', { code: ok.code, codeVerifier: ok.verifier });
      expect(done.status).toBe(200);
      expect(((await done.json()) as Body).data).toMatchObject({ status: 'linked' });
    });

    it('answers a malformed passkey step-up as a client error, not a 500', async () => {
      const { user } = await account('link-pk-shape');
      await db.execute(
        sql`INSERT INTO lumibase_user_passkeys (id, user_id, credential_id, public_key, counter, transports, name, rp_id)
            VALUES (${'pk_' + user.id}, ${user.id}, ${'cred-' + user.id}, ${'pub'}, 0, ${'[]'}::jsonb, ${'key'}, ${'studio.example'})`,
      );
      const app = buildApp({ userId: user.id, email: user.email, aud: 'studio' });
      const rp = { rpId: 'studio.example', rpName: 'Studio', origins: ['https://studio.example'] };
      for (const response of [{}, { id: 'cred-x' }, 'not-an-object']) {
        const { ceremonyId } = await beginPasskeyAuthentication(db, cache, { kind: 'stepup', rp, userId: user.id, siteId: SITE });
        const res = await providerRoundTrip(app, '/api/v1/me/identities/google/link', { passkey: { ceremonyId, response } });
        expect(res.res.status).toBe(400);
        expect(res.body.errors![0]!.code).toBe('VALIDATION');
      }
    });

    it('refuses to complete a link begun before a factor was enrolled', async () => {
      const { user } = await account('link-late');
      const app = buildApp({ userId: user.id, email: user.email });
      claims = { sub: 'g-link-late', email: 'other@example.org' };
      const started = await providerRoundTrip(app, '/api/v1/me/identities/google/link');
      expect(started.res.status).toBe(200);

      // A factor appears between start and completion.
      const begun = await beginTotpSetup(db, cache, keys, user.id, user.email, 'LumiBase');
      await confirmTotpSetup(db, cache, keys, user.id, begun.secret, await codeFor(begun.secret, -1));

      const done = await post(app, '/api/v1/me/identities/complete', { code: started.code, codeVerifier: started.verifier });
      expect(done.status).toBe(403);
      expect(((await done.json()) as Body).errors![0]!.code).toBe('STEP_UP_REQUIRED');
      expect(
        await db
          .select()
          .from(userIdentities)
          .where(and(eq(userIdentities.userId, user.id), inArray(userIdentities.subject, ['g-link-late']))),
      ).toHaveLength(0);
    });

    it('needs no step-up without a factor', async () => {
      const { user } = await account('link-plain');
      const app = buildApp({ userId: user.id, email: user.email });
      claims = { sub: 'g-link-plain', email: 'third@example.org' };
      const started = await providerRoundTrip(app, '/api/v1/me/identities/google/link');
      expect(started.res.status).toBe(200);
      const done = await post(app, '/api/v1/me/identities/complete', { code: started.code, codeVerifier: started.verifier });
      expect(done.status).toBe(200);
    });
  });
});
