/**
 * Hybrid (classical + post-quantum) detached signatures: Ed25519 **and**
 * ML-DSA-65 (FIPS 204) over the same message. Used for extension bundles and
 * release-flag manifests, the two places where a forged signature runs code
 * or switches features on an instance.
 *
 * A hybrid signature verifies only when BOTH components verify, so it stays
 * unforgeable as long as either algorithm does: Ed25519 covers a flaw in the
 * young ML-DSA implementations, ML-DSA covers a quantum attack on Ed25519.
 *
 * Wire format
 *   algorithm  `ed25519+ml-dsa-65`
 *   public key two SPKI `PUBLIC KEY` PEM blocks in one string, in either
 *              order: Ed25519 (RFC 8410) and ML-DSA-65 (RFC 9881).
 *   signature  base64( ed25519 signature (64 bytes) ‖ ML-DSA-65 signature
 *              (3309 bytes) )
 *   message    both components sign `HYBRID_DOMAIN ‖ message`, never the bare
 *              message. The prefix makes the components inseparable: the
 *              Ed25519 half of a hybrid signature is not a valid plain
 *              `ed25519` signature over the same bytes, so it cannot be cut
 *              out and replayed against a verifier that expects Ed25519 only.
 *
 * Downgrade rule (enforced by the callers through {@link isHybridPublicKey}):
 * a key that carries an ML-DSA component accepts hybrid signatures only. A
 * plain Ed25519 signature under such a key is refused, otherwise an attacker
 * who can forge Ed25519 would simply leave the post-quantum half out.
 *
 * Pure WebCrypto + `@noble/post-quantum` (loaded on first use), so the module
 * runs unchanged on Node, Cloudflare Workers and in the browser.
 */

export const HYBRID_SIGNATURE_ALG = 'ed25519+ml-dsa-65' as const;

const ED25519_SIGNATURE_BYTES = 64;
const ML_DSA_65_SIGNATURE_BYTES = 3309;
const ML_DSA_65_PUBLIC_KEY_BYTES = 1952;
const ML_DSA_65_SEED_BYTES = 32;
const ML_DSA_65_SECRET_KEY_BYTES = 4032;
/** Total decoded length of a hybrid signature. */
export const HYBRID_SIGNATURE_BYTES = ED25519_SIGNATURE_BYTES + ML_DSA_65_SIGNATURE_BYTES;

/** Domain separator both components sign in front of the message. */
const HYBRID_DOMAIN = new TextEncoder().encode(`LumiBase hybrid signature v1\0${HYBRID_SIGNATURE_ALG}\0`);

const hex = (s: string): Uint8Array => Uint8Array.from(s.match(/../g) ?? [], (b) => Number.parseInt(b, 16));

/** SPKI header of an Ed25519 public key (RFC 8410), followed by 32 key bytes. */
const ED25519_SPKI_PREFIX = hex('302a300506032b6570032100');
/** SPKI header of an ML-DSA-65 public key (RFC 9881), followed by 1952 key bytes. */
const ML_DSA_65_SPKI_PREFIX = hex('308207b2300b0609608648016503040312038207a100');
/** PKCS#8 header of an Ed25519 private key, followed by the 32-byte seed. */
const ED25519_PKCS8_PREFIX = hex('302e020100300506032b657004220420');
/** PKCS#8 header up to the ML-DSA-65 AlgorithmIdentifier (the length and key follow). */
const ML_DSA_65_ALGORITHM_ID = hex('300b06096086480165030403 12'.replace(/\s/g, ''));
/** PKCS#8 header of a seed-only ML-DSA-65 private key (RFC 9881), followed by the 32-byte seed. */
const ML_DSA_65_PKCS8_SEED_PREFIX = hex('3034020100300b060960864801650304031204228020');

function startsWith(bytes: Uint8Array, prefix: Uint8Array): boolean {
  if (bytes.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) if (bytes[i] !== prefix[i]) return false;
  return true;
}

function indexOf(bytes: Uint8Array, needle: Uint8Array): number {
  outer: for (let i = 0; i + needle.length <= bytes.length; i++) {
    for (let j = 0; j < needle.length; j++) if (bytes[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function toBytes(message: ArrayBuffer | Uint8Array): Uint8Array {
  return message instanceof Uint8Array ? message : new Uint8Array(message);
}

/** A standalone ArrayBuffer copy (WebCrypto refuses SharedArrayBuffer views). */
function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function b64ToBytes(b64: string): Uint8Array | null {
  try {
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return null;
    return Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
  } catch {
    return null;
  }
}

function bytesToB64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function toPem(label: string, der: Uint8Array): string {
  const body = bytesToB64(der).match(/.{1,64}/g)?.join('\n') ?? '';
  return `-----BEGIN ${label}-----\n${body}\n-----END ${label}-----\n`;
}

/** Decode every PEM block with the given label; malformed blocks are skipped. */
function pemBlocks(pem: string, label: string): Uint8Array[] {
  const out: Uint8Array[] = [];
  const re = new RegExp(`-----BEGIN ${label}-----([A-Za-z0-9+/=\\s]+)-----END ${label}-----`, 'g');
  for (const match of pem.matchAll(re)) {
    const der = b64ToBytes((match[1] ?? '').replace(/\s+/g, ''));
    if (der) out.push(der);
  }
  return out;
}

interface HybridPublicKey {
  /** Ed25519 SPKI DER. */
  ed25519Spki: Uint8Array;
  /** Raw ML-DSA-65 public key (1952 bytes). */
  mlDsa65: Uint8Array;
}

function parseHybridPublicKey(pem: string): HybridPublicKey | null {
  let ed25519Spki: Uint8Array | null = null;
  let mlDsa65: Uint8Array | null = null;
  const blocks = pemBlocks(pem, 'PUBLIC KEY');
  // Exactly one key of each kind: a third block, or two of a kind, is refused
  // rather than guessed at.
  if (blocks.length !== 2) return null;
  for (const der of blocks) {
    if (startsWith(der, ED25519_SPKI_PREFIX) && der.length === ED25519_SPKI_PREFIX.length + 32) {
      if (ed25519Spki) return null;
      ed25519Spki = der;
    } else if (
      startsWith(der, ML_DSA_65_SPKI_PREFIX) &&
      der.length === ML_DSA_65_SPKI_PREFIX.length + ML_DSA_65_PUBLIC_KEY_BYTES
    ) {
      if (mlDsa65) return null;
      mlDsa65 = der.subarray(ML_DSA_65_SPKI_PREFIX.length);
    } else {
      return null;
    }
  }
  return ed25519Spki && mlDsa65 ? { ed25519Spki, mlDsa65 } : null;
}

/**
 * Whether a registered public key demands hybrid signatures: true as soon as
 * the PEM carries more than one key block or an ML-DSA key, even a malformed
 * one. Erring towards "hybrid" is the safe side — such a key then fails
 * closed instead of silently verifying its Ed25519 block alone.
 */
export function isHybridPublicKey(publicKeyPem: string): boolean {
  const blocks = pemBlocks(publicKeyPem, 'PUBLIC KEY');
  if (blocks.length > 1) return true;
  return blocks.some((der) => indexOf(der, ML_DSA_65_ALGORITHM_ID) !== -1);
}

async function mlDsa65() {
  const { ml_dsa65 } = await import('@noble/post-quantum/ml-dsa.js');
  return ml_dsa65;
}

/**
 * Verify a hybrid signature (base64) over `message`. True only when the
 * Ed25519 AND the ML-DSA-65 component both verify. Never throws.
 */
export async function verifyHybridSignature(
  publicKeyPem: string,
  signatureB64: string,
  message: ArrayBuffer | Uint8Array,
): Promise<boolean> {
  try {
    const key = parseHybridPublicKey(publicKeyPem);
    const signature = b64ToBytes(signatureB64);
    if (!key || !signature || signature.length !== HYBRID_SIGNATURE_BYTES) return false;
    const bound = concat(HYBRID_DOMAIN, toBytes(message));

    const edKey = await crypto.subtle.importKey(
      'spki',
      toArrayBuffer(key.ed25519Spki),
      { name: 'Ed25519' },
      false,
      ['verify'],
    );
    const edOk = await crypto.subtle.verify(
      { name: 'Ed25519' },
      edKey,
      toArrayBuffer(signature.subarray(0, ED25519_SIGNATURE_BYTES)),
      toArrayBuffer(bound),
    );
    // Both halves are always checked, so which one failed is not observable.
    const pqOk = (await mlDsa65()).verify(signature.slice(ED25519_SIGNATURE_BYTES), bound, key.mlDsa65.slice());
    return edOk && pqOk;
  } catch {
    return false;
  }
}

export interface HybridKeyPair {
  /** Two `PUBLIC KEY` blocks: Ed25519, then ML-DSA-65. */
  publicKeyPem: string;
  /** Two `PRIVATE KEY` (PKCS#8) blocks: Ed25519, then ML-DSA-65 (seed form). */
  privateKeyPem: string;
}

/**
 * Generate a hybrid key pair. Both halves use the standard encodings (RFC 8410,
 * RFC 9881 seed-only), so each block can be read by OpenSSL 3.5+ / Node 24+.
 */
export async function generateHybridKeyPair(): Promise<HybridKeyPair> {
  const edSeed = crypto.getRandomValues(new Uint8Array(32));
  const pqSeed = crypto.getRandomValues(new Uint8Array(ML_DSA_65_SEED_BYTES));
  const edPkcs8 = concat(ED25519_PKCS8_PREFIX, edSeed);
  const edPublic = await ed25519PublicFromPkcs8(edPkcs8);
  const pqPublic = (await mlDsa65()).keygen(pqSeed).publicKey;
  return {
    publicKeyPem:
      toPem('PUBLIC KEY', concat(ED25519_SPKI_PREFIX, edPublic)) +
      toPem('PUBLIC KEY', concat(ML_DSA_65_SPKI_PREFIX, pqPublic)),
    privateKeyPem:
      toPem('PRIVATE KEY', edPkcs8) + toPem('PRIVATE KEY', concat(ML_DSA_65_PKCS8_SEED_PREFIX, pqSeed)),
  };
}

async function ed25519PublicFromPkcs8(pkcs8: Uint8Array): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('pkcs8', toArrayBuffer(pkcs8), { name: 'Ed25519' }, true, ['sign']);
  // Workers types `exportKey` as `ArrayBuffer | JsonWebKey` for every format.
  const { x } = (await crypto.subtle.exportKey('jwk', key)) as { x?: string };
  if (!x) throw new Error('Ed25519 key has no public component');
  const raw = b64ToBytes(x.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(x.length / 4) * 4, '='));
  if (!raw || raw.length !== 32) throw new Error('Ed25519 public key is malformed');
  return raw;
}

/**
 * The ML-DSA-65 secret key from a PKCS#8 block. RFC 9881 allows three forms of
 * the inner key: the 32-byte seed, the expanded key, or both — all are read.
 */
async function mlDsa65SecretKey(pkcs8: Uint8Array): Promise<Uint8Array> {
  const at = indexOf(pkcs8, ML_DSA_65_ALGORITHM_ID);
  if (at === -1) throw new Error('not an ML-DSA-65 private key');
  const rest = pkcs8.subarray(at + ML_DSA_65_ALGORITHM_ID.length);
  const seedTag = hex('8020');
  const seedInSequence = hex('0420');
  const expandedTag = hex('04820fc0');
  const seedAt = indexOf(rest.subarray(0, 12), seedTag);
  if (seedAt !== -1 && rest.length === seedAt + 2 + ML_DSA_65_SEED_BYTES) {
    return (await mlDsa65()).keygen(rest.slice(seedAt + 2)).secretKey;
  }
  const bothAt = indexOf(rest.subarray(0, 16), seedInSequence);
  if (bothAt !== -1 && rest.length > bothAt + 2 + ML_DSA_65_SEED_BYTES + ML_DSA_65_SECRET_KEY_BYTES) {
    return (await mlDsa65()).keygen(rest.slice(bothAt + 2, bothAt + 2 + ML_DSA_65_SEED_BYTES)).secretKey;
  }
  const expandedAt = indexOf(rest.subarray(0, 16), expandedTag);
  if (expandedAt !== -1 && rest.length === expandedAt + 4 + ML_DSA_65_SECRET_KEY_BYTES) {
    return rest.slice(expandedAt + 4);
  }
  throw new Error('unsupported ML-DSA-65 private key encoding');
}

/**
 * Sign `message` with a hybrid private key (the two PKCS#8 blocks written by
 * {@link generateHybridKeyPair} or `manifest.mjs keygen --hybrid`). Returns the
 * base64 signature. Throws when the PEM is not a hybrid private key.
 */
export async function signHybrid(privateKeyPem: string, message: ArrayBuffer | Uint8Array): Promise<string> {
  const blocks = pemBlocks(privateKeyPem, 'PRIVATE KEY');
  const edPkcs8 = blocks.find((der) => startsWith(der, ED25519_PKCS8_PREFIX));
  const pqPkcs8 = blocks.find((der) => indexOf(der, ML_DSA_65_ALGORITHM_ID) !== -1);
  if (blocks.length !== 2 || !edPkcs8 || !pqPkcs8) {
    throw new Error('a hybrid private key holds exactly one Ed25519 and one ML-DSA-65 PRIVATE KEY block');
  }
  const bound = concat(HYBRID_DOMAIN, toBytes(message));
  const edKey = await crypto.subtle.importKey('pkcs8', toArrayBuffer(edPkcs8), { name: 'Ed25519' }, false, ['sign']);
  const edSig = new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, edKey, toArrayBuffer(bound)));
  const pqSig = (await mlDsa65()).sign(bound, await mlDsa65SecretKey(pqPkcs8));
  return bytesToB64(concat(edSig, pqSig));
}
