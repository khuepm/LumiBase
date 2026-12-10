/**
 * Extension bundle signing + verification primitives.
 *
 * Pure WebCrypto (no Node or Hono deps) so this module is importable by BOTH
 * the CMS Worker (verify at every load path) and the Node signing CLI
 * (`@lumibase/extension-cli`). Signatures are detached Ed25519 over the raw
 * bundle bytes; the bundle's SHA-256 is carried alongside so a swapped bundle
 * fails the hash check before signature verification even runs.
 *
 * Two algorithms verify: `ed25519`, and the hybrid `ed25519+ml-dsa-65`
 * (Ed25519 AND ML-DSA-65, see `./hybrid.ts`) for keys that must survive a
 * quantum attack on Ed25519. `rsa-pss-sha256` is a recognised algorithm value
 * (the DB column allows it) but verifying it here returns `unsupported-alg`
 * rather than silently passing — an explicit downgrade guard. A second guard
 * binds the algorithm to the key: a hybrid key accepts hybrid signatures only
 * (`hybrid-required`), so the post-quantum half cannot be left out.
 */

import { HYBRID_SIGNATURE_ALG, isHybridPublicKey, verifyHybridSignature } from './hybrid';

export type SignatureAlg = 'ed25519' | typeof HYBRID_SIGNATURE_ALG | 'rsa-pss-sha256';

/** Algorithms a signature can be verified with (what an install may declare). */
export const VERIFIABLE_SIGNATURE_ALGS = ['ed25519', HYBRID_SIGNATURE_ALG] as const;

/** Detached signature metadata carried on a marketplace/registry row. */
export interface BundleSignature {
  sha256: string | null;
  signature: string | null;
  keyId: string | null;
  alg: SignatureAlg | null;
}

/** A publisher key resolved from the env map and/or the DB registry. */
export interface ResolvedKey {
  publicKeyPem: string;
  publisher: string;
  /** Whether this key is trusted to sign official `lumibase-*` extensions. */
  official: boolean;
  revoked: boolean;
}

export type VerifyReason =
  | 'ok'
  | 'missing-fields'
  | 'hash-mismatch'
  | 'unknown-key'
  | 'revoked-key'
  | 'bad-signature'
  | 'unsupported-alg'
  /** The key is hybrid but the signature is not: refused as a downgrade. */
  | 'hybrid-required';

export interface VerifyResult {
  ok: boolean;
  reason: VerifyReason;
  keyId?: string;
  /** Copied from the resolved key on success — used to derive isOfficial. */
  official?: boolean;
}

/** Resolves a keyId to its registered public key, or null if unknown. */
export type KeyResolver = (keyId: string) => Promise<ResolvedKey | null> | ResolvedKey | null;

/** Coerce any byte source into a standalone ArrayBuffer (never Shared). */
function toArrayBuffer(bytes: ArrayBuffer | Uint8Array): ArrayBuffer {
  if (bytes instanceof Uint8Array) {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    return copy.buffer;
  }
  return bytes;
}

/** Hex-encoded SHA-256 of the given bytes. */
export async function sha256Hex(bytes: ArrayBuffer | Uint8Array): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', toArrayBuffer(bytes));
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function pemToDer(pem: string): Uint8Array {
  const body = pem
    .replace(/-----BEGIN [^-]+-----/g, '')
    .replace(/-----END [^-]+-----/g, '')
    .replace(/\s+/g, '');
  return Uint8Array.from(atob(body), (ch) => ch.charCodeAt(0));
}

function b64ToBytes(b64: string): Uint8Array {
  return Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
}

/**
 * Verify a detached Ed25519 signature (base64) over `message`. A hybrid key
 * never verifies here — callers that accept both go through
 * {@link verifyDetachedSignature}.
 */
export async function verifyEd25519(
  publicKeyPem: string,
  signatureB64: string,
  message: ArrayBuffer | Uint8Array,
): Promise<boolean> {
  try {
    if (isHybridPublicKey(publicKeyPem)) return false;
    const der = pemToDer(publicKeyPem);
    const sig = b64ToBytes(signatureB64);
    const key = await crypto.subtle.importKey(
      'spki',
      toArrayBuffer(der),
      { name: 'Ed25519' } as { name: 'Ed25519' },
      false,
      ['verify'],
    );
    return await crypto.subtle.verify(
      { name: 'Ed25519' },
      key,
      toArrayBuffer(sig),
      toArrayBuffer(message),
    );
  } catch {
    return false;
  }
}

export type DetachedVerifyResult = 'ok' | 'bad-signature' | 'unsupported-alg' | 'hybrid-required';

/**
 * Verify a detached signature under the algorithm it declares, applying both
 * downgrade guards. Shared by extension bundles and release-flag manifests.
 * `alg` absent means `ed25519` (envelopes issued before hybrid existed).
 */
export async function verifyDetachedSignature(
  publicKeyPem: string,
  alg: string | null | undefined,
  signatureB64: string,
  message: ArrayBuffer | Uint8Array,
): Promise<DetachedVerifyResult> {
  const declared = alg ?? 'ed25519';
  if (declared !== 'ed25519' && declared !== HYBRID_SIGNATURE_ALG) return 'unsupported-alg';
  const hybridKey = isHybridPublicKey(publicKeyPem);
  if (hybridKey && declared !== HYBRID_SIGNATURE_ALG) return 'hybrid-required';
  const valid =
    declared === HYBRID_SIGNATURE_ALG
      ? hybridKey && (await verifyHybridSignature(publicKeyPem, signatureB64, message))
      : await verifyEd25519(publicKeyPem, signatureB64, message);
  return valid ? 'ok' : 'bad-signature';
}

/**
 * Full bundle verification. Never throws — returns a typed reason so callers can
 * make a fail-closed decision. Order matters: fields → hash → key resolution →
 * algorithm → signature.
 */
export async function verifyBundle(
  bundleBytes: ArrayBuffer | Uint8Array,
  sig: BundleSignature,
  resolveKey: KeyResolver,
): Promise<VerifyResult> {
  if (!sig.sha256 || !sig.signature || !sig.keyId || !sig.alg) {
    return { ok: false, reason: 'missing-fields' };
  }

  const computed = await sha256Hex(bundleBytes);
  if (computed !== sig.sha256) {
    return { ok: false, reason: 'hash-mismatch', keyId: sig.keyId };
  }

  const key = await resolveKey(sig.keyId);
  if (!key) return { ok: false, reason: 'unknown-key', keyId: sig.keyId };
  if (key.revoked) return { ok: false, reason: 'revoked-key', keyId: sig.keyId };

  // Downgrade guards: an algorithm that is not implemented is refused, and a
  // hybrid key refuses anything but a hybrid signature.
  const outcome = await verifyDetachedSignature(key.publicKeyPem, sig.alg, sig.signature, bundleBytes);
  if (outcome !== 'ok') return { ok: false, reason: outcome, keyId: sig.keyId };

  return { ok: true, reason: 'ok', keyId: sig.keyId, official: key.official };
}

/**
 * Derive whether an extension is OFFICIAL. Server-side truth only: the name must
 * be in the reserved `lumibase-` namespace AND the bundle must verify against a
 * key flagged `official`. Never trust a manifest's self-asserted flag.
 */
export function deriveIsOfficial(name: string, result: VerifyResult): boolean {
  return name.startsWith('lumibase-') && result.ok && result.official === true;
}

/** Reserved namespace prefix for first-party extensions. */
export const OFFICIAL_NAMESPACE_PREFIX = 'lumibase-';
