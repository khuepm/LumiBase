import { and, eq, inArray, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { EnvKeyProvider, MemoryCacheProvider } from '@lumibase/runtime';
import { sites, socialAuthProviders, userIdentities, users, type Database } from '@lumibase/database';
import type { AppEnv } from '../../../env';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../../__tests__/helpers/db-harness';
import { SocialProviderConfigService } from '../config-service';
import { clearDiscoveryCache } from '../generic';
import { depsWith, json, makeIdp, mockFetch } from './fixtures';

/**
 * Acceptance (generic providers): a provider that exists nowhere in code is
 * registered at RUNTIME through the configuration service — an issuer, its
 * endpoints, a client id and a sealed secret — and a visitor then signs in
 * with it through the real routes, the real Drizzle identity repository and
 * real session minting against Postgres. The provider's network is a routing
 * `fetch` mock and its JWKS a local key: no real provider is contacted.
 */

const SITE = 'site_generic_oidc_it';
const ISS = 'https://idp.fake-provider.test';
const APP_CB = 'https://app.example.com/auth/callback';
const EMAIL = 'generic-it-ann@example.com';
const KEK = Buffer.alloc(32, 7).toString('base64');
const keys = new EnvKeyProvider(new Map([['v1', KEK]]), 'v1');

describe.skipIf(!hasDbIntegrationUrl)('generic OIDC provider — registered at runtime, sign-in end to end (DB)', () => {
  let db: Database;
  let socialAuthRouter: Hono<AppEnv>;
  let providerDeps: { current: unknown };
  let pkce: { s256: (v: string) => Promise<string>; randomToken: (n?: number) => string };

  beforeAll(async () => {
    db = await connectDbIntegration('generic-oidc');
    ({ socialAuthRouter } = await import('../routes'));
    ({ providerDeps } = await import('../deps'));
    pkce = await import('../pkce');
  });

  async function cleanup() {
    await db.delete(users).where(inArray(users.email, [EMAIL])).catch(() => undefined);
    await db.delete(sites).where(eq(sites.id, SITE)).catch(() => undefined);
  }

  afterAll(async () => {
    if (db) await cleanup();
  });

  beforeEach(async () => {
    clearDiscoveryCache();
    await cleanup();
    await db.insert(sites).values({
      organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`,
      id: SITE,
      name: 'Generic OIDC IT',
    });
  });

  function app() {
    const cache = new MemoryCacheProvider();
    const a = new Hono<AppEnv>();
    a.use('*', async (c, next) => {
      c.set('db', db);
      c.set('siteId', SITE);
      c.set('runtime', { cache, keys } as never);
      await next();
    });
    a.route('/api/v1/auth/social', socialAuthRouter);
    return a;
  }

  const ENV = { JWT_SECRET: 'generic-oidc-it-jwt-secret-0123456789abcdef' };
  const call = (a: Hono<AppEnv>, path: string, init?: RequestInit) => a.request(path, init, ENV);

  it('a provider added by configuration only signs a visitor in, with PKCE, state and nonce enforced', async () => {
    // 1. Register the provider at runtime — no code knows "fake-idp".
    const svc = new SocialProviderConfigService(db, keys, SITE);
    const { view } = await svc.upsert('fake-idp', {
      enabled: true,
      clientId: 'fake-client',
      clientSecret: 'fake-secret',
      displayName: 'Fake IdP',
      allowedRedirectUris: [APP_CB],
      config: {
        kind: 'oidc',
        issuer: ISS,
        discoveryUrl: `${ISS}/.well-known/openid-configuration`,
      },
    });
    expect(view).toMatchObject({ provider: 'fake-idp', enabled: true, hasClientSecret: true });
    const [row] = await db.select().from(socialAuthProviders).where(and(eq(socialAuthProviders.siteId, SITE), eq(socialAuthProviders.provider, 'fake-idp')));
    expect(row?.clientSecretCiphertext).not.toContain('fake-secret');

    // 2. The provider's network: discovery, token endpoint (checks PKCE + secret), JWKS.
    const idp = await makeIdp();
    let nonce = '';
    let tokenForm: URLSearchParams | null = null;
    const { fetch } = mockFetch(
      (url) =>
        url === `${ISS}/.well-known/openid-configuration`
          ? json({ issuer: ISS, authorization_endpoint: `${ISS}/authorize`, token_endpoint: `${ISS}/token`, jwks_uri: `${ISS}/jwks` })
          : undefined,
      (url, init) => {
        if (url !== `${ISS}/token`) return undefined;
        tokenForm = new URLSearchParams(String(init?.body ?? ''));
        return idp
          .sign({ sub: 'fake-sub-1', nonce, email: EMAIL, email_verified: true, given_name: 'Ann' }, { iss: ISS, aud: 'fake-client' })
          .then((id_token) => json({ access_token: 'at', id_token }));
      },
    );
    providerDeps.current = depsWith(fetch, idp.jwks);

    // 3. Visitor: public provider list → start → provider → callback → exchange.
    const a = app();
    const list = (await (await call(a, '/api/v1/auth/social/providers')).json()) as { data: Array<{ provider: string; displayName: string }> };
    expect(list.data).toContainEqual({ provider: 'fake-idp', kind: 'oidc', displayName: 'Fake IdP' });

    const verifier = pkce.randomToken(48);
    const start = await call(a, '/api/v1/auth/social/fake-idp/start', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ redirectUri: APP_CB, codeChallenge: await pkce.s256(verifier) }),
    });
    expect(start.status).toBe(200);
    const authUrl = new URL(((await start.json()) as { data: { authorizationUrl: string } }).data.authorizationUrl);
    expect(authUrl.origin + authUrl.pathname).toBe(`${ISS}/authorize`);
    expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');
    nonce = authUrl.searchParams.get('nonce')!;
    const state = authUrl.searchParams.get('state')!;

    const cb = await call(a, `/api/v1/auth/social/callback/${SITE}/fake-idp?code=provider-code&state=${state}`);
    expect(cb.status).toBe(303);
    const back = new URL(cb.headers.get('location')!);
    // The server-held PKCE verifier and the sealed secret reached the token endpoint.
    expect(tokenForm!.get('code_verifier')).toMatch(/^[A-Za-z0-9_-]{64}$/);
    expect(tokenForm!.get('client_secret')).toBe('fake-secret');

    const ex = await call(a, '/api/v1/auth/social/exchange', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: back.searchParams.get('code'), codeVerifier: verifier }),
    });
    expect(ex.status).toBe(200);
    const session = (await ex.json()) as { data: { token: string; user: { id: string; email: string } } };
    expect(session.data.token).toBeTruthy();
    expect(session.data.user.email).toBe(EMAIL);

    const [identity] = await db.select().from(userIdentities).where(eq(userIdentities.userId, session.data.user.id));
    expect(identity).toMatchObject({ issuer: `${ISS}#lumibase:${SITE}:fake-idp`, subject: 'fake-sub-1', provider: 'fake-idp' });

    // 4. Replaying the same callback state is refused.
    expect((await call(a, `/api/v1/auth/social/callback/${SITE}/fake-idp?code=provider-code&state=${state}`)).status).toBe(400);
  });

  it('an unverified provider email neither creates nor links an account (trustEmail defaults to off)', async () => {
    const svc = new SocialProviderConfigService(db, keys, SITE);
    await svc.upsert('fake-idp', {
      enabled: true,
      clientId: 'fake-client',
      clientSecret: 'fake-secret',
      allowedRedirectUris: [APP_CB],
      config: { kind: 'oidc', issuer: ISS, authorizationEndpoint: `${ISS}/authorize`, tokenEndpoint: `${ISS}/token`, jwksUri: `${ISS}/jwks` },
    });
    const idp = await makeIdp();
    let nonce = '';
    const { fetch } = mockFetch((url) =>
      url === `${ISS}/token`
        ? idp.sign({ sub: 'fake-sub-2', nonce, email: EMAIL }, { iss: ISS, aud: 'fake-client' }).then((id_token) => json({ id_token }))
        : undefined,
    );
    providerDeps.current = depsWith(fetch, idp.jwks);
    const a = app();
    const verifier = pkce.randomToken(48);
    const start = await call(a, '/api/v1/auth/social/fake-idp/start', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ redirectUri: APP_CB, codeChallenge: await pkce.s256(verifier) }),
    });
    const authUrl = new URL(((await start.json()) as { data: { authorizationUrl: string } }).data.authorizationUrl);
    nonce = authUrl.searchParams.get('nonce')!;
    const back = new URL(
      (await call(a, `/api/v1/auth/social/callback/${SITE}/fake-idp?code=c&state=${authUrl.searchParams.get('state')}`)).headers.get('location')!,
    );
    const ex = await call(a, '/api/v1/auth/social/exchange', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: back.searchParams.get('code'), codeVerifier: verifier }),
    });
    expect(ex.status).toBe(403);
    expect(((await ex.json()) as { errors: Array<{ code: string }> }).errors[0]!.code).toBe('SOCIAL_EMAIL_UNVERIFIED');
    expect(await db.select().from(users).where(eq(users.email, EMAIL))).toHaveLength(0);
  });
});
