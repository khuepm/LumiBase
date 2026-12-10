import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';

import { loadSecretFiles, plaintextInternalHops, productionConfigWarnings, validateProductionConfig } from '../production';

const VALID_KEY = Buffer.alloc(32, 1).toString('base64');

function validEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'production',
    LUMIBASE_ENV: 'production',
    DATABASE_URL: 'postgresql://user:pass@db.example.com:5432/lumibase?sslmode=require',
    REDIS_URL: 'rediss://redis.example.com:6379',
    JWT_SECRET: 'prod-jwt-secret-with-enough-entropy',
    ENCRYPTION_KEY: VALID_KEY,
    CORS_ALLOWED_ORIGINS: 'https://studio.example.com',
    ...extra,
  };
}

describe('production config validation', () => {
  it('accepts a hardened production environment', () => {
    expect(() => validateProductionConfig(validEnv())).not.toThrow();
  });

  it('fails when required production values are missing', () => {
    expect(() => validateProductionConfig(validEnv({ ENCRYPTION_KEY: '' }))).toThrow(
      /ENCRYPTION_KEY is required/,
    );
  });

  it('rejects development auth and default secrets', () => {
    expect(() =>
      validateProductionConfig(
        validEnv({
          LUMIBASE_DEV_AUTH: 'true',
          JWT_SECRET: 'dev_secret_key',
        }),
      ),
    ).toThrow(/LUMIBASE_DEV_AUTH must not be true/);
  });

  it('requires database TLS unless explicitly disabled', () => {
    expect(() =>
      validateProductionConfig(
        validEnv({
          DATABASE_URL: 'postgresql://user:pass@db.example.com:5432/lumibase',
        }),
      ),
    ).toThrow(/DATABASE_URL must include sslmode/);

    expect(() =>
      validateProductionConfig(
        validEnv({
          DATABASE_URL: 'postgresql://user:pass@postgres:5432/lumibase',
          DATABASE_SSL_MODE: 'disable',
        }),
      ),
    ).not.toThrow();
  });

  it('loads supported secrets from *_FILE variables', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lumibase-config-'));
    const secretPath = join(dir, 'jwt_secret');
    writeFileSync(secretPath, 'secret-from-file\n');

    const env: NodeJS.ProcessEnv = { JWT_SECRET_FILE: secretPath };
    loadSecretFiles(env);

    expect(env.JWT_SECRET).toBe('secret-from-file');
    rmSync(dir, { recursive: true, force: true });
  });

  it('rejects path traversal attempts in *_FILE variables', () => {
    const env: NodeJS.ProcessEnv = { JWT_SECRET_FILE: '../../../../../../etc/passwd' };
    expect(() => loadSecretFiles(env)).toThrow(/Access Denied: Path Traversal detected/);
  });
});

describe('encryption key size (active key must be 256-bit)', () => {
  const KEY_128 = Buffer.alloc(16, 2).toString('base64');
  const KEY_192 = Buffer.alloc(24, 3).toString('base64');

  it.each([
    ['128-bit', KEY_128],
    ['192-bit', KEY_192],
  ])('refuses a %s ENCRYPTION_KEY when it is the active key', (_label, key) => {
    expect(() => validateProductionConfig(validEnv({ ENCRYPTION_KEY: key }))).toThrow(
      /ENCRYPTION_KEY is the active encryption key but is only \d+-bit/,
    );
  });

  it('accepts a short legacy key once a 256-bit key is active, and warns about it', () => {
    const env = validEnv({ ENCRYPTION_KEY: KEY_128, ENCRYPTION_KEY_v1: VALID_KEY, ENCRYPTION_ACTIVE_KEY_ID: 'v1' });
    expect(() => validateProductionConfig(env)).not.toThrow();
    expect(productionConfigWarnings(env)).toEqual([expect.stringMatching(/ENCRYPTION_KEY is a retired 128-bit encryption key/)]);
  });

  it('refuses a short versioned key that is active', () => {
    expect(() =>
      validateProductionConfig(validEnv({ ENCRYPTION_KEY_v1: KEY_192, ENCRYPTION_ACTIVE_KEY_ID: 'v1' })),
    ).toThrow(/ENCRYPTION_KEY_v1 is the active encryption key but is only 192-bit/);
  });

  it('without ENCRYPTION_ACTIVE_KEY_ID the legacy key is active when several are configured', () => {
    expect(() => validateProductionConfig(validEnv({ ENCRYPTION_KEY: KEY_128, ENCRYPTION_KEY_v1: VALID_KEY }))).toThrow(
      /ENCRYPTION_KEY is the active encryption key/,
    );
  });

  it('still refuses a key that is not an AES key, and an active id without a key', () => {
    expect(() => validateProductionConfig(validEnv({ ENCRYPTION_KEY: 'not-base64!' }))).toThrow(/must be a base64-encoded AES key/);
    expect(() => validateProductionConfig(validEnv({ ENCRYPTION_ACTIVE_KEY_ID: 'v9' }))).toThrow(/no matching ENCRYPTION_KEY_v9/);
  });

  it('applies none of this outside production', () => {
    expect(() => validateProductionConfig({ ENCRYPTION_KEY: KEY_128 })).not.toThrow();
    expect(productionConfigWarnings({ ENCRYPTION_KEY: KEY_128 })).toEqual([]);
  });
});

describe('password hashing settings', () => {
  it.each(['argon2', 'SCRYPT', 'bcrypt'])('refuses PASSWORD_HASH_SCHEME=%s instead of silently using the default', (scheme) => {
    expect(() => validateProductionConfig(validEnv({ PASSWORD_HASH_SCHEME: scheme }))).toThrow(/PASSWORD_HASH_SCHEME must be/);
  });

  it.each(['50000', '2000001', '600k', '1e6', '-1'])('refuses PASSWORD_PBKDF2_ITERATIONS=%s', (iterations) => {
    expect(() => validateProductionConfig(validEnv({ PASSWORD_PBKDF2_ITERATIONS: iterations }))).toThrow(
      /PASSWORD_PBKDF2_ITERATIONS must be an integer between 100000 and 2000000/,
    );
  });

  it('accepts the supported schemes and an in-range cost; warns when PBKDF2 is chosen', () => {
    expect(() => validateProductionConfig(validEnv({ PASSWORD_HASH_SCHEME: 'scrypt' }))).not.toThrow();
    const env = validEnv({ PASSWORD_HASH_SCHEME: 'pbkdf2', PASSWORD_PBKDF2_ITERATIONS: '600000' });
    expect(() => validateProductionConfig(env)).not.toThrow();
    expect(productionConfigWarnings(env)).toEqual([expect.stringMatching(/not memory-hard/)]);
    expect(productionConfigWarnings(validEnv())).toEqual([]);
  });
});

describe('TLS on internal hops', () => {
  const plaintext = {
    REDIS_URL: 'redis://redis:6379',
    S3_ENDPOINT: 'http://minio:9000',
    MEILISEARCH_HOST: 'http://meilisearch:7700',
    IMGPROXY_URL: 'http://imgproxy:8080',
    DATABASE_SYSTEM_URL: 'postgresql://sys:pass@postgres:5432/lumibase',
  };

  it('lists every plaintext hop', () => {
    expect(plaintextInternalHops(validEnv(plaintext)).map((h) => h.key).sort()).toEqual(Object.keys(plaintext).sort());
  });

  it('does not list TLS hops, loopback hops or unset hops', () => {
    expect(
      plaintextInternalHops(
        validEnv({
          REDIS_URL: 'rediss://redis.example.com:6380',
          S3_ENDPOINT: 'https://s3.example.com',
          MEILISEARCH_HOST: 'http://127.0.0.1:7700',
          IMGPROXY_URL: 'http://localhost:8080',
          DATABASE_SYSTEM_URL: 'postgresql://sys:pass@db.example.com/lumibase?sslmode=verify-full',
        }),
      ),
    ).toEqual([]);
    expect(plaintextInternalHops(validEnv({ REDIS_URL: 'redis://[::1]:6379' }))).toEqual([]);
  });

  it('DATABASE_SSL_MODE=disable covers the system database URL too', () => {
    const env = validEnv({ DATABASE_SYSTEM_URL: plaintext.DATABASE_SYSTEM_URL, DATABASE_SSL_MODE: 'disable' });
    expect(plaintextInternalHops(env)).toEqual([]);
  });

  it('warns by default, fails the start under enforce, stays quiet under off', () => {
    const env = validEnv(plaintext);
    expect(() => validateProductionConfig(env)).not.toThrow();
    expect(productionConfigWarnings(env)).toHaveLength(5);

    expect(() => validateProductionConfig({ ...env, LUMIBASE_INTERNAL_TLS: 'enforce' })).toThrow(
      /REDIS_URL does not use TLS \(rediss:\/\/\) \(LUMIBASE_INTERNAL_TLS=enforce\)/,
    );
    expect(productionConfigWarnings({ ...env, LUMIBASE_INTERNAL_TLS: 'enforce' })).toEqual([]);

    expect(() => validateProductionConfig({ ...env, LUMIBASE_INTERNAL_TLS: 'off' })).not.toThrow();
    expect(productionConfigWarnings({ ...env, LUMIBASE_INTERNAL_TLS: 'off' })).toEqual([]);
  });

  it('enforce passes when every hop uses TLS, and an unknown mode is refused', () => {
    expect(() => validateProductionConfig(validEnv({ LUMIBASE_INTERNAL_TLS: 'enforce' }))).not.toThrow();
    expect(() => validateProductionConfig(validEnv({ LUMIBASE_INTERNAL_TLS: 'strict' }))).toThrow(/LUMIBASE_INTERNAL_TLS must be/);
  });
});
