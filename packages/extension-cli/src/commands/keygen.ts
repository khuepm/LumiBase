import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import {
  ML_DSA_65_PKCS8_SEED_PREFIX,
  ML_DSA_65_SEED_BYTES,
  ML_DSA_65_SPKI_PREFIX,
  concatBytes,
  toPem,
} from '@lumibase/contracts/extensions';

/**
 * Generate a keypair for signing extension bundles.
 *
 *   lumibase-ext keygen --key-id <id> [--out ./keys] [--official] [--hybrid]
 *
 * Writes `<id>.pub.pem` (SPKI — matches the verifier's importKey('spki')) and
 * `<id>.key.pem` (PKCS8). The private key must NEVER be committed; store it in
 * a CI secret / KMS. Prints the JSON fragment for `MARKETPLACE_PUBLIC_KEYS` and
 * the SQL row for `lumibase_publisher_keys`.
 *
 * With `--hybrid` (ADR-016) both files hold two PEM blocks: the Ed25519 key
 * and an ML-DSA-65 key. A hybrid key only verifies `ed25519+ml-dsa-65`
 * signatures, which `sign` produces on its own when given such a key.
 */
export function keygen(args: Map<string, string | boolean>): void {
  const keyId = args.get('key-id');
  if (typeof keyId !== 'string' || keyId.length === 0) {
    throw new Error('keygen requires --key-id <id>');
  }
  const outDir = typeof args.get('out') === 'string' ? (args.get('out') as string) : './keys';
  const official = args.get('official') === true;
  const hybrid = args.get('hybrid') === true;

  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  let pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  let keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

  if (hybrid) {
    const seed = new Uint8Array(randomBytes(ML_DSA_65_SEED_BYTES));
    const pq = ml_dsa65.keygen(seed);
    pubPem += toPem('PUBLIC KEY', concatBytes(ML_DSA_65_SPKI_PREFIX, pq.publicKey));
    keyPem += toPem('PRIVATE KEY', concatBytes(ML_DSA_65_PKCS8_SEED_PREFIX, seed));
  }

  mkdirSync(outDir, { recursive: true });
  const pubPath = join(outDir, `${keyId}.pub.pem`);
  const keyPath = join(outDir, `${keyId}.key.pem`);
  writeFileSync(pubPath, pubPem);
  writeFileSync(keyPath, keyPem, { mode: 0o600 });

  const envFragment = JSON.stringify({ [keyId]: pubPem });
  const sqlRow =
    `INSERT INTO lumibase_publisher_keys (id, key_id, public_key_pem, publisher, official, revoked)\n` +
    `VALUES ('<nanoid>', '${keyId}', '<pem>', '<publisher>', ${official}, false);`;

  process.stdout.write(
    [
      `Wrote ${pubPath}${hybrid ? '  (hybrid: Ed25519 + ML-DSA-65)' : ''}`,
      `Wrote ${keyPath}  (keep private — do NOT commit)`,
      '',
      'MARKETPLACE_PUBLIC_KEYS fragment:',
      envFragment,
      '',
      'Publisher-keys row (fill <pem> from the .pub.pem, <publisher>, an id):',
      sqlRow,
      '',
    ].join('\n'),
  );
}
