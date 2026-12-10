import { generateKeyPairSync, sign as nodeSign, type KeyObject } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  deriveIsOfficial,
  generateHybridKeyPair,
  HYBRID_SIGNATURE_ALG,
  HYBRID_SIGNATURE_BYTES,
  isHybridPublicKey,
  sha256Hex,
  signHybrid,
  verifyBundle,
  type BundleSignature,
  type ResolvedKey,
} from '@lumibase/contracts/extensions';

function makeKeypair(): { pem: string; privateKey: KeyObject } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  return { pem, privateKey };
}

async function sign(bundle: Uint8Array, privateKey: KeyObject): Promise<string> {
  // `Buffer` is `any` under @cloudflare/workers-types v5, so `.toString('base64')`
  // does not type-check here. Go through the Web-standard btoa path instead.
  const sig = new Uint8Array(nodeSign(null, bundle, privateKey));
  return btoa(String.fromCharCode(...sig));
}

const bundle = new TextEncoder().encode('export default {};');

describe('verifyBundle reason matrix', () => {
  it('returns ok for a valid official signature', async () => {
    const { pem, privateKey } = makeKeypair();
    const sig: BundleSignature = {
      sha256: await sha256Hex(bundle),
      signature: await sign(bundle, privateKey),
      keyId: 'k1',
      alg: 'ed25519',
    };
    const key: ResolvedKey = { publicKeyPem: pem, publisher: 'LumiBase', official: true, revoked: false };
    const r = await verifyBundle(bundle, sig, () => key);
    expect(r).toMatchObject({ ok: true, reason: 'ok', official: true });
  });

  it('missing-fields when any field absent', async () => {
    const r = await verifyBundle(bundle, { sha256: null, signature: null, keyId: null, alg: null }, () => null);
    expect(r.reason).toBe('missing-fields');
  });

  it('hash-mismatch when the bundle was swapped', async () => {
    const { pem, privateKey } = makeKeypair();
    const sig: BundleSignature = {
      sha256: await sha256Hex(new TextEncoder().encode('different')),
      signature: await sign(bundle, privateKey),
      keyId: 'k1',
      alg: 'ed25519',
    };
    const key: ResolvedKey = { publicKeyPem: pem, publisher: 'x', official: true, revoked: false };
    expect((await verifyBundle(bundle, sig, () => key)).reason).toBe('hash-mismatch');
  });

  it('unknown-key when the resolver returns null', async () => {
    const { privateKey } = makeKeypair();
    const sig: BundleSignature = {
      sha256: await sha256Hex(bundle),
      signature: await sign(bundle, privateKey),
      keyId: 'missing',
      alg: 'ed25519',
    };
    expect((await verifyBundle(bundle, sig, () => null)).reason).toBe('unknown-key');
  });

  it('revoked-key when the key is revoked', async () => {
    const { pem, privateKey } = makeKeypair();
    const sig: BundleSignature = {
      sha256: await sha256Hex(bundle),
      signature: await sign(bundle, privateKey),
      keyId: 'k1',
      alg: 'ed25519',
    };
    const key: ResolvedKey = { publicKeyPem: pem, publisher: 'x', official: true, revoked: true };
    expect((await verifyBundle(bundle, sig, () => key)).reason).toBe('revoked-key');
  });

  it('unsupported-alg rejects rsa-pss (downgrade guard)', async () => {
    const { pem, privateKey } = makeKeypair();
    const sig: BundleSignature = {
      sha256: await sha256Hex(bundle),
      signature: await sign(bundle, privateKey),
      keyId: 'k1',
      alg: 'rsa-pss-sha256',
    };
    const key: ResolvedKey = { publicKeyPem: pem, publisher: 'x', official: true, revoked: false };
    expect((await verifyBundle(bundle, sig, () => key)).reason).toBe('unsupported-alg');
  });

  it('bad-signature when signed by a different key', async () => {
    const { privateKey } = makeKeypair();
    const other = makeKeypair();
    const sig: BundleSignature = {
      sha256: await sha256Hex(bundle),
      signature: await sign(bundle, privateKey),
      keyId: 'k1',
      alg: 'ed25519',
    };
    const key: ResolvedKey = { publicKeyPem: other.pem, publisher: 'x', official: true, revoked: false };
    expect((await verifyBundle(bundle, sig, () => key)).reason).toBe('bad-signature');
  });
});

describe('hybrid signatures (ed25519+ml-dsa-65)', () => {
  const resolved = (publicKeyPem: string): ResolvedKey => ({ publicKeyPem, publisher: 'x', official: true, revoked: false });
  const b64 = (bytes: Uint8Array) => btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(''));
  const raw = (s: string) => Uint8Array.from(atob(s), (ch) => ch.charCodeAt(0));
  const firstBlock = (pem: string) => pem.slice(0, pem.indexOf('-----END') + pem.slice(pem.indexOf('-----END')).indexOf('\n') + 1);

  async function hybridSig(privateKeyPem: string, patch: Partial<BundleSignature> = {}): Promise<BundleSignature> {
    return {
      sha256: await sha256Hex(bundle),
      signature: await signHybrid(privateKeyPem, bundle),
      keyId: 'k-hybrid',
      alg: HYBRID_SIGNATURE_ALG,
      ...patch,
    };
  }

  it('verifies when both components are valid', async () => {
    const pair = await generateHybridKeyPair();
    expect(isHybridPublicKey(pair.publicKeyPem)).toBe(true);
    const sig = await hybridSig(pair.privateKeyPem);
    expect(raw(sig.signature!).length).toBe(HYBRID_SIGNATURE_BYTES);
    expect(await verifyBundle(bundle, sig, () => resolved(pair.publicKeyPem))).toMatchObject({ ok: true, reason: 'ok', official: true });
  });

  it('accepts the two public key blocks in either order', async () => {
    const pair = await generateHybridKeyPair();
    const ed = firstBlock(pair.publicKeyPem);
    const swapped = pair.publicKeyPem.slice(ed.length) + ed;
    expect((await verifyBundle(bundle, await hybridSig(pair.privateKeyPem), () => resolved(swapped))).ok).toBe(true);
  });

  it.each([
    ['the Ed25519 half', 5],
    ['the ML-DSA half', 64 + 100],
  ])('refuses a signature with %s altered', async (_label, at) => {
    const pair = await generateHybridKeyPair();
    const sig = await hybridSig(pair.privateKeyPem);
    const bytes = raw(sig.signature!);
    bytes[at] = bytes[at]! ^ 0xff;
    const r = await verifyBundle(bundle, { ...sig, signature: b64(bytes) }, () => resolved(pair.publicKeyPem));
    expect(r.reason).toBe('bad-signature');
  });

  it('refuses a hybrid signature made by one right and one wrong key', async () => {
    const pair = await generateHybridKeyPair();
    const other = await generateHybridKeyPair();
    const good = raw((await hybridSig(pair.privateKeyPem)).signature!);
    const bad = raw((await hybridSig(other.privateKeyPem)).signature!);
    for (const mixed of [
      new Uint8Array([...good.subarray(0, 64), ...bad.subarray(64)]),
      new Uint8Array([...bad.subarray(0, 64), ...good.subarray(64)]),
    ]) {
      const r = await verifyBundle(bundle, await hybridSig(pair.privateKeyPem, { signature: b64(mixed) }), () => resolved(pair.publicKeyPem));
      expect(r.reason).toBe('bad-signature');
    }
  });

  it('hybrid-required: a hybrid key refuses a plain Ed25519 signature (downgrade guard)', async () => {
    const pair = await generateHybridKeyPair();
    const hybrid = raw((await hybridSig(pair.privateKeyPem)).signature!);
    // Even the genuine Ed25519 half, presented as an `ed25519` signature.
    const sig = await hybridSig(pair.privateKeyPem, { alg: 'ed25519', signature: b64(hybrid.subarray(0, 64)) });
    expect((await verifyBundle(bundle, sig, () => resolved(pair.publicKeyPem))).reason).toBe('hybrid-required');
  });

  it('the Ed25519 half is not a plain Ed25519 signature over the bundle (domain separation)', async () => {
    const pair = await generateHybridKeyPair();
    const hybrid = raw((await hybridSig(pair.privateKeyPem)).signature!);
    const sig = await hybridSig(pair.privateKeyPem, { alg: 'ed25519', signature: b64(hybrid.subarray(0, 64)) });
    const edOnly = resolved(firstBlock(pair.publicKeyPem));
    expect(isHybridPublicKey(edOnly.publicKeyPem)).toBe(false);
    expect((await verifyBundle(bundle, sig, () => edOnly)).reason).toBe('bad-signature');
  });

  it('refuses a hybrid signature under an Ed25519-only key', async () => {
    const pair = await generateHybridKeyPair();
    const edOnly = resolved(firstBlock(pair.publicKeyPem));
    expect((await verifyBundle(bundle, await hybridSig(pair.privateKeyPem), () => edOnly)).reason).toBe('bad-signature');
  });

  it('refuses a key with a malformed or duplicated second block instead of falling back to Ed25519', async () => {
    const pair = await generateHybridKeyPair();
    const ed = firstBlock(pair.publicKeyPem);
    for (const pem of [ed + ed, `${ed}-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----\n`]) {
      expect(isHybridPublicKey(pem)).toBe(true);
      expect((await verifyBundle(bundle, await hybridSig(pair.privateKeyPem), () => resolved(pem))).ok).toBe(false);
    }
  });

  it('refuses a signature over other bytes', async () => {
    const pair = await generateHybridKeyPair();
    const other = new TextEncoder().encode('export default { evil: true };');
    const sig = await hybridSig(pair.privateKeyPem, { sha256: await sha256Hex(other) });
    expect((await verifyBundle(other, sig, () => resolved(pair.publicKeyPem))).reason).toBe('bad-signature');
  });
});

describe('deriveIsOfficial', () => {
  const okOfficial = { ok: true, reason: 'ok' as const, official: true };
  const okThirdParty = { ok: true, reason: 'ok' as const, official: false };

  it('true only for lumibase-* signed by an official key', () => {
    expect(deriveIsOfficial('lumibase-pageview-counter', okOfficial)).toBe(true);
  });
  it('false for a non-namespaced name even if official-signed', () => {
    expect(deriveIsOfficial('analytics-panel', okOfficial)).toBe(false);
  });
  it('false for lumibase-* signed by a non-official key', () => {
    expect(deriveIsOfficial('lumibase-evil', okThirdParty)).toBe(false);
  });
  it('false when verification failed', () => {
    expect(deriveIsOfficial('lumibase-x', { ok: false, reason: 'bad-signature' })).toBe(false);
  });
});
