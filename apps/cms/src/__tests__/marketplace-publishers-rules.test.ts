import { describe, expect, it } from 'vitest';
import {
  NAMESPACE_RE,
  checkPublicKeyPem,
  editDistance,
  findSimilar,
  isReservedName,
  keyRegistrationMessage,
  namespacesOverlap,
  similarity,
  skeleton,
  slugInNamespace,
  verifyEd25519,
} from '../services/marketplace-publishers';

/** #649 — pure publisher self-service rules. */

async function ed25519Pem(): Promise<{ pem: string; pair: CryptoKeyPair }> {
  const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const spki = new Uint8Array(await crypto.subtle.exportKey('spki', pair.publicKey));
  return { pair, pem: `-----BEGIN PUBLIC KEY-----\n${Buffer.from(spki).toString('base64')}\n-----END PUBLIC KEY-----` };
}

describe('checkPublicKeyPem', () => {
  it('accepts an Ed25519 SPKI public key and normalises it', async () => {
    const { pem } = await ed25519Pem();
    const res = await checkPublicKeyPem(`  ${pem}\n`);
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.pem.startsWith('-----BEGIN PUBLIC KEY-----\n')).toBe(true);
  });

  it('refuses a PKCS#8 private key by its marker', async () => {
    const { pair } = await ed25519Pem();
    const pkcs8 = Buffer.from(new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey))).toString('base64');
    const res = await checkPublicKeyPem(`-----BEGIN PRIVATE KEY-----\n${pkcs8}\n-----END PRIVATE KEY-----`);
    expect(res).toMatchObject({ ok: false, code: 'PRIVATE_KEY' });
  });

  it('refuses OpenSSH private keys and keys pasted with a public block', async () => {
    expect(await checkPublicKeyPem('-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----')).toMatchObject({
      code: 'PRIVATE_KEY',
    });
    const { pem } = await ed25519Pem();
    expect(await checkPublicKeyPem(`${pem}\n-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----`)).toMatchObject({
      code: 'PRIVATE_KEY',
    });
  });

  it('refuses non-Ed25519 and malformed keys', async () => {
    const rsa = (await crypto.subtle.generateKey(
      { name: 'RSA-PSS', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
      true,
      ['sign', 'verify'],
    )) as CryptoKeyPair;
    const spki = Buffer.from(new Uint8Array(await crypto.subtle.exportKey('spki', rsa.publicKey))).toString('base64');
    expect(await checkPublicKeyPem(`-----BEGIN PUBLIC KEY-----\n${spki}\n-----END PUBLIC KEY-----`)).toMatchObject({
      code: 'INVALID_KEY',
    });
    expect(await checkPublicKeyPem('ssh-ed25519 AAAAC3Nza me@host')).toMatchObject({ code: 'INVALID_KEY' });
    expect(await checkPublicKeyPem('-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----')).toMatchObject({
      code: 'INVALID_KEY',
    });
  });
});

describe('proof of possession', () => {
  it('verifies a signature over the registration message, bound to publisher and key id', async () => {
    const { pem, pair } = await ed25519Pem();
    const msg = keyRegistrationMessage('pub_1', 'acme-2026');
    expect(msg).toBe('lumibase-publisher-key/v1\npub_1\nacme-2026');
    const sig = Buffer.from(
      new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, pair.privateKey, new TextEncoder().encode(msg))),
    ).toString('base64');
    expect(await verifyEd25519(pem, msg, sig)).toBe(true);
    expect(await verifyEd25519(pem, keyRegistrationMessage('pub_2', 'acme-2026'), sig)).toBe(false);
    expect(await verifyEd25519(pem, msg, 'not-base64!')).toBe(false);
  });
});

describe('reserved names', () => {
  it.each(['lumibase', 'lumibase-seo', '1umibase', '1umibase-seo', 'lumlbase', 'official', '0fficial', 'admin', 'api-tools'])(
    '%s is reserved',
    (name) => expect(isReservedName(name)).toBe(true),
  );
  it.each(['acme', 'acme-seo', 'luminous', 'shop-admin-tools'])('%s is free', (name) => expect(isReservedName(name)).toBe(false));
});

describe('typosquat detection', () => {
  it('folds look-alike characters', () => {
    expect(skeleton('acrne')).toBe(skeleton('acme'));
    expect(skeleton('g00gle')).toBe(skeleton('google'));
    expect(skeleton('ac-me')).toBe(skeleton('acme'));
  });

  it('classifies confusable vs one-edit-away names', () => {
    expect(similarity('acrne-seo', 'acme-seo')).toBe('confusable');
    expect(similarity('acme-sso', 'acme-seo')).toBe('similar');
    expect(similarity('acme-seo', 'acme-seo')).toBeNull();
    expect(similarity('ab', 'ac')).toBeNull();
    expect(similarity('acme-forms', 'acme-seo')).toBeNull();
    expect(findSimilar('acme-sso', ['acme-seo', 'other'])).toEqual([{ name: 'acme-seo', similarity: 'similar' }]);
  });

  it('computes edit distance', () => {
    expect(editDistance('kitten', 'sitting')).toBe(3);
    expect(editDistance('', 'abc')).toBe(3);
  });
});

describe('namespaces', () => {
  it('validates namespace shape', () => {
    expect(NAMESPACE_RE.test('acme')).toBe(true);
    expect(NAMESPACE_RE.test('acme-labs')).toBe(true);
    expect(NAMESPACE_RE.test('a')).toBe(false);
    expect(NAMESPACE_RE.test('Acme')).toBe(false);
    expect(NAMESPACE_RE.test('acme--x')).toBe(false);
    expect(NAMESPACE_RE.test('-acme')).toBe(false);
  });

  it('matches ns and ns-* only', () => {
    expect(slugInNamespace('acme', 'acme')).toBe(true);
    expect(slugInNamespace('acme-seo', 'acme')).toBe(true);
    expect(slugInNamespace('ACME-seo', 'acme')).toBe(true);
    expect(slugInNamespace('acmecorp-seo', 'acme')).toBe(false);
    expect(namespacesOverlap('acme', 'acme-labs')).toBe(true);
    expect(namespacesOverlap('acme', 'acmecorp')).toBe(false);
  });
});
