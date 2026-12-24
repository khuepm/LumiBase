import { describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { SignJWT } from 'jose';

import type { StorageProvider } from '@lumibase/runtime';

import type { AppEnv } from '../env';
import { withFileUploadPolicy } from '../middleware/file-upload-policy';
import { MemoryUploadClaims } from '../services/files/__tests__/memory-upload-claims';

/**
 * The presigned upload as a client runs it: `POST /files/presigned-url`, then
 * `PUT` the returned URL — through the upload guard AND the route, mounted at
 * their real `/api/v1/files` paths.
 *
 * Tripwire (DoD §6): the guard used to check the whole decoded key as if it
 * were a filename. A site-scoped key (`sites/<id>/files/…`, #993) always holds
 * `/`, so every signed upload was refused `UPLOAD_UNSAFE_FILENAME
 * (path_traversal)`. No suite caught it: `files-upload-token.test.ts` mounts the
 * router without the guard, and the guard's own tests used slash-free keys.
 */

const claimsState = vi.hoisted(() => ({ store: null as unknown }));
vi.mock('../services/files/upload-claims', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/files/upload-claims')>();
  return { ...actual, uploadClaimsFor: () => claimsState.store };
});
vi.mock('../middleware/db', () => ({ systemDbFor: () => ({}), systemDbForSite: async () => ({}) }));
vi.mock('../services/files/files-context', () => ({
  resolveFilesAccess: async () => ({ admin: true, rule: null, ctx: {} }),
  filesContext: async () => {
    throw new Error('not used by the presigned upload');
  },
}));

const { filesRouter } = await import('../routes/files');

const JWT_SECRET = 'test-secret-test-secret-test-secret!';
const env = { JWT_SECRET };
const VALID_PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);

function buildApp() {
  const writes: string[] = [];
  const claims = new MemoryUploadClaims();
  claimsState.store = claims;
  const storage: StorageProvider = {
    put: async (key) => {
      writes.push(key);
    },
    get: async () => null,
    delete: async () => undefined,
    list: async () => ({ keys: [] }),
  };
  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    c.set('runtime', { storage } as unknown as AppEnv['Variables']['runtime']);
    // `withTenant` / `withAuth` skip the signed upload path in the real chain.
    if (!c.req.path.startsWith('/api/v1/files/upload/')) {
      c.set('siteId', 'site_1');
      c.set('auth', { userId: 'u1', roles: ['editor'], raw: {} } as AppEnv['Variables']['auth']);
    }
    await next();
  });
  app.use('*', withFileUploadPolicy());
  app.route('/api/v1/files', filesRouter);
  return { app, writes, claims };
}

async function signedUrlFor(key: string): Promise<string> {
  const token = await new SignJWT({ key, siteId: 'site_1' })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime('15m')
    .sign(new TextEncoder().encode(JWT_SECRET));
  return `/api/v1/files/upload/${encodeURIComponent(key)}?token=${encodeURIComponent(token)}`;
}

function put(app: Hono<AppEnv>, url: string, body: Uint8Array<ArrayBuffer> = VALID_PNG, type = 'image/png') {
  return app.request(url, { method: 'PUT', headers: { 'content-type': type }, body }, env);
}

describe('presigned upload end to end (guard + route)', () => {
  it('stores the bytes PUT to a URL minted by POST /files/presigned-url', async () => {
    const { app, writes } = buildApp();
    const minted = await app.request(
      '/api/v1/files/presigned-url',
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ filename: 'p.png' }) },
      env,
    );
    expect(minted.status).toBe(200);
    const { data } = (await minted.json()) as { data: { url: string; key: string } };
    expect(data.key).toMatch(/^sites\/site_1\/files\/.+_p\.png$/);

    const res = await put(app, data.url);
    expect(await res.json()).toEqual({ data: { success: true, key: data.key } });
    expect(res.status).toBe(200);
    expect(writes).toEqual([data.key]);
  });

  it('keeps the filename checks on the key basename', async () => {
    const { app, writes, claims } = buildApp();
    const key = 'sites/site_1/files/1_abc_shell.php.png';
    await claims.issue('site_1', key, 'user:u1');
    const res = await put(app, await signedUrlFor(key));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ errors: [{ code: 'UPLOAD_UNSAFE_FILENAME', message: expect.stringContaining('dangerous_extension') }] });
    expect(writes).toEqual([]);
  });

  it.each([
    ['a `..` segment', 'sites/site_1/files/../../other/x.png', 'path_traversal'],
    ['an embedded `..`', 'sites/site_1/files/a..b.png', 'path_traversal'],
    ['a backslash', 'sites/site_1/files/a\\b.png', 'path_traversal'],
    ['an empty segment', 'sites/site_1//files/x.png', 'path_traversal'],
    ['a control byte in a directory', 'sites/site_1/fi\u0000les/x.png', 'control_char'],
    ['a bidi override in a directory', 'sites/site_1/fi\u202Eles/x.png', 'bidi_control'],
  ])('refuses a key with %s, even under a valid token', async (_label, key, issue) => {
    const { app, writes, claims } = buildApp();
    await claims.issue('site_1', key, 'user:u1');
    const res = await put(app, await signedUrlFor(key));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ errors: [{ code: 'UPLOAD_UNSAFE_FILENAME', message: expect.stringContaining(issue) }] });
    expect(writes).toEqual([]);
  });

  it('still sniffs the bytes against the declared type', async () => {
    const { app, writes, claims } = buildApp();
    const key = 'sites/site_1/files/1_abc_p.png';
    await claims.issue('site_1', key, 'user:u1');
    const res = await put(app, await signedUrlFor(key), new Uint8Array([0x4d, 0x5a, 0x90, 0x00]));
    expect(res.status).toBe(415);
    expect(await res.json()).toMatchObject({ errors: [{ code: 'UPLOAD_CONTENT_MISMATCH' }] });
    expect(writes).toEqual([]);
  });

  it('still compares the basename extension with the declared type', async () => {
    const { app, claims } = buildApp();
    const key = 'sites/site_1/files/1_abc_p.gif';
    await claims.issue('site_1', key, 'user:u1');
    const res = await put(app, await signedUrlFor(key));
    expect(res.status).toBe(415);
    expect(await res.json()).toMatchObject({ errors: [{ code: 'UPLOAD_EXTENSION_MISMATCH' }] });
  });

  it('refuses to mint a URL whose key the guard would then refuse', async () => {
    const { app } = buildApp();
    // 250 characters pass as a filename, but the key basename adds the
    // timestamp and random id in front, past the 255-character limit.
    const res = await app.request(
      '/api/v1/files/presigned-url',
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ filename: `${'a'.repeat(246)}.png` }) },
      env,
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ errors: [{ code: 'UPLOAD_UNSAFE_FILENAME', message: expect.stringContaining('too_long') }] });
  });
});
