import { describe, expect, it } from 'vitest';
import { generateActorKeyPair, parseSignatureHeader, signRequest, verifyRequest } from '../http-signature';

/** HTTP Signatures (#724): what Mastodon sends and expects. */

describe('HTTP signatures', async () => {
  const alice = await generateActorKeyPair();
  const mallory = await generateActorKeyPair();
  const url = 'https://blog.example.com/api/ap/inbox';
  const body = JSON.stringify({ type: 'Follow' });
  const now = Date.parse('2026-12-02T10:00:00Z');

  async function signed(overrides: { body?: string; date?: Date; key?: string } = {}) {
    const headers = await signRequest({ method: 'POST', url, body, keyId: 'https://social.example/users/alice#main-key', privateKeyPem: overrides.key ?? alice.privateKeyPem, date: overrides.date ?? new Date(now) });
    return {
      headers,
      verify: (pem = alice.publicKeyPem, received = overrides.body ?? body, at = now) =>
        verifyRequest({ method: 'POST', path: '/api/ap/inbox', getHeader: (n) => headers[n.toLowerCase()] ?? null, body: received, publicKeyPem: pem, now: at }),
    };
  }

  it('signs (request-target) host date digest and verifies', async () => {
    const { headers, verify } = await signed();
    expect(parseSignatureHeader(headers.signature)).toMatchObject({
      keyId: 'https://social.example/users/alice#main-key',
      algorithm: 'rsa-sha256',
      headers: ['(request-target)', 'host', 'date', 'digest'],
    });
    expect(headers.host).toBe('blog.example.com');
    expect(headers.digest).toMatch(/^SHA-256=/);
    expect(await verify()).toEqual({ ok: true });
  });

  it('refuses a changed body, another key, an old date and missing headers', async () => {
    const { verify, headers } = await signed();
    expect(await verify(alice.publicKeyPem, JSON.stringify({ type: 'Undo' }))).toEqual({ ok: false, reason: 'BAD_DIGEST' });
    expect(await verify(mallory.publicKeyPem)).toEqual({ ok: false, reason: 'BAD_SIGNATURE' });
    expect(await verify(alice.publicKeyPem, body, now + 10 * 60_000)).toEqual({ ok: false, reason: 'STALE_DATE' });
    const weak = { ...headers, signature: headers.signature!.replace('(request-target) host date digest', 'date') };
    expect(await verifyRequest({ method: 'POST', path: '/api/ap/inbox', getHeader: (n) => weak[n.toLowerCase() as keyof typeof weak] ?? null, body, publicKeyPem: alice.publicKeyPem, now })).toEqual({ ok: false, reason: 'HEADERS_NOT_COVERED' });
    expect(await verifyRequest({ method: 'POST', path: '/api/ap/inbox', getHeader: () => null, body, publicKeyPem: alice.publicKeyPem, now })).toEqual({ ok: false, reason: 'NO_SIGNATURE' });
  });

  it('refuses a signature made for another path', async () => {
    const { headers } = await signed();
    expect(await verifyRequest({ method: 'POST', path: '/api/ap/other', getHeader: (n) => headers[n.toLowerCase()] ?? null, body, publicKeyPem: alice.publicKeyPem, now })).toEqual({ ok: false, reason: 'BAD_SIGNATURE' });
  });
});
