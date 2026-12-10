/**
 * Hybrid (classical + post-quantum) signature encoding for extension bundles
 * (ADR-016 item 3).
 *
 * A hybrid signature is an Ed25519 signature AND an ML-DSA-65 (FIPS 204)
 * signature over the same bundle bytes. It is valid only when both verify, so
 * forging one takes breaking both algorithms.
 *
 * Wire formats — no new columns, both fit the existing text fields:
 *   - public key:  two `PUBLIC KEY` (SPKI) PEM blocks in one string, one
 *                  Ed25519 and one ML-DSA-65, in either order;
 *   - signature:   `<base64 Ed25519>.<base64 ML-DSA-65>`.
 *
 * This module only parses. It has no dependency, so importing it costs
 * nothing; the ML-DSA implementation is loaded on demand by the verifier.
 */

export const HYBRID_SIGNATURE_ALG = 'ed25519+ml-dsa-65' as const;

/**
 * ML-DSA context string (FIPS 204 §5.2). Binds the post-quantum half to this
 * use, so a signature made for a bundle is not valid for anything else the
 * same key may sign later.
 */
export const BUNDLE_SIGNATURE_CONTEXT = 'lumibase-ext-bundle-v1';

export const ED25519_PUBLIC_KEY_BYTES = 32;
export const ED25519_SIGNATURE_BYTES = 64;
export const ML_DSA_65_PUBLIC_KEY_BYTES = 1952;
export const ML_DSA_65_SIGNATURE_BYTES = 3309;
export const ML_DSA_65_SEED_BYTES = 32;

/** SPKI DER header of an Ed25519 public key (RFC 8410), before the 32 key bytes. */
export const ED25519_SPKI_PREFIX = hex('302a300506032b6570032100');
/** SPKI DER header of an ML-DSA-65 public key (RFC 9881, OID 2.16.840.1.101.3.4.3.18). */
export const ML_DSA_65_SPKI_PREFIX = hex('308207b2300b0609608648016503040312038207a100');
/** PKCS#8 DER header of an ML-DSA-65 private key in its seed-only form (RFC 9881). */
export const ML_DSA_65_PKCS8_SEED_PREFIX = hex('3034020100300b060960864801650304031204228020');

function hex(value: string): Uint8Array {
  const out = new Uint8Array(value.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(value.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function startsWith(bytes: Uint8Array, prefix: Uint8Array): boolean {
  if (bytes.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) if (bytes[i] !== prefix[i]) return false;
  return true;
}

function b64ToBytes(b64: string): Uint8Array | null {
  try {
    return Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
  } catch {
    return null;
  }
}

export function bytesToB64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary);
}

/** DER bodies of every PEM block carrying `label`, in document order. */
export function pemBlocks(pem: string, label: string): Uint8Array[] {
  const re = new RegExp(`-----BEGIN ${label}-----([A-Za-z0-9+/=\\s]*)-----END ${label}-----`, 'g');
  const out: Uint8Array[] = [];
  for (const match of pem.matchAll(re)) {
    const der = b64ToBytes(match[1]!.replace(/\s+/g, ''));
    if (der) out.push(der);
  }
  return out;
}

export function toPem(label: string, der: Uint8Array): string {
  const body = bytesToB64(der).replace(/(.{64})/g, '$1\n').trimEnd();
  return `-----BEGIN ${label}-----\n${body}\n-----END ${label}-----\n`;
}

export function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

export interface PublisherPublicKey {
  /** SPKI DER of the Ed25519 key, or null when the PEM has none. */
  ed25519Spki: Uint8Array | null;
  /** Raw ML-DSA-65 public key, or null for a classical-only publisher key. */
  mlDsa65: Uint8Array | null;
}

/**
 * Read a publisher key PEM. Returns null when it is not exactly one Ed25519
 * key, optionally with exactly one ML-DSA-65 key — an unknown or duplicated
 * block is refused rather than ignored.
 */
export function parsePublisherPublicKey(pem: string): PublisherPublicKey | null {
  const blocks = pemBlocks(pem, 'PUBLIC KEY');
  let ed25519Spki: Uint8Array | null = null;
  let mlDsa65: Uint8Array | null = null;
  for (const der of blocks) {
    if (startsWith(der, ED25519_SPKI_PREFIX) && der.length === ED25519_SPKI_PREFIX.length + ED25519_PUBLIC_KEY_BYTES) {
      if (ed25519Spki) return null;
      ed25519Spki = der;
    } else if (
      startsWith(der, ML_DSA_65_SPKI_PREFIX) &&
      der.length === ML_DSA_65_SPKI_PREFIX.length + ML_DSA_65_PUBLIC_KEY_BYTES
    ) {
      if (mlDsa65) return null;
      mlDsa65 = der.slice(ML_DSA_65_SPKI_PREFIX.length);
    } else {
      return null;
    }
  }
  if (!ed25519Spki) return null;
  return { ed25519Spki, mlDsa65 };
}

/** True when the publisher key carries a post-quantum half. */
export function isHybridPublicKey(pem: string): boolean {
  return parsePublisherPublicKey(pem)?.mlDsa65 != null;
}

export interface HybridSignatureParts {
  ed25519: Uint8Array;
  mlDsa65: Uint8Array;
}

export function formatHybridSignature(parts: HybridSignatureParts): string {
  return `${bytesToB64(parts.ed25519)}.${bytesToB64(parts.mlDsa65)}`;
}

/** Split a hybrid signature; null unless both halves have their exact length. */
export function parseHybridSignature(signature: string): HybridSignatureParts | null {
  const parts = signature.split('.');
  if (parts.length !== 2) return null;
  const ed25519 = b64ToBytes(parts[0]!);
  const mlDsa65 = b64ToBytes(parts[1]!);
  if (!ed25519 || ed25519.length !== ED25519_SIGNATURE_BYTES) return null;
  if (!mlDsa65 || mlDsa65.length !== ML_DSA_65_SIGNATURE_BYTES) return null;
  return { ed25519, mlDsa65 };
}

/** The 32-byte ML-DSA-65 seed from a seed-only PKCS#8 DER, or null. */
export function mlDsa65SeedFromPkcs8(der: Uint8Array): Uint8Array | null {
  if (!startsWith(der, ML_DSA_65_PKCS8_SEED_PREFIX)) return null;
  if (der.length !== ML_DSA_65_PKCS8_SEED_PREFIX.length + ML_DSA_65_SEED_BYTES) return null;
  return der.slice(ML_DSA_65_PKCS8_SEED_PREFIX.length);
}
