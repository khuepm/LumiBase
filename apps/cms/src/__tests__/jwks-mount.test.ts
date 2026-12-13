import { generateKeyPairSync } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { EnvSigningKeyProvider, MemoryCacheProvider, type RuntimeContext } from '@lumibase/runtime';
import app from '../index';
import { setRuntimeFactory } from '../middleware/runtime';
import type { AppEnv } from '../env';

/**
 * `/.well-known/jwks.json` (#143) is mounted on the real app: public, outside
 * the tenant chain (no `Host`/`X-Lumi-Site` needed, no database), cacheable,
 * and readable cross-origin, so an outside verifier can fetch it.
 */
afterEach(() => setRuntimeFactory(null));

const key = JSON.stringify(generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' }));
const env = { LUMIBASE_RUNTIME: 'docker' } as AppEnv['Bindings'];

function withKeys(signingKeys: EnvSigningKeyProvider | undefined) {
  setRuntimeFactory(() => ({ cache: new MemoryCacheProvider(), signingKeys }) as unknown as RuntimeContext);
}

describe('JWKS mount', () => {
  it('serves the public keys without a tenant, cacheable and cross-origin', async () => {
    withKeys(new EnvSigningKeyProvider({ TOKEN_SIGNING_KEY_k1: key, TOKEN_SIGNING_ACTIVE_KEY_ID: 'k1' }));
    const res = await app.request('/.well-known/jwks.json', { headers: { Origin: 'https://verifier.example' } }, env);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('public, max-age=300');
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    const body = (await res.json()) as { keys: Array<Record<string, unknown>> };
    expect(body.keys).toHaveLength(1);
    expect(body.keys[0]).toMatchObject({ kid: 'k1', alg: 'ES256', use: 'sig', kty: 'EC', crv: 'P-256' });
    expect(body.keys[0]).not.toHaveProperty('d');
  });

  it('answers 404 when no key is configured, and on a runtime without the provider', async () => {
    withKeys(new EnvSigningKeyProvider({}));
    expect((await app.request('/.well-known/jwks.json', {}, env)).status).toBe(404);
    withKeys(undefined);
    expect((await app.request('/.well-known/jwks.json', {}, env)).status).toBe(404);
  });
});
