import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HYBRID_SIGNATURE_ALG,
  isHybridPublicKey,
  verifyBundle,
  type ResolvedKey,
  type SignatureAlg,
} from '@lumibase/contracts/extensions';
import { keygen } from '../keygen';
import { sign } from '../sign';

interface Sidecar {
  bundleSha256: string;
  signature: string;
  publisherKeyId: string;
  signatureAlg: SignatureAlg;
}

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lumibase-ext-'));
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

async function signWith(keyId: string, hybrid: boolean): Promise<{ sidecar: Sidecar; key: ResolvedKey; bundle: Uint8Array }> {
  const bundlePath = join(dir, `${keyId}.mjs`);
  writeFileSync(bundlePath, 'export default {};');
  keygen(new Map<string, string | boolean>([['key-id', keyId], ['out', dir], ['hybrid', hybrid]]));
  await sign(new Map<string, string | boolean>([['bundle', bundlePath], ['key', join(dir, `${keyId}.key.pem`)], ['key-id', keyId]]));
  return {
    sidecar: JSON.parse(readFileSync(`${bundlePath}.sig.json`, 'utf8')) as Sidecar,
    key: { publicKeyPem: readFileSync(join(dir, `${keyId}.pub.pem`), 'utf8'), publisher: keyId, official: false, revoked: false },
    bundle: new Uint8Array(readFileSync(bundlePath)),
  };
}

function check(s: Sidecar, key: ResolvedKey, bundle: Uint8Array) {
  return verifyBundle(bundle, { sha256: s.bundleSha256, signature: s.signature, keyId: s.publisherKeyId, alg: s.signatureAlg }, () => key);
}

describe('keygen --hybrid → sign → verifyBundle', () => {
  it('signs ed25519+ml-dsa-65 with a hybrid key and the verifier accepts it', async () => {
    const { sidecar, key, bundle } = await signWith('pq', true);
    expect(isHybridPublicKey(key.publicKeyPem)).toBe(true);
    expect(sidecar.signatureAlg).toBe(HYBRID_SIGNATURE_ALG);
    expect(await check(sidecar, key, bundle)).toMatchObject({ ok: true, reason: 'ok' });
  });

  it('fails once the bundle changes', async () => {
    const { sidecar, key, bundle } = await signWith('pq', true);
    const tampered = new Uint8Array([...bundle, 0x20]);
    expect(await check(sidecar, key, tampered)).toMatchObject({ ok: false, reason: 'hash-mismatch' });
  });

  it('keeps signing ed25519 with a classical key', async () => {
    const { sidecar, key, bundle } = await signWith('classic', false);
    expect(sidecar.signatureAlg).toBe('ed25519');
    expect(await check(sidecar, key, bundle)).toMatchObject({ ok: true, reason: 'ok' });
  });
});
