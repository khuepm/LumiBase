/**
 * `@lumibase/sdk/auth` — end-user authentication. Also re-exported from the
 * package root. Framework-free; React and Next.js bindings live in
 * `@lumibase/sdk/react` and `@lumibase/sdk/next`.
 */
export * from "./client";
export * from "./errors";
export * from "./storage";
export { decodeJwt, type DecodedJwt, type JwtClaims, type JwtHeader } from "./encoding";
export { defaultLock, inProcessLock, type LockFn } from "./sync";
export * from "./verify";
export { browserWebAuthn, credentialToJSON } from "./webauthn";
export type {
  PasskeyCreationOptionsJSON,
  PasskeyCredentialJSON,
  PasskeyRequestOptionsJSON,
  WebAuthnAdapter,
} from "./webauthn";
