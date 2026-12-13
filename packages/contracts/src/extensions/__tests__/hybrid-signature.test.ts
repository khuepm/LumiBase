import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  BUNDLE_SIGNATURE_CONTEXT,
  HYBRID_SIGNATURE_ALG,
  ML_DSA_65_SPKI_PREFIX,
  bytesToB64,
  concatBytes,
  formatHybridSignature,
  isHybridPublicKey,
  parseHybridSignature,
  parsePublisherPublicKey,
  toPem,
} from '../hybrid';
import { sha256Hex, verifyBundle, type BundleSignature, type ResolvedKey } from '../signature';

const bundle = new TextEncoder().encode('export default {};');
const context = new TextEncoder().encode(BUNDLE_SIGNATURE_CONTEXT);

interface HybridKey {
  edPem: string;
  edPrivate: CryptoKey;
  pqPem: string;
  pqSecret: Uint8Array;
}

async function makeHybridKey(): Promise<HybridKey> {
  const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const spki = new Uint8Array(await crypto.subtle.exportKey('spki', pair.publicKey));
  const pq = ml_dsa65.keygen();
  return {
    edPem: toPem('PUBLIC KEY', spki),
    edPrivate: pair.privateKey,
    pqPem: toPem('PUBLIC KEY', concatBytes(ML_DSA_65_SPKI_PREFIX, pq.publicKey)),
    pqSecret: pq.secretKey,
  };
}

function resolved(publicKeyPem: string): ResolvedKey {
  return { publicKeyPem, publisher: 'Acme', official: true, revoked: false };
}

async function edSign(key: HybridKey, message: Uint8Array = bundle): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, key.edPrivate, new Uint8Array(message)));
}

function pqSign(key: HybridKey, message: Uint8Array = bundle, ctx: Uint8Array = context): Uint8Array {
  return ml_dsa65.sign(message, key.pqSecret, { context: ctx });
}

async function meta(signature: string, alg: BundleSignature['alg']): Promise<BundleSignature> {
  return { sha256: await sha256Hex(bundle), signature, keyId: 'k1', alg };
}

describe('hybrid publisher key parsing', () => {
  let key: HybridKey;
  beforeAll(async () => {
    key = await makeHybridKey();
  });

  it('reads both halves in either order', () => {
    for (const pem of [key.edPem + key.pqPem, key.pqPem + key.edPem]) {
      const parsed = parsePublisherPublicKey(pem);
      expect(parsed?.ed25519Spki).toHaveLength(44);
      expect(parsed?.mlDsa65).toHaveLength(1952);
      expect(isHybridPublicKey(pem)).toBe(true);
    }
  });

  it('treats a lone Ed25519 key as classical', () => {
    expect(parsePublisherPublicKey(key.edPem)).toMatchObject({ mlDsa65: null });
    expect(isHybridPublicKey(key.edPem)).toBe(false);
  });

  it('refuses duplicated, unknown or missing blocks', () => {
    const unknown = toPem('PUBLIC KEY', new Uint8Array([0x30, 0x03, 0x02, 0x01, 0x00]));
    expect(parsePublisherPublicKey(key.edPem + key.edPem)).toBeNull();
    expect(parsePublisherPublicKey(key.edPem + key.pqPem + key.pqPem)).toBeNull();
    expect(parsePublisherPublicKey(key.pqPem)).toBeNull();
    expect(parsePublisherPublicKey(key.edPem + unknown)).toBeNull();
  });

  it('round-trips a hybrid signature and refuses wrong lengths', async () => {
    const parts = { ed25519: await edSign(key), mlDsa65: pqSign(key) };
    const parsed = parseHybridSignature(formatHybridSignature(parts));
    expect(parsed?.ed25519).toEqual(parts.ed25519);
    expect(parsed?.mlDsa65).toEqual(parts.mlDsa65);
    expect(parseHybridSignature(bytesToB64(parts.ed25519))).toBeNull();
    expect(parseHybridSignature(`${bytesToB64(parts.ed25519)}.${bytesToB64(parts.mlDsa65.slice(1))}`)).toBeNull();
    expect(parseHybridSignature('not base64!.also not')).toBeNull();
  });
});

describe('verifyBundle with a hybrid key', () => {
  let key: HybridKey;
  let hybridPem: string;
  beforeAll(async () => {
    key = await makeHybridKey();
    hybridPem = key.edPem + key.pqPem;
  });

  it('accepts a signature whose two halves both verify', async () => {
    const signature = formatHybridSignature({ ed25519: await edSign(key), mlDsa65: pqSign(key) });
    const r = await verifyBundle(bundle, await meta(signature, HYBRID_SIGNATURE_ALG), () => resolved(hybridPem));
    expect(r).toMatchObject({ ok: true, reason: 'ok', official: true });
  });

  it('refuses a valid Ed25519 signature relabelled `ed25519` (stripped post-quantum half)', async () => {
    const signature = bytesToB64(await edSign(key));
    const r = await verifyBundle(bundle, await meta(signature, 'ed25519'), () => resolved(hybridPem));
    expect(r).toMatchObject({ ok: false, reason: 'unsupported-alg' });
  });

  it('refuses a hybrid signature against a classical-only key', async () => {
    const signature = formatHybridSignature({ ed25519: await edSign(key), mlDsa65: pqSign(key) });
    const r = await verifyBundle(bundle, await meta(signature, HYBRID_SIGNATURE_ALG), () => resolved(key.edPem));
    expect(r).toMatchObject({ ok: false, reason: 'unsupported-alg' });
  });

  it('fails when only the Ed25519 half is valid', async () => {
    const other = await makeHybridKey();
    const signature = formatHybridSignature({ ed25519: await edSign(key), mlDsa65: pqSign(other) });
    const r = await verifyBundle(bundle, await meta(signature, HYBRID_SIGNATURE_ALG), () => resolved(hybridPem));
    expect(r).toMatchObject({ ok: false, reason: 'bad-signature' });
  });

  it('fails when only the ML-DSA half is valid', async () => {
    const other = await makeHybridKey();
    const signature = formatHybridSignature({ ed25519: await edSign(other), mlDsa65: pqSign(key) });
    const r = await verifyBundle(bundle, await meta(signature, HYBRID_SIGNATURE_ALG), () => resolved(hybridPem));
    expect(r).toMatchObject({ ok: false, reason: 'bad-signature' });
  });

  it('fails when the ML-DSA half was made under another context', async () => {
    const elsewhere = new TextEncoder().encode('some-other-protocol');
    const signature = formatHybridSignature({ ed25519: await edSign(key), mlDsa65: pqSign(key, bundle, elsewhere) });
    const r = await verifyBundle(bundle, await meta(signature, HYBRID_SIGNATURE_ALG), () => resolved(hybridPem));
    expect(r).toMatchObject({ ok: false, reason: 'bad-signature' });
  });

  it('fails on a malformed hybrid signature', async () => {
    const r = await verifyBundle(bundle, await meta(bytesToB64(await edSign(key)), HYBRID_SIGNATURE_ALG), () => resolved(hybridPem));
    expect(r).toMatchObject({ ok: false, reason: 'bad-signature' });
  });

  it('still verifies a classical signature against a classical key', async () => {
    const r = await verifyBundle(bundle, await meta(bytesToB64(await edSign(key)), 'ed25519'), () => resolved(key.edPem));
    expect(r).toMatchObject({ ok: true, reason: 'ok' });
  });
});
