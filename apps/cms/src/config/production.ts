import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';

const SECRET_FILE_VARS = [
  'DATABASE_URL',
  'DATABASE_SYSTEM_URL',
  'REDIS_URL',
  'JWT_SECRET',
  'ENCRYPTION_KEY',
  'S3_ACCESS_KEY',
  'S3_SECRET_KEY',
  'MEILISEARCH_API_KEY',
  'IMGPROXY_KEY',
  'IMGPROXY_SALT',
] as const;

const REQUIRED_PRODUCTION_VARS = [
  'DATABASE_URL',
  'REDIS_URL',
  'JWT_SECRET',
  'ENCRYPTION_KEY',
  'CORS_ALLOWED_ORIGINS',
] as const;

const DEV_SECRET_VALUES = new Set([
  'dev_secret_key',
  'lumibase_dev_key',
  'minioadmin',
  '736563726574',
  'lumibase-cdc-default-encryption-key-do-not-use-in-prod',
]);

export function loadSecretFiles(env: NodeJS.ProcessEnv = process.env): void {
  for (const key of SECRET_FILE_VARS) {
    const fileVar = `${key}_FILE`;
    const filePath = env[fileVar];
    if (!filePath || env[key]) continue;

    const safePath = resolve(filePath);
    // Allow tmpdir for testing
    const isTmpDir = safePath.startsWith(resolve(tmpdir()));

    if (!safePath.startsWith(resolve(process.cwd())) && !safePath.startsWith('/var/run/secrets/') && !isTmpDir) {
        throw new Error(`Access Denied: Path Traversal detected in ${fileVar}`);
    }
    env[key] = readFileSync(filePath, 'utf8').trim();
  }
}

export function isProductionEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NODE_ENV === 'production' || env.LUMIBASE_ENV === 'production';
}

export function validateProductionConfig(env: NodeJS.ProcessEnv = process.env): void {
  if (!isProductionEnv(env)) return;

  const errors: string[] = [];

  for (const key of REQUIRED_PRODUCTION_VARS) {
    if (!env[key]?.trim()) {
      errors.push(`${key} is required in production.`);
    }
  }

  if (env.LUMIBASE_DEV_AUTH === 'true') {
    errors.push('LUMIBASE_DEV_AUTH must not be true in production.');
  }

  // Extension hot reload (#754) imports code pushed by `lumibase-ext dev` —
  // local development only. Fail the start rather than silently ignore it.
  const extDev = env.LUMIBASE_EXTENSION_DEV?.trim().toLowerCase();
  if (extDev === '1' || extDev === 'true') {
    errors.push('LUMIBASE_EXTENSION_DEV must not be enabled in production (extension hot reload is local-development only).');
  }

  for (const key of ['JWT_SECRET', 'ENCRYPTION_KEY', 'S3_ACCESS_KEY', 'S3_SECRET_KEY', 'MEILISEARCH_API_KEY']) {
    const value = env[key];
    if (value && DEV_SECRET_VALUES.has(value)) {
      errors.push(`${key} uses a development/default value.`);
    }
  }

  // Key-encryption keys. Every configured key must be a valid
  // AES-GCM key and not a dev/default value; the ACTIVE one — the key new
  // ciphertext is written under — must be 256-bit, because Grover's algorithm
  // halves the effective strength of a symmetric key (AES-128 → ~64 bits).
  // Shorter keys stay readable as retired keys so data can be rewrapped.
  const keys = collectEncryptionKeys(env);
  for (const { name, value } of keys.values()) {
    if (name !== 'ENCRYPTION_KEY' && DEV_SECRET_VALUES.has(value)) {
      errors.push(`${name} uses a development/default value.`);
    }
    if (aesKeyBits(value) === null) {
      errors.push(`${name} must be a base64-encoded AES key: 256-bit for the active key, 128 or 192-bit only for retired keys.`);
    }
  }

  const activeKeyId = resolveActiveEncryptionKeyId(env, keys);
  const explicitActive = env.ENCRYPTION_ACTIVE_KEY_ID?.trim();
  if (explicitActive && !keys.has(explicitActive)) {
    errors.push(
      explicitActive === 'v0'
        ? "ENCRYPTION_ACTIVE_KEY_ID='v0' has no matching ENCRYPTION_KEY."
        : `ENCRYPTION_ACTIVE_KEY_ID='${explicitActive}' has no matching ENCRYPTION_KEY_${explicitActive}.`,
    );
  }
  const active = keys.get(activeKeyId);
  const activeBits = active ? aesKeyBits(active.value) : null;
  if (active && activeBits !== null && activeBits < 256) {
    errors.push(
      `${active.name} is the active encryption key but is only ${activeBits}-bit; the active key must be 256-bit. ` +
        'Do not replace it in place (existing ciphertext would become unreadable): add a new key with ' +
        '`openssl rand -base64 32` as ENCRYPTION_KEY_<id>, set ENCRYPTION_ACTIVE_KEY_ID=<id>, and keep the old key configured for as long as any data still references it.',
    );
  }

  // Password hashing defaults. A typo here does not fail at runtime: the
  // hasher silently falls back to the default scheme / clamps the cost, so
  // the operator believes one policy is in force while another is.
  const hashScheme = env.PASSWORD_HASH_SCHEME;
  if (hashScheme !== undefined && hashScheme !== '' && hashScheme !== 'scrypt' && hashScheme !== 'pbkdf2') {
    errors.push("PASSWORD_HASH_SCHEME must be 'scrypt' or 'pbkdf2' (unset = scrypt on Node/Docker).");
  }
  const iterationsRaw = env.PASSWORD_PBKDF2_ITERATIONS;
  if (iterationsRaw !== undefined && iterationsRaw !== '') {
    const iterations = /^\d+$/.test(iterationsRaw.trim()) ? Number.parseInt(iterationsRaw.trim(), 10) : NaN;
    if (!Number.isInteger(iterations) || iterations < MIN_PBKDF2_ITERATIONS || iterations > MAX_PBKDF2_ITERATIONS) {
      errors.push(
        `PASSWORD_PBKDF2_ITERATIONS must be an integer between ${MIN_PBKDF2_ITERATIONS} and ${MAX_PBKDF2_ITERATIONS}.`,
      );
    }
  }

  // TLS on internal hops (CMS → Redis / object storage / search / image proxy /
  // the system database role). Reported as warnings by default because the
  // bundled Compose and Helm stacks run those hops inside a private network;
  // LUMIBASE_INTERNAL_TLS=enforce turns each plaintext hop into a start failure.
  const internalTls = internalTlsMode(env);
  if (internalTls === 'invalid') {
    errors.push("LUMIBASE_INTERNAL_TLS must be 'enforce', 'warn' or 'off'.");
  } else if (internalTls === 'enforce') {
    for (const hop of plaintextInternalHops(env)) {
      errors.push(`${hop.message} (LUMIBASE_INTERNAL_TLS=enforce).`);
    }
  }

  const databaseUrl = env.DATABASE_URL;
  const databaseSslMode = env.DATABASE_SSL_MODE?.trim().toLowerCase();
  if (databaseUrl && databaseSslMode !== 'disable' && !hasRequiredSslMode(databaseUrl)) {
    errors.push('DATABASE_URL must include sslmode=require, sslmode=verify-ca, or sslmode=verify-full in production. Set DATABASE_SSL_MODE=disable only for private test stacks without DB TLS.');
  }

  if (env.CORS_ALLOWED_ORIGINS?.split(',').map((origin) => origin.trim()).includes('*')) {
    errors.push('CORS_ALLOWED_ORIGINS must not contain * in production.');
  }

  if (errors.length > 0) {
    throw new Error(`Invalid production configuration:\n- ${errors.join('\n- ')}`);
  }
}

/**
 * Things production accepts but an operator should know about: retired
 * encryption keys shorter than 256-bit, PBKDF2 chosen where memory-hard scrypt
 * is available, and internal hops without TLS. `serve.ts` logs them at start;
 * `lumibase doctor --security` reports the same as findings.
 */
export function productionConfigWarnings(env: NodeJS.ProcessEnv = process.env): string[] {
  if (!isProductionEnv(env)) return [];
  const warnings: string[] = [];

  const keys = collectEncryptionKeys(env);
  const activeKeyId = resolveActiveEncryptionKeyId(env, keys);
  for (const [keyId, { name, value }] of keys) {
    const bits = aesKeyBits(value);
    if (keyId !== activeKeyId && bits !== null && bits < 256) {
      warnings.push(`${name} is a retired ${bits}-bit encryption key. Keep it while any data still references it (item fields can be re-wrapped, TOTP seeds cannot) and remove it only once nothing does.`);
    }
  }

  if (env.PASSWORD_HASH_SCHEME === 'pbkdf2') {
    warnings.push('PASSWORD_HASH_SCHEME=pbkdf2: new password hashes are not memory-hard. Unset it to use scrypt (the Node/Docker default) unless this database is also served by Cloudflare Workers.');
  }

  if (internalTlsMode(env) === 'warn') {
    for (const hop of plaintextInternalHops(env)) {
      warnings.push(`${hop.message}. Set LUMIBASE_INTERNAL_TLS=enforce once every hop uses TLS, or LUMIBASE_INTERNAL_TLS=off to accept a private network.`);
    }
  }
  return warnings;
}

/** PBKDF2 cost bounds — the same as `services/auth/password.ts`. */
const MIN_PBKDF2_ITERATIONS = 100_000;
const MAX_PBKDF2_ITERATIONS = 2_000_000;

interface ConfiguredKey {
  /** The variable the key came from, for messages. */
  name: string;
  value: string;
}

/**
 * Configured encryption keys by key id — the same resolution as the runtime's
 * `collectKeys` (`packages/runtime/src/adapters/shared-keys.ts`): the legacy
 * `ENCRYPTION_KEY` is `v0` unless `ENCRYPTION_KEY_v0` overrides it.
 */
function collectEncryptionKeys(env: NodeJS.ProcessEnv): Map<string, ConfiguredKey> {
  const keys = new Map<string, ConfiguredKey>();
  const legacy = env.ENCRYPTION_KEY?.trim();
  if (legacy) keys.set('v0', { name: 'ENCRYPTION_KEY', value: legacy });
  for (const [name, value] of Object.entries(env)) {
    if (!value || !name.startsWith('ENCRYPTION_KEY_') || name.endsWith('_FILE')) continue;
    const keyId = name.slice('ENCRYPTION_KEY_'.length);
    if (keyId) keys.set(keyId, { name, value: value.trim() });
  }
  return keys;
}

/** Mirrors the runtime's `resolveActiveKeyId`. */
function resolveActiveEncryptionKeyId(env: NodeJS.ProcessEnv, keys: Map<string, ConfiguredKey>): string {
  const explicit = env.ENCRYPTION_ACTIVE_KEY_ID?.trim();
  if (explicit) return explicit;
  if (keys.size === 1) return [...keys.keys()][0]!;
  return 'v0';
}

/** Size in bits of a canonical base64 AES key, or null when it is not one. */
function aesKeyBits(value: string): 128 | 192 | 256 | null {
  try {
    const normalized = value.trim();
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(normalized)) return null;
    const raw = Buffer.from(normalized, 'base64');
    if (raw.toString('base64') !== normalized) return null;
    if (raw.byteLength === 16) return 128;
    if (raw.byteLength === 24) return 192;
    if (raw.byteLength === 32) return 256;
    return null;
  } catch {
    return null;
  }
}

export type InternalTlsMode = 'enforce' | 'warn' | 'off';

function internalTlsMode(env: NodeJS.ProcessEnv): InternalTlsMode | 'invalid' {
  const raw = env.LUMIBASE_INTERNAL_TLS?.trim().toLowerCase();
  if (!raw) return 'warn';
  return raw === 'enforce' || raw === 'warn' || raw === 'off' ? raw : 'invalid';
}

export interface PlaintextHop {
  /** The variable that configures the hop. */
  key: string;
  message: string;
}

/**
 * Internal hops configured without TLS. A hop that is unset, or that points at
 * this host (loopback or a unix socket), is not reported. `DATABASE_URL` has
 * its own, always-enforced rule and is not repeated here.
 */
export function plaintextInternalHops(env: NodeJS.ProcessEnv = process.env): PlaintextHop[] {
  const hops: PlaintextHop[] = [];

  const systemUrl = env.DATABASE_SYSTEM_URL?.trim();
  if (
    systemUrl &&
    env.DATABASE_SSL_MODE?.trim().toLowerCase() !== 'disable' &&
    !isLocalEndpoint(systemUrl) &&
    !hasRequiredSslMode(systemUrl)
  ) {
    hops.push({
      key: 'DATABASE_SYSTEM_URL',
      message: 'DATABASE_SYSTEM_URL has no sslmode=require, verify-ca or verify-full',
    });
  }

  const redisUrl = env.REDIS_URL?.trim();
  if (redisUrl && !isLocalEndpoint(redisUrl) && schemeOf(redisUrl) !== 'rediss:') {
    hops.push({ key: 'REDIS_URL', message: 'REDIS_URL does not use TLS (rediss://)' });
  }

  for (const key of ['S3_ENDPOINT', 'MEILISEARCH_HOST', 'IMGPROXY_URL'] as const) {
    const value = env[key]?.trim();
    if (value && !isLocalEndpoint(value) && schemeOf(value) !== 'https:') {
      hops.push({ key, message: `${key} does not use TLS (https://)` });
    }
  }
  return hops;
}

function schemeOf(value: string): string | null {
  try {
    return new URL(value).protocol.toLowerCase();
  } catch {
    return null;
  }
}

/** Loopback hosts and unix sockets never leave the machine. */
function isLocalEndpoint(value: string): boolean {
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (!host) return true; // e.g. postgres:///db?host=/var/run/postgresql
    return host === 'localhost' || host === '::1' || /^127\./.test(host);
  } catch {
    return false;
  }
}

function hasRequiredSslMode(databaseUrl: string): boolean {
  try {
    const url = new URL(databaseUrl);
    return ['require', 'verify-ca', 'verify-full'].includes(
      url.searchParams.get('sslmode')?.toLowerCase() ?? '',
    );
  } catch {
    return false;
  }
}
