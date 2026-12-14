/**
 * Asymmetric keys that sign session tokens.
 *
 * Separate from {@link KeyProvider} on purpose: that one hands out symmetric
 * AES-GCM key-encryption keys, which must never leave the server. These are key
 * pairs whose public half is published for other services to verify with.
 */

/** Algorithms a signing key may use. Verifiers pin to this list. */
export type SigningAlgorithm = 'ES256';

/** Public half, in the exact shape served in a JWK Set. */
export interface PublicSigningJwk {
  kty: 'EC';
  crv: 'P-256';
  x: string;
  y: string;
  kid: string;
  alg: SigningAlgorithm;
  use: 'sig';
}

/** A key pair. `d` is the private scalar: never log, return or cache it. */
export interface PrivateSigningJwk extends PublicSigningJwk {
  d: string;
}

/**
 * Resolves the signing keys of this deployment.
 *
 * A key is in one of two states. The ACTIVE key signs. Every other configured
 * key only verifies: one that is about to become active (published early so
 * every verifier already holds it), or one that used to be active and still has
 * live tokens. Removing a key revokes it: its tokens stop verifying.
 */
export interface SigningKeyProvider {
  /**
   * The key that signs new tokens, or `null` when asymmetric signing is off.
   *
   * @throws when an active key is named but is missing, malformed or has no
   *   private half. Callers must fail closed, not fall back to another scheme.
   */
  getActiveKey(): Promise<PrivateSigningJwk | null>;
  /** Public key for `keyId`, or `null` when it is not configured. */
  getVerificationKey(keyId: string): Promise<PublicSigningJwk | null>;
  /** Every configured public key, for publishing. Never includes private parts. */
  listPublicKeys(): Promise<PublicSigningJwk[]>;
}
