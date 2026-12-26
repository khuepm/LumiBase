import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  base64urlToBytes,
  bytesToBase64url,
  createVapidJwt,
  encryptPayload,
  PUSH_ENDPOINT_MAX_LENGTH,
  pushEndpointProblem,
  readVapidKeys,
  sendWebPush,
  type VapidKeys,
} from '../web-push';
import { configureOutboundGuard } from '../../../services/ssrf-guard';

/**
 * Web Push crypto unit tests (push-noti feature). The deterministic pieces are
 * covered here; true end-to-end delivery needs a live push service (FCM/etc.)
 * and so is out of scope for the offline suite.
 */

/** Generate a real VAPID-style key pair via Web Crypto for the JWT test. */
async function generateVapid(): Promise<VapidKeys> {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'sign',
    'verify',
  ]);
  const publicRaw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const jwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  return {
    publicKey: bytesToBase64url(publicRaw as Uint8Array<ArrayBuffer>),
    privateKey: jwk.d!,
    subject: 'mailto:test@lumibase.local',
  };
}

describe('base64url helpers', () => {
  it('round-trips arbitrary bytes', () => {
    const bytes = new Uint8Array([0, 1, 2, 250, 251, 255, 64, 63, 62]);
    const encoded = bytesToBase64url(bytes);
    expect(encoded).not.toMatch(/[+/=]/); // url-safe, unpadded
    expect(Array.from(base64urlToBytes(encoded))).toEqual(Array.from(bytes));
  });

  it('decodes a known base64url string', () => {
    // "hi" => base64 "aGk=" => base64url "aGk"
    expect(new TextDecoder().decode(base64urlToBytes('aGk'))).toBe('hi');
  });
});

describe('readVapidKeys', () => {
  it('returns null when keys are absent', () => {
    expect(readVapidKeys({})).toBeNull();
    expect(readVapidKeys({ VAPID_PUBLIC_KEY: 'x' })).toBeNull();
  });

  it('reads keys and defaults the subject', () => {
    const keys = readVapidKeys({ VAPID_PUBLIC_KEY: 'pub', VAPID_PRIVATE_KEY: 'priv' });
    expect(keys).toEqual({ publicKey: 'pub', privateKey: 'priv', subject: 'mailto:admin@lumibase.local' });
  });
});

describe('createVapidJwt', () => {
  it('produces a verifiable ES256 JWT with the endpoint origin as aud', async () => {
    const vapid = await generateVapid();
    const jwt = await createVapidJwt('https://push.example.com/path/abc?x=1', vapid);

    const [headerB64, payloadB64, sigB64] = jwt.split('.');
    expect(headerB64 && payloadB64 && sigB64).toBeTruthy();

    const header = JSON.parse(new TextDecoder().decode(base64urlToBytes(headerB64!)));
    const claims = JSON.parse(new TextDecoder().decode(base64urlToBytes(payloadB64!)));
    expect(header).toEqual({ typ: 'JWT', alg: 'ES256' });
    expect(claims.aud).toBe('https://push.example.com');
    expect(claims.sub).toBe('mailto:test@lumibase.local');
    expect(claims.exp).toBeGreaterThan(Math.floor(Date.now() / 1000));

    // The signature must verify against the public key (raw r||s, 64 bytes).
    const pub = base64urlToBytes(vapid.publicKey);
    const verifyKey = await crypto.subtle.importKey(
      'raw',
      pub,
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify'],
    );
    const ok = await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      verifyKey,
      base64urlToBytes(sigB64!),
      new TextEncoder().encode(`${headerB64}.${payloadB64}`),
    );
    expect(ok).toBe(true);
  });
});

describe('encryptPayload (RFC 8291 aes128gcm)', () => {
  it('emits a body whose header carries the salt, record size and server key', async () => {
    // A client subscription keypair: p256dh is the UA public point.
    const ua = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
      'deriveBits',
    ]);
    const uaPublic = new Uint8Array(await crypto.subtle.exportKey('raw', ua.publicKey));
    const authSecret = crypto.getRandomValues(new Uint8Array(16));

    const body = await encryptPayload(
      new TextEncoder().encode('{"hello":"world"}'),
      uaPublic as Uint8Array<ArrayBuffer>,
      authSecret,
    );

    // Header is salt(16) + rs(4) + idlen(1) + keyid(65); ciphertext follows.
    expect(body.length).toBeGreaterThan(16 + 4 + 1 + 65);
    const idlen = body[20];
    expect(idlen).toBe(65); // uncompressed P-256 server public key
    const rs = new DataView(body.buffer, body.byteOffset).getUint32(16, false);
    expect(rs).toBe(4096);
    // keyid is a valid uncompressed point (0x04 prefix).
    expect(body[21]).toBe(0x04);
  });
});

describe('pushEndpointProblem', () => {
  it.each([
    'https://fcm.googleapis.com/fcm/send/abc',
    'https://updates.push.services.mozilla.com/wpush/v2/abc',
    'https://web.push.apple.com/abc',
  ])('accepts %s', (endpoint) => {
    expect(pushEndpointProblem(endpoint)).toBeNull();
  });

  it.each([
    ['plain http', 'http://push.example/abc'],
    ['loopback', 'https://127.0.0.1/abc'],
    ['localhost', 'https://localhost:8443/abc'],
    ['a private network', 'https://10.0.0.5/abc'],
    ['the metadata address', 'https://169.254.169.254/latest/meta-data/'],
    ['an IPv6 loopback', 'https://[::1]/abc'],
    ['an IPv4-mapped private address', 'https://[::ffff:10.0.0.5]/abc'],
    ['credentials in the URL', 'https://user:pass@push.example/abc'],
    ['another scheme', 'file:///etc/passwd'],
    ['something that is not a URL', 'not a url'],
    ['an endpoint that is too long', `https://push.example/${'a'.repeat(PUSH_ENDPOINT_MAX_LENGTH)}`],
  ])('refuses %s', (_name, endpoint) => {
    expect(pushEndpointProblem(endpoint)).toEqual(expect.any(String));
  });
});

describe('sendWebPush', () => {
  afterEach(() => vi.restoreAllMocks());

  /** A subscription with real client keys, as a browser would send them. */
  async function subscription(endpoint: string) {
    const pair = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])) as CryptoKeyPair;
    const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
    return {
      endpoint,
      p256dh: bytesToBase64url(raw as Uint8Array<ArrayBuffer>),
      auth: bytesToBase64url(crypto.getRandomValues(new Uint8Array(16))),
    };
  }

  it('sends nothing to an address inside the network, and reports the row as gone', async () => {
    const vapid = await generateVapid();
    const fetched = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 201 }));
    for (const endpoint of ['http://169.254.169.254/latest/meta-data/', 'https://127.0.0.1:6379/', 'https://10.0.0.5/admin', 'http://push.example/abc']) {
      const result = await sendWebPush(await subscription(endpoint), '{}', vapid);
      expect(result, endpoint).toMatchObject({ ok: false, status: 0, expired: true });
    }
    expect(fetched).not.toHaveBeenCalled();
  });

  it('sends nothing to a name that resolves to an address inside the network', async () => {
    const vapid = await generateVapid();
    const fetched = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 201 }));
    const pinned = vi.fn(async () => new Response(null, { status: 201 }));
    let address = '10.0.0.5';
    configureOutboundGuard({ transport: { resolve: async () => [address], fetch: pinned } });
    try {
      const target = await subscription('https://push.example/abc');
      // Not reported as gone: a name can resolve wrongly for a while.
      expect(await sendWebPush(target, '{}', vapid)).toMatchObject({ ok: false, expired: false });
      expect(pinned).not.toHaveBeenCalled();
      address = '93.184.216.34';
      expect(await sendWebPush(target, '{}', vapid)).toMatchObject({ ok: true });
      expect(pinned).toHaveBeenCalledTimes(1);
      expect(fetched).not.toHaveBeenCalled();
    } finally {
      configureOutboundGuard({ transport: null });
    }
  });

  it('posts to a public endpoint without following redirects, with a time limit', async () => {
    const vapid = await generateVapid();
    const fetched = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ignored', { status: 201 }));
    const result = await sendWebPush(await subscription('https://push.example/abc'), '{"a":1}', vapid);
    expect(result).toEqual({ ok: true, status: 201, expired: false });
    expect(fetched).toHaveBeenCalledTimes(1);
    const [url, init] = fetched.mock.calls[0]!;
    expect(String(url)).toBe('https://push.example/abc');
    expect(init).toMatchObject({ method: 'POST', redirect: 'error' });
    expect(init!.signal).toBeInstanceOf(AbortSignal);
  });

  it('a push service that says the subscription is gone marks it expired', async () => {
    const vapid = await generateVapid();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 410 }));
    expect(await sendWebPush(await subscription('https://push.example/abc'), '{}', vapid)).toMatchObject({ ok: false, status: 410, expired: true });
  });
});
