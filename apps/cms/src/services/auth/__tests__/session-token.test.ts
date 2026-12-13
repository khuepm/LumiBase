import { generateKeyPairSync } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import {
  SignJWT,
  UnsecuredJWT,
  createRemoteJWKSet,
  decodeJwt,
  decodeProtectedHeader,
  exportSPKI,
  importJWK,
  jwtVerify,
} from 'jose';
import { EnvSigningKeyProvider, type RuntimeContext } from '@lumibase/runtime';
import type { Database } from '@lumibase/database';
import type { AppEnv } from '../../../env';
import { withAuth } from '../../../middleware/auth';
import { jwksRouter } from '../../../routes/jwks';
import {
  acceptsHs256Sessions,
  resolveSessionTokenSigner,
  sessionTokenIssuer,
  verifySessionToken,
} from '../session-token';

const SECRET = 'test-secret-with-enough-length-for-hs256';
const PUBLIC_URL = 'https://cms.example.com';
const newKey = () =>
  JSON.stringify(generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' }));
const K1 = newKey();
const K2 = newKey();
const CLAIMS = { userId: 'user-1', email: 'user@example.com', roles: ['member'], siteId: 'site-a', tokenVersion: 0 };

type Env = Record<string, string>;
const ring = (env: Env) => new EnvSigningKeyProvider(env);
const ACTIVE_K1: Env = { TOKEN_SIGNING_KEY_k1: K1, TOKEN_SIGNING_ACTIVE_KEY_ID: 'k1' };

/** The cached trusted-issuer list of the site; empty by default. */
const issuerLookup = vi.fn(() => Promise.resolve([] as unknown[]));

function memberDb(): Database {
  // The user row, then the site membership. A session token has no API-key
  // prefix, so the API-key table is never probed.
  const queue: unknown[][] = [
    [{ id: 'user-1', status: 'active', isBootstrap: false, tokenVersion: 0 }],
    [{ roleId: 'member' }],
  ];
  const fluent = { from: () => fluent, where: () => fluent, limit: () => Promise.resolve(queue.shift() ?? []) };
  return { select: () => fluent } as unknown as Database;
}

/** The real auth middleware and JWKS route, plus a route that mints a token. */
function instance(env: Env, publicUrl: string | null = `${PUBLIC_URL}/`) {
  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    c.set('runtime', {
      signingKeys: ring(env),
      cache: { get: issuerLookup, set: () => Promise.resolve() },
    } as unknown as RuntimeContext);
    c.set('db', memberDb());
    c.set('siteId', 'site-a');
    await next();
  });
  app.route('/.well-known/jwks.json', jwksRouter);
  app.get('/mint/:aud', async (c) => {
    const signer = await resolveSessionTokenSigner(c, SECRET);
    return signer ? c.text(await signer.sign(CLAIMS, c.req.param('aud'), '1h')) : c.text('unusable', 500);
  });
  app.use('/me', withAuth());
  app.get('/me', (c) => c.json({ data: c.get('auth') }));
  const bindings = { JWT_SECRET: SECRET, ...(publicUrl ? { LUMIBASE_PUBLIC_URL: publicUrl } : {}) };
  return {
    fetch: (path: string, init?: RequestInit) => app.request(path, init, bindings),
    mint: async (aud = 'studio') => (await app.request(`/mint/${aud}`, {}, bindings)).text(),
    status: async (token: string) =>
      (await app.request('/me', { headers: { Authorization: `Bearer ${token}` } }, bindings)).status,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  issuerLookup.mockReset().mockResolvedValue([]);
});

describe('default: no signing key', () => {
  it('signs HS256 exactly as before, with no kid and no iss', async () => {
    const app = instance({});
    const token = await app.mint();
    expect(decodeProtectedHeader(token)).toEqual({ alg: 'HS256' });
    expect(decodeJwt(token).iss).toBeUndefined();
    expect(await app.status(token)).toBe(200);
  });

  it('answers 404 for the key set', async () => {
    expect((await instance({}).fetch('/.well-known/jwks.json')).status).toBe(404);
  });

  it('accepts HS256 tokens on a runtime without the provider', async () => {
    const token = await instance({}).mint();
    await expect(verifySessionToken(token, { secret: SECRET })).resolves.toMatchObject({ userId: 'user-1' });
  });
});

describe('with an active signing key', () => {
  it.each(['studio', 'frontend'])('signs %s sessions as ES256 and accepts them', async (aud) => {
    const app = instance(ACTIVE_K1);
    const token = await app.mint(aud);
    expect(decodeProtectedHeader(token)).toEqual({ alg: 'ES256', kid: 'k1', typ: 'JWT' });
    expect(decodeJwt(token)).toMatchObject({ iss: PUBLIC_URL, aud, siteId: 'site-a' });
    expect(await app.status(token)).toBe(200);
  });

  it('lets another service verify a token knowing only the JWKS URL', async () => {
    const app = instance(ACTIVE_K1);
    const server = createServer(async (req, res) => {
      const response = await app.fetch(req.url ?? '/');
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(await response.text());
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const jwks = createRemoteJWKSet(new URL(`http://127.0.0.1:${port}/.well-known/jwks.json`));
      const { payload } = await jwtVerify(await app.mint('frontend'), jwks, {
        issuer: PUBLIC_URL,
        audience: 'frontend',
        algorithms: ['ES256'],
      });
      expect(payload).toMatchObject({ userId: 'user-1', siteId: 'site-a' });
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('still signs and accepts ES256 without LUMIBASE_PUBLIC_URL, with no iss', async () => {
    vi.stubEnv('LUMIBASE_PUBLIC_URL', '');
    const app = instance(ACTIVE_K1, null);
    const token = await app.mint('frontend');
    expect(decodeProtectedHeader(token)).toMatchObject({ alg: 'ES256', kid: 'k1' });
    expect(decodeJwt(token).iss).toBeUndefined();
    expect(await app.status(token)).toBe(200);
  });

  it('never publishes the private part', async () => {
    const res = await instance(ACTIVE_K1).fetch('/.well-known/jwks.json');
    const body = await res.text();
    expect(res.headers.get('cache-control')).toBe('public, max-age=300');
    expect(body).not.toContain((JSON.parse(K1) as { d: string }).d);
    expect(Object.keys((JSON.parse(body) as { keys: object[] }).keys[0]!)).not.toContain('d');
  });

  it('keeps accepting HS256 sessions issued before the switch', async () => {
    const before = await instance({}).mint();
    expect(await instance(ACTIVE_K1).status(before)).toBe(200);
  });

  it('refuses to sign, rather than fall back to HS256, when the active key is unusable', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const app = instance({ TOKEN_SIGNING_ACTIVE_KEY_ID: 'k1' });
    expect(await app.mint()).toBe('unusable');
  });
});

describe('next to external issuers', () => {
  const issuerRow = (issuer: string) => ({
    id: 'iss-1', issuer, jwksUri: 'https://idp.invalid/jwks', audience: 'api', algorithms: ['RS256'],
    claimMapping: {}, roleMapping: {}, clockSkewSeconds: 0,
  });

  it('accepts our own token without consulting them, even if one claims our origin', async () => {
    issuerLookup.mockResolvedValue([issuerRow(PUBLIC_URL)]);
    const app = instance(ACTIVE_K1);
    expect(await app.status(await app.mint())).toBe(200);
    expect(issuerLookup).not.toHaveBeenCalled();
  });

  it('still hands them a token from another issuer that reuses our kid', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    issuerLookup.mockResolvedValue([issuerRow('https://idp.example.org')]);
    const key = await importJWK(JSON.parse(K2) as Record<string, string>, 'ES256');
    const token = await new SignJWT(CLAIMS)
      .setProtectedHeader({ alg: 'ES256', kid: 'k1' })
      .setIssuer('https://idp.example.org').setAudience('api').setExpirationTime('1h').sign(key);
    expect(await instance(ACTIVE_K1).status(token)).toBe(401);
    expect(issuerLookup).toHaveBeenCalled();
  });

  it('rejects a forged token that claims our issuer and kid', async () => {
    const key = await importJWK(JSON.parse(K2) as Record<string, string>, 'ES256');
    const token = await new SignJWT(CLAIMS)
      .setProtectedHeader({ alg: 'ES256', kid: 'k1' })
      .setIssuer(PUBLIC_URL).setAudience('studio').setExpirationTime('1h').sign(key);
    expect(await instance(ACTIVE_K1).status(token)).toBe(401);
  });
});

describe('rotation', () => {
  it('keeps live sessions through publish, switch and retire, and rejects after removal', async () => {
    const publicK1 = JSON.stringify({ ...(JSON.parse(K1) as object), d: undefined });
    const oldToken = await instance(ACTIVE_K1).mint();

    const published = instance({ ...ACTIVE_K1, TOKEN_SIGNING_KEY_k2: K2 });
    expect(decodeProtectedHeader(await published.mint()).kid).toBe('k1');
    expect(((await (await published.fetch('/.well-known/jwks.json')).json()) as { keys: unknown[] }).keys).toHaveLength(2);

    const env = { TOKEN_SIGNING_KEY_k1: publicK1, TOKEN_SIGNING_KEY_k2: K2, TOKEN_SIGNING_ACTIVE_KEY_ID: 'k2' };
    const newToken = await instance(env).mint();
    expect(decodeProtectedHeader(newToken).kid).toBe('k2');
    // A node still on the previous step accepts tokens from a node already switched.
    expect(await published.status(newToken)).toBe(200);
    expect(await instance(env).status(oldToken)).toBe(200);

    const removed = { TOKEN_SIGNING_KEY_k2: K2, TOKEN_SIGNING_ACTIVE_KEY_ID: 'k2' };
    expect(await instance(removed).status(oldToken)).toBe(401);
    expect(await instance(removed).status(newToken)).toBe(200);
  });
});

describe('forged tokens', () => {
  const body = () => new SignJWT(CLAIMS).setAudience('studio').setIssuedAt().setExpirationTime('1h');
  const { d: _private, ...publicJwk } = JSON.parse(K1) as Record<string, string>;

  it.each([
    ['the PEM', async () => new TextEncoder().encode(await exportSPKI((await importJWK(publicJwk, 'ES256')) as CryptoKey))],
    ['the x coordinate', async () => Buffer.from(publicJwk.x!, 'base64url')],
    ['the JSON', async () => new TextEncoder().encode(JSON.stringify((await ring(ACTIVE_K1).listPublicKeys())[0]))],
  ])('rejects HS256 keyed with %s of the public key', async (_name, secret) => {
    for (const kid of ['k1', undefined]) {
      const token = await body().setProtectedHeader({ alg: 'HS256', ...(kid ? { kid } : {}) }).sign(await secret());
      expect(await instance(ACTIVE_K1).status(token)).toBe(401);
    }
  });

  it('rejects a genuine HS256 signature under an asymmetric kid', async () => {
    const token = await body().setProtectedHeader({ alg: 'HS256', kid: 'k1' }).sign(new TextEncoder().encode(SECRET));
    expect(await instance(ACTIVE_K1).status(token)).toBe(401);
  });

  it('rejects alg none, with and without a known kid', async () => {
    const plain = new UnsecuredJWT(CLAIMS).setAudience('studio').setExpirationTime('1h').encode();
    const header = Buffer.from(JSON.stringify({ alg: 'none', kid: 'k1' })).toString('base64url');
    const app = instance(ACTIVE_K1);
    expect(await app.status(plain)).toBe(401);
    expect(await app.status(`${header}.${plain.split('.')[1]}.`)).toBe(401);
  });

  it('rejects an attacker key under an unknown, missing or stolen kid', async () => {
    const key = await importJWK(JSON.parse(K2) as Record<string, string>, 'ES256');
    for (const kid of ['k2', undefined, 'k1', '__proto__']) {
      const token = await body().setProtectedHeader({ alg: 'ES256', ...(kid ? { kid } : {}) }).sign(key);
      expect(await instance(ACTIVE_K1).status(token)).toBe(401);
    }
  });

  it('rejects a key embedded in the header', async () => {
    const { d: _d, ...jwk } = JSON.parse(K2) as Record<string, string>;
    const key = await importJWK(JSON.parse(K2) as Record<string, string>, 'ES256');
    const token = await body().setProtectedHeader({ alg: 'ES256', jwk: jwk as { kty: 'EC'; crv: string; x: string; y: string } }).sign(key);
    expect(await instance(ACTIVE_K1).status(token)).toBe(401);
  });

  it('rejects a properly signed token for another audience', async () => {
    const app = instance(ACTIVE_K1);
    expect(await app.status(await app.mint('password-reset'))).toBe(401);
  });
});

describe('closing the HS256 window (SESSION_TOKEN_HS256=reject)', () => {
  it('reads the switch: only `reject` closes it', () => {
    expect(acceptsHs256Sessions({})).toBe(true);
    expect(acceptsHs256Sessions({ SESSION_TOKEN_HS256: 'accept' })).toBe(true);
    expect(acceptsHs256Sessions({ SESSION_TOKEN_HS256: ' Reject ' })).toBe(false);
  });

  it('refuses a session minted with JWT_SECRET, still accepts ES256', async () => {
    const hs = await instance({}).mint();
    const es = await instance(ACTIVE_K1).mint();
    const deps = { secret: SECRET, signingKeys: ring(ACTIVE_K1) };
    await expect(verifySessionToken(hs, deps)).resolves.toMatchObject({ userId: 'user-1' });
    await expect(verifySessionToken(hs, { ...deps, acceptHs256: false })).rejects.toThrow(/no longer accepted/);
    await expect(verifySessionToken(es, { ...deps, acceptHs256: false })).resolves.toMatchObject({ userId: 'user-1' });
  });

  it('refuses ES256 under a removed kid too (it would fall to HS256)', async () => {
    const es = await instance(ACTIVE_K1).mint();
    const after = { TOKEN_SIGNING_KEY_k2: K2, TOKEN_SIGNING_ACTIVE_KEY_ID: 'k2' };
    await expect(
      verifySessionToken(es, { secret: SECRET, signingKeys: ring(after), acceptHs256: false }),
    ).rejects.toThrow();
  });
});

describe('sessionTokenIssuer', () => {
  it.each([
    ['https://cms.example.com/admin/', 'https://cms.example.com'],
    ['http://localhost:1989', 'http://localhost:1989'],
    ['not a url', undefined],
    ['ftp://example.com', undefined],
    [undefined, undefined],
  ])('%s → %s', (input, expected) => expect(sessionTokenIssuer(input)).toBe(expected));
});
