import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Database } from '@lumibase/database';
import type { Bindings } from '../../env';
import { ExtensionVerifierService, isIntegrityFailure } from '../extension-verifier';

/**
 * #647 — `verifyByMetadata` is the install-time choke point (marketplace
 * install, generic install, enable, official auto-install, publish). It must
 * download through the hardened fetcher and re-check the published SHA-256
 * and signature. Bundles are served by a stubbed global `fetch` (the path the
 * verifier used before #647), so each case below fails on the old verifier.
 */

interface Signer {
  pem: string;
  sign(bytes: Uint8Array): Promise<string>;
}

async function makeSigner(): Promise<Signer> {
  const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const spki = new Uint8Array(await crypto.subtle.exportKey('spki', pair.publicKey));
  return {
    pem: `-----BEGIN PUBLIC KEY-----\n${btoa(String.fromCharCode(...spki))}\n-----END PUBLIC KEY-----`,
    async sign(bytes) {
      const sig = new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, pair.privateKey, bytes as unknown as ArrayBuffer));
      return btoa(String.fromCharCode(...sig));
    },
  };
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', bytes as unknown as ArrayBuffer);
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** `db.select().from().where().limit()` → the official key row. */
function keyDb(pem: string): Database {
  const row = { keyId: 'lumibase-official-v1', publicKeyPem: pem, publisher: 'LumiBase', official: true, revoked: false };
  const chain = { from: () => chain, where: () => chain, limit: async () => [row] };
  return { select: () => chain } as unknown as Database;
}

const ENV = {} as Bindings;
const NAME = 'lumibase-pageview-counter';
const BUNDLE = new TextEncoder().encode('export default { name: "pageview" };');
const URL_OK = 'https://cdn.example.com/lumibase-pageview-counter/1.0.0/bundle.js';

let signer: Signer;
let meta: { bundleUrl: string; bundleSha256: string; signature: string; publisherKeyId: string; signatureAlg: string };

beforeAll(async () => {
  signer = await makeSigner();
  meta = {
    bundleUrl: URL_OK,
    bundleSha256: await sha256Hex(BUNDLE),
    signature: await signer.sign(BUNDLE),
    publisherKeyId: 'lumibase-official-v1',
    signatureAlg: 'ed25519',
  };
});

afterEach(() => {
  vi.unstubAllGlobals();
});

type Route = (init?: RequestInit) => Response;
function serve(table: Record<string, Route>) {
  const calls: string[] = [];
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    calls.push(url);
    const route = table[url];
    if (!route) return new Response('not found', { status: 404, headers: { 'content-type': 'text/plain' } });
    return route(init);
  });
  return calls;
}

const js = (bytes: Uint8Array, headers: Record<string, string> = {}) => () =>
  new Response(bytes as unknown as BodyInit, { status: 200, headers: { 'content-type': 'application/javascript', ...headers } });

function verifier(resolve: ((h: string) => Promise<string[]>) | null = async () => ['93.184.216.34']) {
  return new ExtensionVerifierService(keyDb(signer.pem), ENV, { resolve });
}

describe('install-time re-verification (#647)', () => {
  it('a published, unchanged bundle verifies and is official', async () => {
    serve({ [URL_OK]: js(BUNDLE) });
    const v = await verifier().verifyByMetadata(NAME, meta);
    expect(v).toMatchObject({ ok: true, isOfficial: true });
    expect(v.code).toBeUndefined();
  });

  it('a bundle swapped at its URL after publish → BUNDLE_DIGEST_MISMATCH (409), flagged as an integrity failure', async () => {
    const swapped = new TextEncoder().encode('export default { steal: document.cookie };');
    serve({ [URL_OK]: js(swapped) });
    const v = await verifier().verifyByMetadata(NAME, meta);
    expect(v.ok).toBe(false);
    expect(v.code).toBe('BUNDLE_DIGEST_MISMATCH');
    expect(v.status).toBe(409);
    expect(isIntegrityFailure(v)).toBe(true);
  });

  it('a swapped bundle re-signed with the right key is still refused (the published digest wins)', async () => {
    const swapped = new TextEncoder().encode('export default { v: 2 };');
    serve({ [URL_OK]: js(swapped) });
    const v = await verifier().verifyByMetadata(NAME, { ...meta, signature: await signer.sign(swapped) });
    expect(v.code).toBe('BUNDLE_DIGEST_MISMATCH');
  });

  it('an http:// bundle URL is refused before any request', async () => {
    const httpUrl = URL_OK.replace('https:', 'http:');
    const calls = serve({ [httpUrl]: js(BUNDLE) });
    const v = await verifier().verifyByMetadata(NAME, { ...meta, bundleUrl: httpUrl });
    expect(v).toMatchObject({ ok: false, code: 'BUNDLE_URL_NOT_HTTPS', status: 400 });
    expect(calls).toEqual([]);
  });

  it('redirects are not followed blindly: a hop to the metadata endpoint is refused', async () => {
    const calls = serve({
      [URL_OK]: (init) => {
        // The old verifier let fetch follow redirects; the hardened one asks for them back.
        if (init?.redirect !== 'manual') return js(BUNDLE)();
        return new Response(null, { status: 302, headers: { location: 'https://169.254.169.254/latest/meta-data/' } });
      },
    });
    const v = await verifier().verifyByMetadata(NAME, meta);
    expect(v.code).toBe('BUNDLE_SSRF_BLOCKED');
    expect(calls).toEqual([URL_OK]);
  });

  it('a public name that resolves to a private address is refused before connecting (DNS rebinding)', async () => {
    const calls = serve({ [URL_OK]: js(BUNDLE) });
    const v = await verifier(async () => ['10.0.0.7']).verifyByMetadata(NAME, meta);
    expect(v.code).toBe('BUNDLE_SSRF_BLOCKED');
    expect(calls).toEqual([]);
  });

  it('an oversized bundle is refused (413) instead of being buffered', async () => {
    const big = new Uint8Array(6 * 1024 * 1024);
    serve({ [URL_OK]: js(big) });
    const v = await verifier().verifyByMetadata(NAME, { ...meta, bundleSha256: await sha256Hex(big), signature: await signer.sign(big) });
    expect(v).toMatchObject({ ok: false, code: 'BUNDLE_TOO_LARGE', status: 413 });
  });

  it('an HTML error page served with 200 is refused by Content-Type (415)', async () => {
    serve({ [URL_OK]: () => new Response(BUNDLE as unknown as BodyInit, { status: 200, headers: { 'content-type': 'text/html' } }) });
    const v = await verifier().verifyByMetadata(NAME, meta);
    expect(v).toMatchObject({ ok: false, code: 'BUNDLE_CONTENT_TYPE', status: 415 });
  });

  it('the bundle host being down is 502 BUNDLE_UNREACHABLE', async () => {
    vi.stubGlobal('fetch', async () => {
      throw new TypeError('fetch failed');
    });
    const v = await verifier().verifyByMetadata(NAME, meta);
    expect(v).toMatchObject({ ok: false, code: 'BUNDLE_UNREACHABLE', status: 502 });
  });

  it('LUMIBASE_EXT_BUNDLE_HOSTS is enforced at install', async () => {
    const calls = serve({ [URL_OK]: js(BUNDLE) });
    const v = await new ExtensionVerifierService(keyDb(signer.pem), { ...ENV, LUMIBASE_EXT_BUNDLE_HOSTS: 'releases.example.org' } as Bindings, {
      resolve: null,
    }).verifyByMetadata(NAME, meta);
    expect(v.code).toBe('BUNDLE_HOST_NOT_ALLOWED');
    expect(calls).toEqual([]);
  });

  it('no recorded digest → missing-fields without a download', async () => {
    const calls = serve({ [URL_OK]: js(BUNDLE) });
    const v = await verifier().verifyByMetadata(NAME, { ...meta, bundleSha256: null as unknown as string });
    expect(v).toMatchObject({ ok: false, reason: 'missing-fields' });
    expect(v.code).toBeUndefined();
    expect(calls).toEqual([]);
  });
});
