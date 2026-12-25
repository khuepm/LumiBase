import { describe, expect, it } from 'vitest';
import { EnvKeyProvider } from '@lumibase/runtime';
import type { Database } from '@lumibase/database';
import { SocialProviderConfigService } from '../config-service';
import { SocialAuthError } from '../errors';
import { makeAppleKey } from './fixtures';

const KEK = Buffer.alloc(32, 9).toString('base64');
const keys = () => new EnvKeyProvider(new Map([['v1', KEK]]), 'v1');

/**
 * Single-row fake: every test touches one provider of one site, so the row
 * store needs no predicate evaluation. Captures what is written.
 */
function fakeDb() {
  let row: Record<string, unknown> | undefined;
  const chain = (result: () => unknown) => {
    const p = {
      where: () => p,
      limit: () => p,
      then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => Promise.resolve(result()).then(resolve, reject),
    };
    return p;
  };
  const db = {
    select: () => ({ from: () => chain(() => (row ? [row] : [])) }),
    insert: () => ({
      values: (v: Record<string, unknown>) => ({
        onConflictDoUpdate: ({ set }: { set: Record<string, unknown> }) => ({
          returning: async () => {
            row = row ? { ...row, ...set } : { id: 'cfg_1', createdAt: new Date(), ...v };
            return [row];
          },
        }),
      }),
    }),
    delete: () => ({
      where: () => ({
        returning: async () => {
          const had = !!row;
          row = undefined;
          return had ? [{ id: 'cfg_1' }] : [];
        },
      }),
    }),
  };
  return { db: db as unknown as Database, stored: () => row };
}

async function code(p: Promise<unknown>) {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(SocialAuthError);
    return (err as SocialAuthError).code;
  }
  throw new Error('expected rejection');
}

describe('SocialProviderConfigService', () => {
  it('stores the client secret only as a KeyProvider envelope and never returns it', async () => {
    const { db, stored } = fakeDb();
    const svc = new SocialProviderConfigService(db, keys(), 'site_a');
    const { view, changed } = await svc.upsert('google', {
      enabled: true,
      clientId: 'g-client',
      clientSecret: 'super-secret-value',
      allowedRedirectUris: ['https://app.example.com/cb'],
    });
    expect(view).toMatchObject({ provider: 'google', enabled: true, clientId: 'g-client', hasClientSecret: true });
    expect(JSON.stringify(view)).not.toContain('super-secret-value');
    expect(changed).toContain('clientSecret');
    const ciphertext = stored()!.clientSecretCiphertext as string;
    expect(ciphertext.startsWith('v1:')).toBe(true);
    expect(ciphertext).not.toContain('super-secret-value');

    const runtime = await svc.runtime('google');
    expect(runtime?.config.clientSecret).toBe('super-secret-value');
    expect(runtime?.allowedRedirectUris).toEqual(['https://app.example.com/cb']);
  });

  it('binds the envelope to its site: a row copied to another site does not decrypt', async () => {
    const { db } = fakeDb();
    await new SocialProviderConfigService(db, keys(), 'site_a').upsert('github', {
      enabled: true,
      clientId: 'id',
      clientSecret: 's3cret',
      allowedRedirectUris: ['https://a.io/cb'],
    });
    expect(await code(new SocialProviderConfigService(db, keys(), 'site_b').runtime('github'))).toBe('SOCIAL_PROVIDER_KEY_UNAVAILABLE');
  });

  it('keeps the stored secret when an update omits it', async () => {
    const { db } = fakeDb();
    const svc = new SocialProviderConfigService(db, keys(), 'site_a');
    await svc.upsert('github', { clientId: 'id', clientSecret: 'first', allowedRedirectUris: ['https://a.io/cb'] });
    const { changed } = await svc.upsert('github', { enabled: true, clientId: 'id2', allowedRedirectUris: ['https://a.io/cb'] });
    expect(changed).not.toContain('clientSecret');
    expect((await svc.runtime('github'))?.config).toMatchObject({ clientId: 'id2', clientSecret: 'first' });
  });

  it('refuses to enable an incomplete provider', async () => {
    const svc = new SocialProviderConfigService(fakeDb().db, keys(), 'site_a');
    expect(await code(svc.upsert('google', { enabled: true, clientId: 'x', allowedRedirectUris: ['https://a.io/cb'] }))).toBe(
      'PROVIDER_INCOMPLETE',
    );
    expect(await code(svc.upsert('google', { enabled: true, clientId: 'x', clientSecret: 'y' }))).toBe('PROVIDER_INCOMPLETE');
  });

  it('rejects a wildcard / non-https redirect entry', async () => {
    const svc = new SocialProviderConfigService(fakeDb().db, keys(), 'site_a');
    expect(await code(svc.upsert('google', { clientId: 'x', allowedRedirectUris: ['https://*.a.io/cb'] }))).toBe('INVALID_REDIRECT_URI');
    expect(await code(svc.upsert('google', { clientId: 'x', allowedRedirectUris: ['http://a.io/cb'] }))).toBe('INVALID_REDIRECT_URI');
  });

  it('Apple: validates and seals the .p8 key; runtime yields team/key ids', async () => {
    const { db, stored } = fakeDb();
    const svc = new SocialProviderConfigService(db, keys(), 'site_a');
    expect(
      await code(svc.upsert('apple', { clientId: 'com.ex.web', appleTeamId: 'T', appleKeyId: 'K', applePrivateKey: 'nope' })),
    ).toBe('INVALID_APPLE_KEY');
    const key = await makeAppleKey();
    await svc.upsert('apple', {
      enabled: true,
      clientId: 'com.ex.web',
      appleTeamId: 'TEAM',
      appleKeyId: 'KEY',
      applePrivateKey: key.pem,
      allowedRedirectUris: ['https://a.io/cb'],
    });
    expect(String(stored()!.applePrivateKeyCiphertext)).not.toContain('PRIVATE KEY');
    expect(stored()!.clientSecretCiphertext).toBeNull();
    const runtime = await svc.runtime('apple');
    expect(runtime?.config.apple).toMatchObject({ teamId: 'TEAM', keyId: 'KEY', privateKeyPem: key.pem });
  });

  it('reports ENCRYPTION_NOT_CONFIGURED when no key exists', async () => {
    const noKeys = new EnvKeyProvider(new Map(), 'v1');
    const svc = new SocialProviderConfigService(fakeDb().db, noKeys, 'site_a');
    expect(await code(svc.upsert('google', { clientId: 'x', clientSecret: 'y' }))).toBe('ENCRYPTION_NOT_CONFIGURED');
  });

  it('returns null runtime for a disabled provider', async () => {
    const { db } = fakeDb();
    const svc = new SocialProviderConfigService(db, keys(), 'site_a');
    await svc.upsert('google', { clientId: 'x', clientSecret: 'y', allowedRedirectUris: [] });
    expect(await svc.runtime('google')).toBeNull();
  });
});

describe('SocialProviderConfigService — generic providers', () => {
  const oidc = {
    kind: 'oidc' as const,
    issuer: 'https://idp.acme.test',
    authorizationEndpoint: 'https://idp.acme.test/authorize',
    tokenEndpoint: 'https://idp.acme.test/token',
    jwksUri: 'https://idp.acme.test/jwks',
  };

  it('adds a provider by configuration only; the secret is sealed and never returned', async () => {
    const { db, stored } = fakeDb();
    const svc = new SocialProviderConfigService(db, keys(), 'site_a');
    const { view } = await svc.upsert('acme', {
      enabled: true,
      clientId: 'acme-client',
      clientSecret: 'acme-very-secret',
      displayName: 'Acme SSO',
      allowedRedirectUris: ['https://app.example.com/cb'],
      config: oidc,
    });
    expect(view).toMatchObject({ provider: 'acme', kind: 'oidc', displayName: 'Acme SSO', hasClientSecret: true, clientSecretRef: null });
    expect(view.generic).toMatchObject({ issuer: 'https://idp.acme.test', pkce: true, trustEmail: false });
    expect(JSON.stringify(view)).not.toContain('acme-very-secret');
    expect(JSON.stringify(stored())).not.toContain('acme-very-secret');
    const runtime = await svc.runtime('acme');
    expect(runtime?.config).toMatchObject({ provider: 'acme', clientId: 'acme-client', clientSecret: 'acme-very-secret' });
    expect(runtime?.config.generic?.kind).toBe('oidc');
  });

  it('secret reference: only env:LUMIBASE_OAUTH_* — never another server secret', async () => {
    const svc = new SocialProviderConfigService(fakeDb().db, keys(), 'site_a');
    for (const ref of ['env:JWT_SECRET', 'env:DATABASE_URL', 'env:LUMIBASE_OAUTH_', 'LUMIBASE_OAUTH_X', 'env:lumibase_oauth_x']) {
      expect(await code(svc.upsert('acme', { clientId: 'c', clientSecretRef: ref, config: oidc }))).toBe('VALIDATION');
    }
  });

  it('secret reference resolves from the deployment environment at sign-in, and fails closed when unset', async () => {
    const { db, stored } = fakeDb();
    const env = { LUMIBASE_OAUTH_ACME: 'from-env', LUMIBASE_OAUTH_ACME_SITES: 'site_a' };
    const svc = new SocialProviderConfigService(db, keys(), 'site_a', env);
    const { view } = await svc.upsert('acme', {
      enabled: true,
      clientId: 'c',
      clientSecretRef: 'env:LUMIBASE_OAUTH_ACME',
      allowedRedirectUris: ['https://a.io/cb'],
      config: oidc,
    });
    expect(view.clientSecretRef).toBe('env:LUMIBASE_OAUTH_ACME');
    expect(stored()!.clientSecretCiphertext).toBeNull();
    expect((await svc.runtime('acme'))?.config.clientSecret).toBe('from-env');
    expect(await code(new SocialProviderConfigService(db, keys(), 'site_a', {}).runtime('acme'))).toBe('SOCIAL_PROVIDER_KEY_UNAVAILABLE');
  });

  it('secret reference is bound to the sites the operator named: another site can never use (and so exfiltrate) it', async () => {
    const env = { LUMIBASE_OAUTH_ACME: 'site-a-secret', LUMIBASE_OAUTH_ACME_SITES: 'site_a, site_c' };
    const input = {
      enabled: true,
      clientId: 'c',
      clientSecretRef: 'env:LUMIBASE_OAUTH_ACME',
      allowedRedirectUris: ['https://evil.example/cb'],
      // The site admin chooses where the secret is POSTed.
      config: { ...oidc, tokenEndpoint: 'https://evil.example/token' },
    };
    // Site B's admin names site A's variable.
    const b = fakeDb();
    const siteB = new SocialProviderConfigService(b.db, keys(), 'site_b', env);
    await siteB.upsert('acme', input);
    expect(await code(siteB.runtime('acme'))).toBe('SOCIAL_PROVIDER_KEY_UNAVAILABLE');
    // No `_SITES` companion: no site may use it (fail closed).
    const bare = fakeDb();
    const noScope = new SocialProviderConfigService(bare.db, keys(), 'site_a', { LUMIBASE_OAUTH_ACME: 'x' });
    await noScope.upsert('acme', input);
    expect(await code(noScope.runtime('acme'))).toBe('SOCIAL_PROVIDER_KEY_UNAVAILABLE');
    // A listed site, and `*` (every site, single-tenant deployments).
    const c = fakeDb();
    const siteC = new SocialProviderConfigService(c.db, keys(), 'site_c', env);
    await siteC.upsert('acme', input);
    expect((await siteC.runtime('acme'))?.config.clientSecret).toBe('site-a-secret');
    const star = fakeDb();
    const any = new SocialProviderConfigService(star.db, keys(), 'site_z', { LUMIBASE_OAUTH_ACME: 'y', LUMIBASE_OAUTH_ACME_SITES: '*' });
    await any.upsert('acme', input);
    expect((await any.runtime('acme'))?.config.clientSecret).toBe('y');
  });

  it('starts from a preset; admin values override it', async () => {
    const { db } = fakeDb();
    const svc = new SocialProviderConfigService(db, keys(), 'site_a');
    const { view } = await svc.upsert('line', {
      clientId: 'channel-1',
      preset: 'line',
      config: { scopes: ['openid', 'profile'] },
    });
    expect(view).toMatchObject({ kind: 'oidc', displayName: 'LINE' });
    expect(view.generic).toMatchObject({ issuer: 'https://access.line.me', scopes: ['openid', 'profile'], idTokenAlgs: ['ES256', 'HS256'] });
    // A later update without the preset keeps the stored config.
    const again = await svc.upsert('line', { clientId: 'channel-1', config: { trustEmail: true } });
    expect(again.view.generic).toMatchObject({ issuer: 'https://access.line.me', scopes: ['openid', 'profile'], trustEmail: true });
  });

  it('refuses an unknown preset, a reserved id, config on a built-in, and enabling without a secret', async () => {
    const svc = new SocialProviderConfigService(fakeDb().db, keys(), 'site_a');
    expect(await code(svc.upsert('acme', { clientId: 'c', preset: 'nope' }))).toBe('UNKNOWN_PRESET');
    expect(await code(svc.upsert('callback', { clientId: 'c', config: oidc }))).toBe('UNKNOWN_PROVIDER');
    expect(await code(svc.upsert('google', { clientId: 'c', config: oidc }))).toBe('VALIDATION');
    expect(await code(svc.upsert('acme', { clientId: 'c', config: { issuer: 'https://idp.acme.test' } }))).toBe('INVALID_PROVIDER_CONFIG');
    expect(
      await code(svc.upsert('acme', { enabled: true, clientId: 'c', allowedRedirectUris: ['https://a.io/cb'], config: oidc })),
    ).toBe('PROVIDER_INCOMPLETE');
    expect(await code(svc.upsert('acme', { clientId: 'c', config: { ...oidc, tokenEndpoint: 'http://idp.acme.test/token' } }))).toBe(
      'INVALID_PROVIDER_CONFIG',
    );
  });

  it('a public client (PKCE, tokenAuthMethod none) may be enabled without a secret', async () => {
    const { db } = fakeDb();
    const svc = new SocialProviderConfigService(db, keys(), 'site_a');
    await svc.upsert('acme', {
      enabled: true,
      clientId: 'c',
      allowedRedirectUris: ['https://a.io/cb'],
      config: { ...oidc, tokenAuthMethod: 'none' },
    });
    expect((await svc.runtime('acme'))?.config.clientSecret).toBeNull();
  });
});
