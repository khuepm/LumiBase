import { createPrivateKey, sign as nodeSign } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import {
  BUNDLE_SIGNATURE_CONTEXT,
  HYBRID_SIGNATURE_ALG,
  formatHybridSignature,
  mlDsa65SeedFromPkcs8,
  pemBlocks,
  sha256Hex,
  toPem,
  type SignatureAlg,
} from '@lumibase/contracts/extensions';

/**
 * Sign an extension bundle.
 *
 *   lumibase-ext sign --bundle ./dist/index.mjs --key ./keys/<id>.key.pem --key-id <id>
 *
 * The signature is over the RAW bundle bytes (matching the verifier's message),
 * and the bundle's SHA-256 is recorded alongside. Writes a sidecar
 * `<bundle>.sig.json` consumed at publish time.
 *
 * The algorithm follows the key: an Ed25519 key file signs `ed25519`; a hybrid
 * key file (`keygen --hybrid`, two PEM blocks) signs `ed25519+ml-dsa-65`.
 */
export async function sign(args: Map<string, string | boolean>): Promise<void> {
  const bundlePath = args.get('bundle');
  const keyPath = args.get('key');
  const keyId = args.get('key-id');
  if (typeof bundlePath !== 'string') throw new Error('sign requires --bundle <path>');
  if (typeof keyPath !== 'string') throw new Error('sign requires --key <path>');
  if (typeof keyId !== 'string') throw new Error('sign requires --key-id <id>');

  const bundle = readFileSync(bundlePath);
  const { signature, signatureAlg } = signBundle(new Uint8Array(bundle), readFileSync(keyPath, 'utf8'));
  const bundleSha256 = await sha256Hex(new Uint8Array(bundle));

  const sidecar = {
    bundleSha256,
    signature,
    publisherKeyId: keyId,
    signatureAlg,
  };
  const sidecarPath = `${bundlePath}.sig.json`;
  writeFileSync(sidecarPath, `${JSON.stringify(sidecar, null, 2)}\n`);

  process.stdout.write(
    [`Wrote ${sidecarPath}`, JSON.stringify(sidecar, null, 2), ''].join('\n'),
  );
}

/** Sign `bundle` with the key(s) in `keyPem`; the key file decides the algorithm. */
export function signBundle(
  bundle: Uint8Array,
  keyPem: string,
): { signature: string; signatureAlg: SignatureAlg } {
  const blocks = pemBlocks(keyPem, 'PRIVATE KEY');
  const seeds = blocks.map(mlDsa65SeedFromPkcs8);
  const seed = seeds.find((s): s is Uint8Array => s !== null);

  if (!seed) {
    // Ed25519 is a one-shot algorithm — pass null for the digest name.
    const signature = nodeSign(null, bundle, createPrivateKey(keyPem)).toString('base64');
    return { signature, signatureAlg: 'ed25519' };
  }

  const classicalDer = blocks.filter((_, i) => seeds[i] === null);
  if (blocks.length !== 2 || classicalDer.length !== 1) {
    throw new Error('A hybrid key file must hold exactly one Ed25519 and one ML-DSA-65 private key.');
  }
  const ed25519 = nodeSign(null, bundle, createPrivateKey(toPem('PRIVATE KEY', classicalDer[0]!)));
  const { secretKey } = ml_dsa65.keygen(seed);
  const mlDsa65 = ml_dsa65.sign(bundle, secretKey, {
    context: new TextEncoder().encode(BUNDLE_SIGNATURE_CONTEXT),
  });
  return {
    signature: formatHybridSignature({ ed25519: new Uint8Array(ed25519), mlDsa65 }),
    signatureAlg: HYBRID_SIGNATURE_ALG,
  };
}
