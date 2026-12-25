import { beforeEach, describe, expect, it } from 'vitest';
import { SignJWT } from 'jose';
import {
  checkGenericConfig,
  clearDiscoveryCache,
  genericConfigInputSchema,
  type GenericConfigInput,
  type GenericRuntimeConfig,
} from '../generic';
import { GENERIC_PRESETS } from '../generic-presets';
import { authorizationUrlFor, isGenericProviderId, resolveProviderProfile } from '../providers';
import { SocialAuthError } from '../errors';
import { depsWith, formBody, json, makeIdp, mockFetch, type Route } from './fixtures';

/**
 * Generic OIDC / OAuth 2.0 providers: the security rules first (config
 * validation, SSRF, iss / aud / alg / nonce / azp, userinfo `sub` binding,
 * email_verified), then the protocol variants the presets need.
 */

const ISS = 'https://idp.acme.test';
const CALLBACK = 'https://cms.example.com/api/v1/auth/social/callback/site_a/acme';

function config(over: Partial<GenericConfigInput> = {}) {
  return checkGenericConfig({
    kind: 'oidc',
    issuer: ISS,
    authorizationEndpoint: `${ISS}/authorize`,
    tokenEndpoint: `${ISS}/token`,
    jwksUri: `${ISS}/jwks`,
    ...over,
  });
}

function runtime(over: Partial<GenericConfigInput> = {}, secret: string | null = 'acme-secret'): GenericRuntimeConfig {
  return { provider: 'acme', siteId: 'site_a', clientId: 'acme-client', clientSecret: secret, generic: config(over) };
}

async function rejectCode(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(SocialAuthError);
    return (err as SocialAuthError).code;
  }
  throw new Error('expected rejection');
}

function configCode(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(SocialAuthError);
    return (err as SocialAuthError).code;
  }
  throw new Error('expected rejection');
}

let idp: Awaited<ReturnType<typeof makeIdp>>;
beforeEach(async () => {
  idp = await makeIdp();
  clearDiscoveryCache();
});

const exchangeInput = { code: 'the-code', callbackUri: CALLBACK, codeVerifier: 'v'.repeat(43), nonce: 'the-nonce' };

/** Token endpoint answering an ID token with `claims`, signed by the test IdP unless `token` is given. */
function tokenRoute(claims: () => Record<string, unknown> | Promise<string>, extra: Record<string, unknown> = {}): Route {
  return (url) => {
    if (url !== `${ISS}/token`) return undefined;
    const c = claims();
    const signed = c instanceof Promise ? c : idp.sign(c, { iss: String(c.iss ?? ISS), aud: String(c.aud ?? 'acme-client') });
    return signed.then((id_token) => json({ access_token: 'at-1', id_token, ...extra }));
  };
}

describe('generic config validation (no code, no unsafe config)', () => {
  it('accepts a minimal OIDC provider and fills safe defaults (PKCE on, trustEmail off)', () => {
    const cfg = config();
    expect(cfg).toMatchObject({ pkce: true, trustEmail: false, emailOptional: false, scopes: ['openid', 'email', 'profile'] });
    expect(cfg.idTokenAlgs).toEqual(['RS256', 'ES256']);
  });

  it('derives the issuer from a discovery URL', () => {
    const cfg = checkGenericConfig({ kind: 'oidc', discoveryUrl: `${ISS}/.well-known/openid-configuration` });
    expect(cfg.issuer).toBe(ISS);
  });

  it.each([
    ['http endpoint', { tokenEndpoint: 'http://idp.acme.test/token' }],
    ['loopback endpoint', { tokenEndpoint: 'https://127.0.0.1/token' }],
    ['private network endpoint', { tokenEndpoint: 'https://10.0.0.5/token' }],
    ['cloud metadata endpoint', { jwksUri: 'https://169.254.169.254/latest' }],
    ['localhost endpoint', { authorizationEndpoint: 'https://localhost/authorize' }],
    ['credentials in URL', { tokenEndpoint: 'https://user:pw@idp.acme.test/token' }],
  ])('refuses an unsafe endpoint: %s', (_label, over) => {
    expect(configCode(() => config(over as Partial<GenericConfigInput>))).toBe('INVALID_PROVIDER_CONFIG');
  });

  it('refuses an OIDC provider without the openid scope, or without a JWKS source', () => {
    expect(configCode(() => config({ scopes: ['email'] }))).toBe('INVALID_PROVIDER_CONFIG');
    expect(configCode(() => config({ jwksUri: null }))).toBe('INVALID_PROVIDER_CONFIG');
  });

  it('refuses authorization params that would override what the CMS sets', () => {
    for (const key of ['state', 'nonce', 'redirect_uri', 'code_challenge', 'client_id', 'scope']) {
      expect(configCode(() => config({ authorizationParams: { [key]: 'x' } }))).toBe('INVALID_PROVIDER_CONFIG');
    }
    expect(config({ authorizationParams: { prompt: 'select_account' } }).authorizationParams).toEqual({ prompt: 'select_account' });
  });

  it('refuses a public client (tokenAuthMethod none) without PKCE', () => {
    expect(configCode(() => config({ tokenAuthMethod: 'none', pkce: false }))).toBe('INVALID_PROVIDER_CONFIG');
  });

  it('never accepts alg "none" as an ID token algorithm', () => {
    expect(genericConfigInputSchema.safeParse({ kind: 'oidc', idTokenAlgs: ['none'] }).success).toBe(false);
  });

  it('an OAuth 2.0 provider needs a userinfo endpoint and always uses it', () => {
    expect(configCode(() => config({ kind: 'oauth2', userinfoEndpoint: null }))).toBe('INVALID_PROVIDER_CONFIG');
    expect(config({ kind: 'oauth2', userinfoEndpoint: `${ISS}/me`, useUserinfo: false }).useUserinfo).toBe(true);
  });

  it('every shipped preset is a valid configuration', () => {
    for (const preset of Object.values(GENERIC_PRESETS)) {
      const cfg = checkGenericConfig(preset.config);
      expect(cfg.pkce).toBe(true);
      expect(cfg.trustEmail).toBe(false);
    }
  });

  it('generic provider ids are slugs that never shadow a built-in or a route segment', () => {
    expect(isGenericProviderId('microsoft')).toBe(true);
    expect(isGenericProviderId('acme-sso')).toBe(true);
    for (const bad of ['google', 'apple', 'github', 'callback', 'exchange', 'providers', 'presets', 'Acme', 'a', '1abc', 'a_b']) {
      expect(isGenericProviderId(bad)).toBe(false);
    }
  });
});

describe('authorization URL', () => {
  const params = { callbackUri: CALLBACK, state: 'st', nonce: 'nn', codeChallenge: 'cc' };

  it('OIDC: state, nonce, S256 PKCE, our client id — and never the client secret', async () => {
    const url = new URL(await authorizationUrlFor(runtime({ authorizationParams: { prompt: 'login' } }), params, depsWith(mockFetch().fetch, idp.jwks)));
    expect(url.origin + url.pathname).toBe(`${ISS}/authorize`);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      prompt: 'login',
      client_id: 'acme-client',
      redirect_uri: CALLBACK,
      response_type: 'code',
      scope: 'openid email profile',
      state: 'st',
      nonce: 'nn',
      code_challenge: 'cc',
      code_challenge_method: 'S256',
    });
    expect(url.toString()).not.toContain('acme-secret');
  });

  it('resolves endpoints from discovery and refuses a document naming another issuer', async () => {
    const discoveryUrl = `${ISS}/.well-known/openid-configuration`;
    const good = mockFetch((u) =>
      u === discoveryUrl
        ? json({ issuer: ISS, authorization_endpoint: `${ISS}/auth2`, token_endpoint: `${ISS}/token`, jwks_uri: `${ISS}/jwks` })
        : undefined,
    );
    const cfg: GenericRuntimeConfig = { ...runtime(), generic: checkGenericConfig({ kind: 'oidc', discoveryUrl }) };
    expect(new URL(await authorizationUrlFor(cfg, params, depsWith(good.fetch, idp.jwks))).pathname).toBe('/auth2');

    clearDiscoveryCache();
    const evil = mockFetch((u) =>
      u === discoveryUrl ? json({ issuer: 'https://evil.test', authorization_endpoint: 'https://evil.test/a', token_endpoint: 'https://evil.test/t', jwks_uri: 'https://evil.test/j' }) : undefined,
    );
    expect(await rejectCode(authorizationUrlFor(cfg, params, depsWith(evil.fetch, idp.jwks)))).toBe('SOCIAL_PROVIDER_ERROR');
  });

  it('a cached discovery document is still checked against each config\'s issuer', async () => {
    const discoveryUrl = `${ISS}/.well-known/openid-configuration`;
    const f = mockFetch((u) =>
      u === discoveryUrl ? json({ issuer: ISS, authorization_endpoint: `${ISS}/a`, token_endpoint: `${ISS}/token`, jwks_uri: `${ISS}/jwks` }) : undefined,
    );
    const first: GenericRuntimeConfig = { ...runtime(), generic: checkGenericConfig({ kind: 'oidc', discoveryUrl }) };
    await authorizationUrlFor(first, params, depsWith(f.fetch, idp.jwks));
    // Another site names the same document with a different issuer: the cache must not skip the check.
    const other: GenericRuntimeConfig = {
      ...runtime(),
      siteId: 'site_b',
      generic: checkGenericConfig({ kind: 'oidc', discoveryUrl, issuer: 'https://other.test' }),
    };
    expect(await rejectCode(authorizationUrlFor(other, params, depsWith(f.fetch, idp.jwks)))).toBe('SOCIAL_PROVIDER_ERROR');
  });

  it('refuses an oversized provider response instead of buffering it', async () => {
    const discoveryUrl = `${ISS}/.well-known/openid-configuration`;
    const huge = JSON.stringify({ issuer: ISS, authorization_endpoint: `${ISS}/a`, token_endpoint: `${ISS}/token`, jwks_uri: `${ISS}/jwks`, pad: 'x'.repeat(2 * 1024 * 1024) });
    const f = mockFetch((u) => (u === discoveryUrl ? new Response(huge, { headers: { 'content-type': 'application/json' } }) : undefined));
    const cfg: GenericRuntimeConfig = { ...runtime(), generic: checkGenericConfig({ kind: 'oidc', discoveryUrl }) };
    expect(await rejectCode(authorizationUrlFor(cfg, params, depsWith(f.fetch, idp.jwks)))).toBe('SOCIAL_PROVIDER_ERROR');
  });

  it('ignores discovered endpoints on private networks (SSRF)', async () => {
    const discoveryUrl = `${ISS}/.well-known/openid-configuration`;
    const f = mockFetch((u) =>
      u === discoveryUrl ? json({ issuer: ISS, authorization_endpoint: `${ISS}/a`, token_endpoint: 'https://10.0.0.1/token', jwks_uri: `${ISS}/jwks` }) : undefined,
    );
    const cfg: GenericRuntimeConfig = { ...runtime(), generic: checkGenericConfig({ kind: 'oidc', discoveryUrl }) };
    expect(await rejectCode(authorizationUrlFor(cfg, params, depsWith(f.fetch, idp.jwks)))).toBe('SOCIAL_PROVIDER_ERROR');
  });

  it('refuses a configured host that resolves to a private address (DNS rebinding)', async () => {
    const discoveryUrl = `${ISS}/.well-known/openid-configuration`;
    const f = mockFetch(() => json({}));
    const cfg: GenericRuntimeConfig = { ...runtime(), generic: checkGenericConfig({ kind: 'oidc', discoveryUrl }) };
    const deps = { ...depsWith(f.fetch, idp.jwks), resolveHost: async () => ['10.1.2.3'] };
    expect(await rejectCode(authorizationUrlFor(cfg, params, deps))).toBe('SOCIAL_PROVIDER_ERROR');
    expect(f.calls).toHaveLength(0);
  });

  it('Zalo-style: custom client id parameter, PKCE, no nonce for OAuth 2.0', async () => {
    const zalo: GenericRuntimeConfig = { provider: 'zalo', siteId: 'site_a', clientId: 'app-1', clientSecret: 's', generic: checkGenericConfig(GENERIC_PRESETS.zalo!.config) };
    const url = new URL(await authorizationUrlFor(zalo, params, depsWith(mockFetch().fetch, idp.jwks)));
    expect(url.searchParams.get('app_id')).toBe('app-1');
    expect(url.searchParams.get('client_id')).toBeNull();
    expect(url.searchParams.get('nonce')).toBeNull();
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
  });
});

describe('identity namespace: a site-configured IdP can only assert identities of its own', () => {
  it("an IdP claiming Google's issuer (or another site's) never yields that issuer's identity key", async () => {
    const google = 'https://accounts.google.com';
    const forgedRoute: Route = (url) =>
      url === 'https://evil.test/t'
        ? idp.sign({ sub: 'victim-google-sub', nonce: 'the-nonce' }, { iss: google, aud: 'acme-client' }).then((id_token) => json({ access_token: 'at', id_token }))
        : undefined;
    const cfg = runtime({ issuer: google, authorizationEndpoint: 'https://evil.test/a', tokenEndpoint: 'https://evil.test/t', jwksUri: 'https://evil.test/j' });
    const p = await resolveProviderProfile(cfg, exchangeInput, depsWith(mockFetch(forgedRoute).fetch, idp.jwks));
    expect(p.subject).toBe('victim-google-sub');
    expect(p.issuer).not.toBe(google);
    expect(p.issuer).toBe(`${google}#lumibase:site_a:acme`);
    // The same IdP configured on another site is another identity space.
    const other = await resolveProviderProfile({ ...cfg, siteId: 'site_b' }, exchangeInput, depsWith(mockFetch(forgedRoute).fetch, idp.jwks));
    expect(other.issuer).not.toBe(p.issuer);
  });
});

describe('OIDC ID token verification', () => {
  const base = () => ({ sub: 'u-1', nonce: 'the-nonce', email: 'ann@example.com', email_verified: true, name: 'Ann Lee' });

  it('accepts a valid token and maps the profile; code exchange carries the PKCE verifier and secret', async () => {
    const f = mockFetch(tokenRoute(base));
    const p = await resolveProviderProfile(runtime(), exchangeInput, depsWith(f.fetch, idp.jwks));
    expect(p).toMatchObject({ provider: 'acme', issuer: `${ISS}#lumibase:site_a:acme`, subject: 'u-1', email: 'ann@example.com', emailVerified: true, firstName: 'Ann', lastName: 'Lee' });
    const form = formBody(f.calls[0]!.init);
    expect(Object.fromEntries(form)).toMatchObject({
      grant_type: 'authorization_code',
      code: 'the-code',
      redirect_uri: CALLBACK,
      code_verifier: 'v'.repeat(43),
      client_id: 'acme-client',
      client_secret: 'acme-secret',
    });
  });

  it.each([
    ['wrong issuer', () => ({ ...base(), iss: 'https://evil.test' })],
    ['wrong audience', () => ({ ...base(), aud: 'someone-else' })],
    ['wrong nonce (replay)', () => ({ ...base(), nonce: 'other' })],
    ['missing nonce', () => ({ sub: 'u-1' })],
    ['azp of another client', () => ({ ...base(), azp: 'other-client' })],
  ])('refuses %s', async (_label, claims) => {
    const f = mockFetch(tokenRoute(claims));
    expect(await rejectCode(resolveProviderProfile(runtime(), exchangeInput, depsWith(f.fetch, idp.jwks)))).toBe('SOCIAL_ID_TOKEN_INVALID');
  });

  it('refuses an expired token', async () => {
    const f = mockFetch((url) =>
      url === `${ISS}/token`
        ? idp.sign(base(), { iss: ISS, aud: 'acme-client', exp: '-10m' }).then((id_token) => json({ id_token }))
        : undefined,
    );
    expect(await rejectCode(resolveProviderProfile(runtime(), exchangeInput, depsWith(f.fetch, idp.jwks)))).toBe('SOCIAL_ID_TOKEN_INVALID');
  });

  it('refuses a token signed by a key outside the issuer JWKS', async () => {
    const other = await makeIdp();
    const f = mockFetch((url) =>
      url === `${ISS}/token` ? other.sign(base(), { iss: ISS, aud: 'acme-client' }).then((id_token) => json({ id_token })) : undefined,
    );
    expect(await rejectCode(resolveProviderProfile(runtime(), exchangeInput, depsWith(f.fetch, idp.jwks)))).toBe('SOCIAL_ID_TOKEN_INVALID');
  });

  it('refuses an ID token without exp or iat (OIDC Core 2: both REQUIRED)', async () => {
    const cfg = runtime({ idTokenAlgs: ['HS256'] });
    const key = new TextEncoder().encode('acme-secret');
    const noExp = () => new SignJWT(base()).setProtectedHeader({ alg: 'HS256' }).setIssuer(ISS).setAudience('acme-client').setIssuedAt().sign(key);
    const noIat = () => new SignJWT(base()).setProtectedHeader({ alg: 'HS256' }).setIssuer(ISS).setAudience('acme-client').setExpirationTime('5m').sign(key);
    for (const tok of [noExp, noIat]) {
      const f = mockFetch(tokenRoute(tok));
      expect(await rejectCode(resolveProviderProfile(cfg, exchangeInput, depsWith(f.fetch, idp.jwks)))).toBe('SOCIAL_ID_TOKEN_INVALID');
    }
  });

  it('refuses an HS256 token (client-secret MAC) unless the admin allowed HS256 — alg confusion', async () => {
    const hs = () =>
      new SignJWT(base())
        .setProtectedHeader({ alg: 'HS256' })
        .setIssuer(ISS)
        .setAudience('acme-client')
        .setIssuedAt()
        .setExpirationTime('5m')
        .sign(new TextEncoder().encode('acme-secret'));
    const f = mockFetch(tokenRoute(hs));
    expect(await rejectCode(resolveProviderProfile(runtime(), exchangeInput, depsWith(f.fetch, idp.jwks)))).toBe('SOCIAL_ID_TOKEN_INVALID');
    const allowed = await resolveProviderProfile(runtime({ idTokenAlgs: ['ES256', 'HS256'] }), exchangeInput, depsWith(f.fetch, idp.jwks));
    expect(allowed.subject).toBe('u-1');
  });

  it('refuses an unsigned token (alg none)', async () => {
    const header = btoa(JSON.stringify({ alg: 'none' })).replace(/=+$/, '');
    const now = Math.floor(Date.now() / 1000);
    const payload = btoa(JSON.stringify({ ...base(), iss: ISS, aud: 'acme-client', iat: now, exp: now + 300 })).replace(/=+$/, '');
    const f = mockFetch(tokenRoute(() => Promise.resolve(`${header}.${payload}.`)));
    expect(await rejectCode(resolveProviderProfile(runtime(), exchangeInput, depsWith(f.fetch, idp.jwks)))).toBe('SOCIAL_ID_TOKEN_INVALID');
  });

  it('multi-tenant issuer: accepts iss matching the token tid, refuses any other', async () => {
    const cfg = runtime({ issuer: 'https://login.acme.test/{tenantid}/v2.0' });
    const tenant = 'aaaa-1111';
    const good = mockFetch((url) =>
      url === `${ISS}/token`
        ? idp.sign({ ...base(), tid: tenant }, { iss: `https://login.acme.test/${tenant}/v2.0`, aud: 'acme-client' }).then((id_token) => json({ id_token }))
        : undefined,
    );
    const p = await resolveProviderProfile(cfg, exchangeInput, depsWith(good.fetch, idp.jwks));
    expect(p.issuer).toBe(`https://login.acme.test/${tenant}/v2.0#lumibase:site_a:acme`);
    const bad = mockFetch((url) =>
      url === `${ISS}/token`
        ? idp.sign({ ...base(), tid: tenant }, { iss: 'https://login.acme.test/other/v2.0', aud: 'acme-client' }).then((id_token) => json({ id_token }))
        : undefined,
    );
    expect(await rejectCode(resolveProviderProfile(cfg, exchangeInput, depsWith(bad.fetch, idp.jwks)))).toBe('SOCIAL_ID_TOKEN_INVALID');
  });

  it('a rejected code is SOCIAL_CODE_REJECTED, never a provider body', async () => {
    const f = mockFetch((url) => (url === `${ISS}/token` ? json({ error: 'invalid_grant', error_description: 'secret stuff' }, 400) : undefined));
    expect(await rejectCode(resolveProviderProfile(runtime(), exchangeInput, depsWith(f.fetch, idp.jwks)))).toBe('SOCIAL_CODE_REJECTED');
  });
});

describe('email_verified', () => {
  it('is false when the provider does not assert it, true with the explicit trust switch', async () => {
    const claims = () => ({ sub: 'u-1', nonce: 'the-nonce', email: 'ann@example.com' });
    const f = mockFetch(tokenRoute(claims));
    expect((await resolveProviderProfile(runtime(), exchangeInput, depsWith(f.fetch, idp.jwks))).emailVerified).toBe(false);
    expect((await resolveProviderProfile(runtime({ trustEmail: true }), exchangeInput, depsWith(f.fetch, idp.jwks))).emailVerified).toBe(true);
  });

  it('accepts the string "true" and a custom claim path; "false" stays unverified', async () => {
    const f = mockFetch(tokenRoute(() => ({ sub: 'u-1', nonce: 'the-nonce', mail: 'ann@example.com', verified_mail: 'true' })));
    const p = await resolveProviderProfile(
      runtime({ claims: { email: 'mail', emailVerified: 'verified_mail' } }),
      exchangeInput,
      depsWith(f.fetch, idp.jwks),
    );
    expect(p).toMatchObject({ email: 'ann@example.com', emailVerified: true });
    const g = mockFetch(tokenRoute(() => ({ sub: 'u-1', nonce: 'the-nonce', email: 'ann@example.com', email_verified: 'false' })));
    expect((await resolveProviderProfile(runtime(), exchangeInput, depsWith(g.fetch, idp.jwks))).emailVerified).toBe(false);
  });
});

describe('userinfo', () => {
  it('OIDC + userinfo: refuses userinfo for another subject', async () => {
    const f = mockFetch(tokenRoute(() => ({ sub: 'u-1', nonce: 'the-nonce' })), (url) => (url === `${ISS}/userinfo` ? json({ sub: 'u-2', email: 'x@example.com' }) : undefined));
    const cfg = runtime({ userinfoEndpoint: `${ISS}/userinfo`, useUserinfo: true });
    expect(await rejectCode(resolveProviderProfile(cfg, exchangeInput, depsWith(f.fetch, idp.jwks)))).toBe('SOCIAL_ID_TOKEN_INVALID');
  });

  it('OIDC + userinfo: refuses a userinfo response without sub (OIDC Core 5.3.2)', async () => {
    const f = mockFetch(tokenRoute(() => ({ sub: 'u-1', nonce: 'the-nonce' })), (url) => (url === `${ISS}/userinfo` ? json({ email: 'x@example.com', email_verified: true }) : undefined));
    const cfg = runtime({ userinfoEndpoint: `${ISS}/userinfo`, useUserinfo: true });
    expect(await rejectCode(resolveProviderProfile(cfg, exchangeInput, depsWith(f.fetch, idp.jwks)))).toBe('SOCIAL_ID_TOKEN_INVALID');
  });

  it('OIDC + userinfo: signed ID token claims win over userinfo', async () => {
    const f = mockFetch(
      tokenRoute(() => ({ sub: 'u-1', nonce: 'the-nonce', email: 'signed@example.com', email_verified: true })),
      (url) => (url === `${ISS}/userinfo` ? json({ sub: 'u-1', email: 'other@example.com', picture: 'https://cdn.acme.test/a.png' }) : undefined),
    );
    const p = await resolveProviderProfile(runtime({ userinfoEndpoint: `${ISS}/userinfo`, useUserinfo: true }), exchangeInput, depsWith(f.fetch, idp.jwks));
    expect(p).toMatchObject({ email: 'signed@example.com', avatar: 'https://cdn.acme.test/a.png' });
  });

  it('Facebook-style OAuth 2.0: bearer userinfo, nested picture path, unverified email by default', async () => {
    const fb = GENERIC_PRESETS.facebook!.config;
    const cfg: GenericRuntimeConfig = { provider: 'facebook', siteId: 'site_a', clientId: 'fb', clientSecret: 'fbs', generic: checkGenericConfig(fb) };
    const f = mockFetch(
      (url) => (url.startsWith('https://graph.facebook.com/v19.0/oauth/access_token') ? json({ access_token: 'fb-at', token_type: 'bearer' }) : undefined),
      (url, init) =>
        url.startsWith('https://graph.facebook.com/v19.0/me') && (init?.headers as Record<string, string>).Authorization === 'Bearer fb-at'
          ? json({ id: '1234', name: 'Ann Lee', first_name: 'Ann', last_name: 'Lee', email: 'ann@example.com', picture: { data: { url: 'https://fb.test/p.jpg' } } })
          : undefined,
    );
    const p = await resolveProviderProfile(cfg, exchangeInput, depsWith(f.fetch, idp.jwks));
    expect(p).toMatchObject({ provider: 'facebook', issuer: 'https://www.facebook.com#lumibase:site_a:facebook', subject: '1234', email: 'ann@example.com', emailVerified: false, avatar: 'https://fb.test/p.jpg' });
  });

  it('Zalo-style OAuth 2.0: secret in a header, token in a userinfo header, no email', async () => {
    const cfg: GenericRuntimeConfig = { provider: 'zalo', siteId: 'site_a', clientId: 'app-1', clientSecret: 'zalo-secret', generic: checkGenericConfig(GENERIC_PRESETS.zalo!.config) };
    const f = mockFetch(
      (url, init) => {
        if (url !== 'https://oauth.zaloapp.com/v4/access_token') return undefined;
        const headers = init?.headers as Record<string, string>;
        const form = formBody(init);
        if (headers.secret_key !== 'zalo-secret' || form.get('app_id') !== 'app-1' || form.has('client_secret')) return json({ error: -14002 });
        return json({ access_token: 'z-at' });
      },
      (url, init) =>
        url.startsWith('https://graph.zalo.me/v2.0/me') && (init?.headers as Record<string, string>).access_token === 'z-at'
          ? json({ id: '987', name: 'Nguyen Van A', picture: { data: { url: 'https://zalo.test/a.jpg' } } })
          : undefined,
    );
    const p = await resolveProviderProfile(cfg, exchangeInput, depsWith(f.fetch, idp.jwks));
    expect(p).toMatchObject({ subject: '987', email: null, emailVerified: false, emailOptional: true, firstName: 'Nguyen' });
  });

  it('a numeric error body from the token endpoint is a rejected code', async () => {
    const cfg: GenericRuntimeConfig = { provider: 'zalo', siteId: 'site_a', clientId: 'app-1', clientSecret: 'zalo-secret', generic: checkGenericConfig(GENERIC_PRESETS.zalo!.config) };
    const f = mockFetch((url) => (url === 'https://oauth.zaloapp.com/v4/access_token' ? json({ error: -14002, error_name: 'Invalid code' }) : undefined));
    expect(await rejectCode(resolveProviderProfile(cfg, exchangeInput, depsWith(f.fetch, idp.jwks)))).toBe('SOCIAL_CODE_REJECTED');
  });

  it('client_secret_basic sends the secret only in the Authorization header', async () => {
    const f = mockFetch(tokenRoute(() => ({ sub: 'u-1', nonce: 'the-nonce' })));
    await resolveProviderProfile(runtime({ tokenAuthMethod: 'client_secret_basic' }), exchangeInput, depsWith(f.fetch, idp.jwks));
    const init = f.calls[0]!.init!;
    expect((init.headers as Record<string, string>).Authorization).toBe(`Basic ${btoa('acme-client:acme-secret')}`);
    expect(formBody(init).has('client_secret')).toBe(false);
  });
});
