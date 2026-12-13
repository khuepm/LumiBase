import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';

import { loadSecretFiles, validateProductionConfig } from '../production';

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

  it('rejects a JWT_SECRET shorter than 32 characters', () => {
    expect(() => validateProductionConfig(validEnv({ JWT_SECRET: 'a'.repeat(31) }))).toThrow(
      /JWT_SECRET must be at least 32 characters in production \(it is 31\)/,
    );
    expect(() => validateProductionConfig(validEnv({ JWT_SECRET: `  ${'a'.repeat(31)}  ` }))).toThrow(
      /JWT_SECRET must be at least 32 characters/,
    );
    expect(() => validateProductionConfig(validEnv({ JWT_SECRET: 'a'.repeat(32) }))).not.toThrow();
  });

  it('reports a default JWT_SECRET once, as a default and not as short', () => {
    let message = '';
    try {
      validateProductionConfig(validEnv({ JWT_SECRET: 'dev_secret_key' }));
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toMatch(/JWT_SECRET uses a development\/default value/);
    expect(message).not.toMatch(/at least 32 characters/);
  });

  it('does not check JWT_SECRET length outside production', () => {
    expect(() =>
      validateProductionConfig(validEnv({ NODE_ENV: 'development', LUMIBASE_ENV: 'development', JWT_SECRET: 'short' })),
    ).not.toThrow();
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

describe('token signing keys', () => {
  const jwk = () => generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' });
  const key = jwk();
  const check = (extra: NodeJS.ProcessEnv) => () => validateProductionConfig(validEnv(extra));

  it('accepts an active key next to a public-only one', () => {
    const { d: _d, ...publicOnly } = jwk();
    expect(
      check({
        TOKEN_SIGNING_KEY_k1: JSON.stringify(publicOnly),
        TOKEN_SIGNING_KEY_k2: JSON.stringify(key),
        TOKEN_SIGNING_ACTIVE_KEY_ID: 'k2',
      }),
    ).not.toThrow();
  });

  it('accepts an active key read from a file, and names an unreadable one', () => {
    const dir = mkdtempSync(join(tmpdir(), 'signing-key-'));
    try {
      const file = join(dir, 'k1.json');
      writeFileSync(file, JSON.stringify(key));
      const active = { TOKEN_SIGNING_ACTIVE_KEY_ID: 'k1' };
      expect(check({ ...active, TOKEN_SIGNING_KEY_k1_FILE: file })).not.toThrow();
      expect(check({ ...active, TOKEN_SIGNING_KEY_k1_FILE: join(dir, 'gone') })).toThrow(
        /TOKEN_SIGNING_KEY_k1_FILE points to a file that cannot be read/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('SESSION_TOKEN_HS256 must be accept/reject, and reject needs an active key', () => {
    const active = { TOKEN_SIGNING_KEY_k1: JSON.stringify(key), TOKEN_SIGNING_ACTIVE_KEY_ID: 'k1' };
    expect(check({ ...active, SESSION_TOKEN_HS256: 'reject' })).not.toThrow();
    expect(check({ SESSION_TOKEN_HS256: 'accept' })).not.toThrow();
    expect(check({ SESSION_TOKEN_HS256: 'reject' })).toThrow(/SESSION_TOKEN_HS256=reject needs/);
    expect(check({ ...active, SESSION_TOKEN_HS256: 'off' })).toThrow(/must be 'accept' or 'reject'/);
  });

  it('rejects an active id with no key, or with a public-only key', () => {
    const { d: _d, ...publicOnly } = key;
    expect(check({ TOKEN_SIGNING_ACTIVE_KEY_ID: 'k1' })).toThrow(/TOKEN_SIGNING_ACTIVE_KEY_ID='k1' needs/);
    expect(
      check({ TOKEN_SIGNING_ACTIVE_KEY_ID: 'k1', TOKEN_SIGNING_KEY_k1: JSON.stringify(publicOnly) }),
    ).toThrow(/private part/);
  });

  it('rejects a mismatched pair without printing the key', () => {
    const mixed = { ...key, d: jwk().d };
    let message = '';
    try {
      check({ TOKEN_SIGNING_KEY_k1: JSON.stringify(mixed) })();
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/TOKEN_SIGNING_KEY_k1 must be an EC P-256 key/);
    expect(message).not.toContain(mixed.d);
  });
});
