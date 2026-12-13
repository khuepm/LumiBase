import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createCloudflareSigningKeyProvider } from '../adapters/cloudflare/keys';
import { createDockerSigningKeyProvider } from '../adapters/docker/keys';

const jwk = () => generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' });
const K1 = jwk();
const K2 = jwk();
const publicOnly = ({ kty, crv, x, y }: ReturnType<typeof jwk>) => JSON.stringify({ kty, crv, x, y });

describe.each([
  ['cloudflare', createCloudflareSigningKeyProvider],
  ['docker', createDockerSigningKeyProvider],
])('%s signing key provider', (_name, create) => {
  it('is off when nothing is configured', async () => {
    const provider = create({ JWT_SECRET: 's', ENCRYPTION_KEY: 'k' });
    expect(await provider.getActiveKey()).toBeNull();
    expect(await provider.listPublicKeys()).toEqual([]);
  });

  it('publishes a lone key without signing with it', async () => {
    const provider = create({ TOKEN_SIGNING_KEY_k1: JSON.stringify(K1) });
    expect(await provider.getActiveKey()).toBeNull();
    expect((await provider.listPublicKeys()).map((k) => k.kid)).toEqual(['k1']);
  });

  it('signs with the named key and still verifies with a public-only one', async () => {
    const provider = create({
      TOKEN_SIGNING_KEY_k1: publicOnly(K1),
      TOKEN_SIGNING_KEY_k2: JSON.stringify(K2),
      TOKEN_SIGNING_ACTIVE_KEY_ID: 'k2',
    });
    expect(await provider.getActiveKey()).toMatchObject({ kid: 'k2', alg: 'ES256', d: K2.d });
    expect(await provider.getVerificationKey('k1')).toMatchObject({ kid: 'k1', x: K1.x });
    expect(await provider.getVerificationKey('k9')).toBeNull();
  });

  it('never exposes the private part or foreign JWK fields in the public keys', async () => {
    const provider = create({
      TOKEN_SIGNING_KEY_k1: JSON.stringify({ ...K1, kid: 'other', alg: 'none', key_ops: ['sign'] }),
    });
    const expected = { kty: 'EC', crv: 'P-256', x: K1.x, y: K1.y, kid: 'k1', alg: 'ES256', use: 'sig' };
    expect(await provider.listPublicKeys()).toEqual([expected]);
    expect(await provider.getVerificationKey('k1')).toEqual(expected);
  });

  it.each([
    ['missing', {}],
    ['malformed', { TOKEN_SIGNING_KEY_k1: '{not json' }],
    ['public only', { TOKEN_SIGNING_KEY_k1: publicOnly(K1) }],
    ['another curve', { TOKEN_SIGNING_KEY_k1: JSON.stringify({ ...K1, crv: 'P-384' }) }],
  ])('refuses an active key that is %s', async (_case, env) => {
    const provider = create({ ...env, TOKEN_SIGNING_ACTIVE_KEY_ID: 'k1' });
    await expect(provider.getActiveKey()).rejects.toThrow(/active key 'k1'/);
  });

  it('leaves a malformed key out and keeps the others', async () => {
    const provider = create({ TOKEN_SIGNING_KEY_bad: 'nope', TOKEN_SIGNING_KEY_k1: JSON.stringify(K1) });
    expect((await provider.listPublicKeys()).map((k) => k.kid)).toEqual(['k1']);
    expect(await provider.getVerificationKey('bad')).toBeNull();
  });
});

describe('docker secret files', () => {
  it('reads TOKEN_SIGNING_KEY_<id>_FILE', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'signing-key-'));
    try {
      const file = join(dir, 'k1.json');
      writeFileSync(file, `${JSON.stringify(K1)}\n`);
      const provider = createDockerSigningKeyProvider({
        TOKEN_SIGNING_KEY_k1_FILE: file,
        TOKEN_SIGNING_ACTIVE_KEY_ID: 'k1',
      });
      expect((await provider.getActiveKey())?.kid).toBe('k1');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
