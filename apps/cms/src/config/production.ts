import { createECDH, createPublicKey } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { SIGNING_ACTIVE_ID_VAR, SIGNING_KEY_PREFIX, parseSigningKey } from '@lumibase/runtime';

const SECRET_FILE_VARS = [
  'DATABASE_URL',
  'DATABASE_SYSTEM_URL',
  'DATABASE_READ_URL',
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

/**
 * Shortest `JWT_SECRET` a production start accepts. Tokens are signed with
 * HS256, and RFC 7518 §3.2 requires an HMAC-SHA256 key of at least 256 bits;
 * 32 characters is also the floor `lumibase security check` reports as
 * `jwt-secret-short` (`packages/cli/src/security/checks.ts`).
 */
export const MIN_JWT_SECRET_LENGTH = 32;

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

  // A short signing secret can be brute-forced offline from any issued token.
  // A known default is already reported above, so it is not reported twice.
  const jwtSecret = env.JWT_SECRET?.trim();
  if (jwtSecret && !DEV_SECRET_VALUES.has(jwtSecret) && jwtSecret.length < MIN_JWT_SECRET_LENGTH) {
    errors.push(
      `JWT_SECRET must be at least ${MIN_JWT_SECRET_LENGTH} characters in production (it is ${jwtSecret.length}). Generate one with \`openssl rand -base64 48\`.`,
    );
  }

  const encryptionKey = env.ENCRYPTION_KEY;
  if (encryptionKey && !isValidAesGcmKey(encryptionKey)) {
    errors.push('ENCRYPTION_KEY must be a base64-encoded 128, 192, or 256-bit AES key.');
  }

  // Validate any versioned encryption keys (ENCRYPTION_KEY_<id>) used for
  // key rotation. Each must be a valid AES-GCM key and not a dev/default value,
  // and the active key id (if set) must resolve to a configured key.
  const versionedKeyIds = new Set<string>();
  for (const [name, value] of Object.entries(env)) {
    if (!value || !name.startsWith('ENCRYPTION_KEY_') || name.endsWith('_FILE')) continue;
    if (name === 'ENCRYPTION_KEY_FILE') continue;
    const keyId = name.slice('ENCRYPTION_KEY_'.length);
    if (!keyId) continue;
    versionedKeyIds.add(keyId);
    if (DEV_SECRET_VALUES.has(value)) {
      errors.push(`${name} uses a development/default value.`);
    }
    if (!isValidAesGcmKey(value)) {
      errors.push(`${name} must be a base64-encoded 128, 192, or 256-bit AES key.`);
    }
  }

  const activeKeyId = env.ENCRYPTION_ACTIVE_KEY_ID?.trim();
  if (activeKeyId && activeKeyId !== 'v0' && !versionedKeyIds.has(activeKeyId)) {
    errors.push(
      `ENCRYPTION_ACTIVE_KEY_ID='${activeKeyId}' has no matching ENCRYPTION_KEY_${activeKeyId}.`,
    );
  }

  errors.push(...tokenSigningKeyErrors(env));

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
 * Check every `TOKEN_SIGNING_KEY_<id>` (or its `_FILE`) and the active id.
 * Messages name the variable only: the value is a private key.
 */
function tokenSigningKeyErrors(env: NodeJS.ProcessEnv): string[] {
  const errors: string[] = [];
  const canSign = new Map<string, boolean>();

  for (const [name, value] of Object.entries(env)) {
    if (!value || !name.startsWith(SIGNING_KEY_PREFIX)) continue;
    const isFile = name.endsWith('_FILE');
    const target = isFile ? name.slice(0, -'_FILE'.length) : name;
    if (isFile && env[target]) continue; // The direct variable wins.
    const keyId = target.slice(SIGNING_KEY_PREFIX.length);

    let raw = value;
    if (isFile) {
      try {
        raw = readFileSync(value, 'utf8');
      } catch {
        errors.push(`${name} points to a file that cannot be read.`);
        continue;
      }
    }
    const key = keyId ? parseSigningKey(keyId, raw.trim()) : null;
    if (!key || !isUsableP256Key(key)) {
      errors.push(`${name} must be an EC P-256 key as a JWK JSON string, with matching x, y and d.`);
      continue;
    }
    canSign.set(keyId, key.d !== undefined);
  }

  const activeId = env[SIGNING_ACTIVE_ID_VAR]?.trim();
  if (activeId && !canSign.get(activeId)) {
    errors.push(
      `${SIGNING_ACTIVE_ID_VAR}='${activeId}' needs a valid ${SIGNING_KEY_PREFIX}${activeId} that includes the private part (d).`,
    );
  }
  const hs256 = env.SESSION_TOKEN_HS256?.trim().toLowerCase();
  if (hs256 && hs256 !== 'accept' && hs256 !== 'reject') {
    errors.push(`SESSION_TOKEN_HS256 must be 'accept' or 'reject' (got '${env.SESSION_TOKEN_HS256}').`);
  }
  if (hs256 === 'reject' && !activeId) {
    errors.push(`SESSION_TOKEN_HS256=reject needs ${SIGNING_ACTIVE_ID_VAR}: otherwise no session token could verify.`);
  }
  return errors;
}

/** The point is on the curve and, for a private key, `d` really produces it. */
function isUsableP256Key({ publicJwk, d }: NonNullable<ReturnType<typeof parseSigningKey>>): boolean {
  try {
    const { kty, crv, x, y } = publicJwk;
    createPublicKey({ key: { kty, crv, x, y }, format: 'jwk' });
    if (d === undefined) return true;
    // Re-derive the public point from `d` alone: a JWK import may not compare them.
    const ecdh = createECDH('prime256v1');
    ecdh.setPrivateKey(Buffer.from(d, 'base64url'));
    const point = ecdh.getPublicKey();
    return (
      point.subarray(1, 33).toString('base64url') === x &&
      point.subarray(33).toString('base64url') === y
    );
  } catch {
    return false;
  }
}

function isValidAesGcmKey(value: string): boolean {
  try {
    const normalized = value.trim();
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(normalized)) return false;
    const raw = Buffer.from(normalized, 'base64');
    return [16, 24, 32].includes(raw.byteLength) && raw.toString('base64') === normalized;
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
