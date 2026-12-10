/**
 * Runtime support for post-quantum JWS algorithms (ML-DSA).
 *
 * `jose` verifies ML-DSA through the runtime's Web Crypto, and that support is
 * uneven: Node 24.7+ has it, Node 22 and (at the time of writing) Cloudflare
 * Workers do not. The algorithm allowlist therefore accepts ML-DSA, but an
 * issuer config is only STORED when this runtime can verify what it lists —
 * otherwise an operator would configure `['ML-DSA-65']`, see it saved, and
 * every token would be refused at verification with no hint why.
 *
 * Verification itself needs no guard: on a runtime without the algorithm
 * `jwtVerify` throws and the token is rejected (fail closed).
 */

import { EXTERNAL_JWT_PQ_ALGORITHMS } from '@lumibase/contracts/schemas';

const PQ_ALGORITHMS: ReadonlySet<string> = new Set(EXTERNAL_JWT_PQ_ALGORITHMS);
const probes = new Map<string, Promise<boolean>>();

async function probe(alg: string): Promise<boolean> {
  try {
    // `SubtleCrypto.supports` (Web Crypto "modern algorithms") answers without
    // doing any work; older runtimes that still implement ML-DSA fall back to
    // generating a throwaway key.
    const Subtle = (globalThis as { SubtleCrypto?: { supports?: (op: string, alg: string) => boolean } }).SubtleCrypto;
    if (typeof Subtle?.supports === 'function') return Subtle.supports('verify', alg) === true;
    await crypto.subtle.generateKey({ name: alg }, false, ['sign', 'verify']);
    return true;
  } catch {
    return false;
  }
}

/** Whether this runtime can verify a JWS signed with `alg`. Classical algorithms: always. */
export function runtimeSupportsJwsAlgorithm(alg: string): Promise<boolean> {
  if (!PQ_ALGORITHMS.has(alg)) return Promise.resolve(true);
  let result = probes.get(alg);
  if (!result) {
    result = probe(alg);
    probes.set(alg, result);
  }
  return result;
}

/** The algorithms in `algorithms` this runtime cannot verify. */
export async function unsupportedJwsAlgorithms(algorithms: readonly string[]): Promise<string[]> {
  const out: string[] = [];
  for (const alg of algorithms) {
    if (!(await runtimeSupportsJwsAlgorithm(alg))) out.push(alg);
  }
  return out;
}
