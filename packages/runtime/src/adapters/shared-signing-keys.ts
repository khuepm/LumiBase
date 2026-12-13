import type {
  PrivateSigningJwk,
  PublicSigningJwk,
  SigningKeyProvider,
} from '../interfaces/signing-keys';

/**
 * Platform-neutral signing-key resolution, shared by both adapters:
 *
 * - `TOKEN_SIGNING_KEY_<keyId>`   → an EC P-256 key as a JWK JSON string. The
 *   suffix is the `kid`. A key that only verifies may omit the private `d`.
 * - `TOKEN_SIGNING_ACTIVE_KEY_ID` → which key signs. Unset: none does, and the
 *   configured keys are only published.
 *
 * There is deliberately no "the only key is active" default, unlike encryption
 * keys: configuring a key and signing with it are two rollout steps, so every
 * node and every outside verifier can hold the key before a token needs it.
 */

export const SIGNING_KEY_PREFIX = 'TOKEN_SIGNING_KEY_';
export const SIGNING_ACTIVE_ID_VAR = 'TOKEN_SIGNING_ACTIVE_KEY_ID';

/** 32 bytes, base64url, unpadded: the size of every P-256 coordinate. */
const P256_FIELD = /^[A-Za-z0-9_-]{43}$/;

type ParsedSigningKey = { publicJwk: PublicSigningJwk; d?: string };

/**
 * Parse one configured key. Returns `null` for anything that is not an EC P-256
 * JWK. Fields are copied one by one, so nothing else in the JSON (a foreign
 * `kid`, `alg` or `key_ops`, the private `d`) reaches the public half.
 */
export function parseSigningKey(keyId: string, raw: string): ParsedSigningKey | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const { kty, crv, x, y, d } = value as Record<string, unknown>;
  if (kty !== 'EC' || crv !== 'P-256') return null;
  if (typeof x !== 'string' || !P256_FIELD.test(x)) return null;
  if (typeof y !== 'string' || !P256_FIELD.test(y)) return null;
  if (d !== undefined && (typeof d !== 'string' || !P256_FIELD.test(d))) return null;
  return {
    publicJwk: { kty, crv, x, y, kid: keyId, alg: 'ES256', use: 'sig' },
    ...(d === undefined ? {} : { d }),
  };
}

/** Raw configured keys by id. `*_FILE` indirections are resolved beforehand. */
export function collectSigningKeys(env: Record<string, unknown>): Map<string, string> {
  const keys = new Map<string, string>();
  for (const [name, value] of Object.entries(env)) {
    if (!name.startsWith(SIGNING_KEY_PREFIX) || name.endsWith('_FILE')) continue;
    const keyId = name.slice(SIGNING_KEY_PREFIX.length);
    if (!keyId || typeof value !== 'string' || !value.trim()) continue;
    keys.set(keyId, value.trim());
  }
  return keys;
}

/** {@link SigningKeyProvider} over an env-like record. Keys parse on first use. */
export class EnvSigningKeyProvider implements SigningKeyProvider {
  private readonly raw: Map<string, string>;
  private readonly activeKeyId: string | null;
  private readonly parsed = new Map<string, ParsedSigningKey | null>();

  constructor(env: Record<string, unknown>) {
    this.raw = collectSigningKeys(env);
    const active = env[SIGNING_ACTIVE_ID_VAR];
    this.activeKeyId = (typeof active === 'string' && active.trim()) || null;
  }

  private resolve(keyId: string): ParsedSigningKey | null {
    const cached = this.parsed.get(keyId);
    if (cached !== undefined) return cached;
    const raw = this.raw.get(keyId);
    // Unknown ids come from token headers; do not let them grow the cache.
    if (raw === undefined) return null;
    const key = parseSigningKey(keyId, raw);
    this.parsed.set(keyId, key);
    return key;
  }

  async getActiveKey(): Promise<PrivateSigningJwk | null> {
    if (!this.activeKeyId) return null;
    const key = this.resolve(this.activeKeyId);
    if (!key?.d) {
      throw new Error(
        `SigningKeyProvider: active key '${this.activeKeyId}' is missing, malformed or has no private part`,
      );
    }
    return { ...key.publicJwk, d: key.d };
  }

  async getVerificationKey(keyId: string): Promise<PublicSigningJwk | null> {
    return this.resolve(keyId)?.publicJwk ?? null;
  }

  async listPublicKeys(): Promise<PublicSigningJwk[]> {
    return [...this.raw.keys()].flatMap((keyId) => this.resolve(keyId)?.publicJwk ?? []);
  }
}
