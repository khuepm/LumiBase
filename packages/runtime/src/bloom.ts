/**
 * Bloom filter arithmetic shared by the Cloudflare adapter and the Durable
 * Object that stores the bits (#1183). Worker-safe: no Node built-ins.
 */

/** `m = -n ln p / (ln 2)^2` bits, `k = (m / n) ln 2` hash functions. */
export function bloomParameters(capacity: number, errorRate: number): { bits: number; hashes: number } {
  if (!(capacity >= 1) || !Number.isFinite(capacity)) throw new RangeError('capacity must be >= 1');
  if (!(errorRate > 0 && errorRate < 1)) throw new RangeError('errorRate must be in (0, 1)');
  const bits = Math.ceil((-capacity * Math.log(errorRate)) / Math.LN2 ** 2);
  const hashes = Math.max(1, Math.round((bits / capacity) * Math.LN2));
  return { bits, hashes };
}

/** Words of one member's hash: `[h1, h2, shard]`, each an unsigned 32-bit integer. */
export type MemberHash = readonly [h1: number, h2: number, shard: number];

const encoder = new TextEncoder();

function rotl(x: number, r: number): number {
  return (x << r) | (x >>> (32 - r));
}

function fmix(value: number): number {
  let h = value;
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  return h ^ (h >>> 16);
}

/** MurmurHash3 x86 32-bit. Not cryptographic; a crafted collision only costs a lookup. */
function murmur3(bytes: Uint8Array, seed: number): number {
  let h = seed;
  const blocks = bytes.length & ~3;
  const mixK = (k: number) => Math.imul(rotl(Math.imul(k, 0xcc9e2d51), 15), 0x1b873593);
  for (let i = 0; i < blocks; i += 4) {
    const k = bytes[i]! | (bytes[i + 1]! << 8) | (bytes[i + 2]! << 16) | (bytes[i + 3]! << 24);
    h = (Math.imul(rotl(h ^ mixK(k), 13), 5) + 0xe6546b64) | 0;
  }
  let tail = 0;
  for (let i = bytes.length - 1; i >= blocks; i -= 1) tail = (tail << 8) | bytes[i]!;
  if (blocks < bytes.length) h ^= mixK(tail);
  return fmix(h ^ bytes.length) >>> 0;
}

export function hashMember(member: string): MemberHash {
  const bytes = encoder.encode(member);
  return [murmur3(bytes, 0x9747b28c), murmur3(bytes, 0x3c6ef372), murmur3(bytes, 0x1b56c4e9)];
}

/** Bit index of hash function `i`: double hashing, `(h1 + i * h2) mod m`. */
export function bitPosition(h1: number, h2: number, i: number, bits: number): number {
  return (h1 + i * ((h2 | 1) >>> 0)) % bits;
}

/** Number of set bits. */
export function popcount(bytes: Uint8Array): number {
  let total = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    let b = bytes[i]!;
    b -= (b >> 1) & 0x55;
    b = (b & 0x33) + ((b >> 2) & 0x33);
    total += (b + (b >> 4)) & 0x0f;
  }
  return total;
}
