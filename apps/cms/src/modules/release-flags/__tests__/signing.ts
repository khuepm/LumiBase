import { generateKeyPairSync, sign } from 'node:crypto';
import { generateHybridKeyPair, HYBRID_SIGNATURE_ALG, signHybrid } from '@lumibase/contracts/extensions';

/** Test-only Ed25519 signer that produces the same envelope LumiBase issues. */
export function makeSigner(keyId = 'test-key') {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  return {
    keyId,
    publicKeyPem,
    publicKeys: { [keyId]: publicKeyPem } as Record<string, string>,
    envelope(payload: unknown, overrides: Partial<{ keyId: string; signature: string; payload: string }> = {}) {
      const bytes = Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload), 'utf8');
      return {
        keyId,
        payload: bytes.toString('base64'),
        signature: sign(null, bytes, privateKey).toString('base64'),
        ...overrides,
      };
    },
  };
}

/** Test-only hybrid (Ed25519 + ML-DSA-65) signer. */
export async function makeHybridSigner(keyId = 'test-hybrid-key') {
  const pair = await generateHybridKeyPair();
  return {
    keyId,
    publicKeyPem: pair.publicKeyPem,
    publicKeys: { [keyId]: pair.publicKeyPem } as Record<string, string>,
    async envelope(payload: unknown) {
      const bytes = Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload), 'utf8');
      return {
        keyId,
        payload: bytes.toString('base64'),
        signature: await signHybrid(pair.privateKeyPem, new Uint8Array(bytes)),
        alg: HYBRID_SIGNATURE_ALG,
      };
    },
  };
}

export const iso = (ms: number) => new Date(ms).toISOString();
