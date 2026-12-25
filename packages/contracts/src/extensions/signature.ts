/**
 * Extension bundle signing + verification primitives.
 *
 * Pure WebCrypto (no Node or Hono deps) so this module is importable by BOTH
 * the CMS Worker (verify at every load path) and the Node signing CLI
 * (`@lumibase/extension-cli`). Signatures are detached Ed25519 over the raw
 * bundle bytes; the bundle's SHA-256 is carried alongside so a swapped bundle
 * fails the hash check before signature verification even runs.
 *
 * Two algorithms are implemented: `ed25519`, and the hybrid
 * `ed25519+ml-dsa-65` (ADR-017), which needs an Ed25519 AND an ML-DSA-65
 * signature to verify. `rsa-pss-sha256` is a recognised algorithm value (the
 * DB column allows it) but verifying it here returns `unsupported-alg` rather
 * than silently passing — an explicit downgrade guard.
 *
 * The algorithm must match the publisher key: a key that carries an ML-DSA-65
 * half only verifies hybrid signatures. Otherwise anyone able to forge Ed25519
 * could strip the post-quantum half and relabel the signature `ed25519`.
 */

import {
  BUNDLE_SIGNATURE_CONTEXT,
  HYBRID_SIGNATURE_ALG,
  parseHybridSignature,
  parsePublisherPublicKey,
} from './hybrid';

export type SignatureAlg = 'ed25519' | typeof HYBRID_SIGNATURE_ALG | 'rsa-pss-sha256';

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
  /** The bundle could not be downloaded, so nothing was checked. */
  | 'bundle-unavailable'
  | 'hash-mismatch'
  | 'unknown-key'
  | 'revoked-key'
  | 'bad-signature'
  | 'unsupported-alg';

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

/** Verify a detached Ed25519 signature (base64) over `message`. */
export async function verifyEd25519(
  publicKeyPem: string,
  signatureB64: string,
  message: ArrayBuffer | Uint8Array,
): Promise<boolean> {
  try {
    return await verifyEd25519Raw(pemToDer(publicKeyPem), b64ToBytes(signatureB64), message);
  } catch {
    return false;
  }
}

async function verifyEd25519Raw(
  der: Uint8Array,
  sig: Uint8Array,
  message: ArrayBuffer | Uint8Array,
): Promise<boolean> {
  try {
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

/**
 * Verify an ML-DSA-65 signature over `message`. The implementation is loaded
 * on demand so a deployment with no hybrid key never evaluates it.
 */
async function verifyMlDsa65(
  publicKey: Uint8Array,
  signature: Uint8Array,
  message: ArrayBuffer | Uint8Array,
): Promise<boolean> {
  try {
    const { ml_dsa65 } = await import('@noble/post-quantum/ml-dsa.js');
    const msg = message instanceof Uint8Array ? message : new Uint8Array(message);
    return ml_dsa65.verify(signature, msg, publicKey, {
      context: new TextEncoder().encode(BUNDLE_SIGNATURE_CONTEXT),
    });
  } catch {
    return false;
  }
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

  // Downgrade guard: an algorithm that is not implemented is refused, and so
  // is one that does not match the key — a hybrid key never verifies a
  // classical-only signature, and a classical key cannot verify a hybrid one.
  if (sig.alg !== 'ed25519' && sig.alg !== HYBRID_SIGNATURE_ALG) {
    return { ok: false, reason: 'unsupported-alg', keyId: sig.keyId };
  }
  const publicKey = parsePublisherPublicKey(key.publicKeyPem);
  const hybridKey = publicKey?.mlDsa65 != null;
  const hybrid = sig.alg === HYBRID_SIGNATURE_ALG;
  if (hybrid !== hybridKey) {
    return { ok: false, reason: 'unsupported-alg', keyId: sig.keyId };
  }

  let valid: boolean;
  if (hybrid && publicKey?.ed25519Spki && publicKey.mlDsa65) {
    const parts = parseHybridSignature(sig.signature);
    // Both halves are always checked, so the result does not say which failed.
    const classical = parts ? await verifyEd25519Raw(publicKey.ed25519Spki, parts.ed25519, bundleBytes) : false;
    const postQuantum = parts ? await verifyMlDsa65(publicKey.mlDsa65, parts.mlDsa65, bundleBytes) : false;
    valid = classical && postQuantum;
  } else {
    valid = await verifyEd25519(key.publicKeyPem, sig.signature, bundleBytes);
  }
  if (!valid) return { ok: false, reason: 'bad-signature', keyId: sig.keyId };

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
