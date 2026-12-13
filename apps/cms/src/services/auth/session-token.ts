/**
 * Signing and verifying SESSION access tokens (`studio` / `frontend`).
 *
 * Two schemes, and a token's scheme is never taken from its `alg` alone:
 *
 *   - ES256, when the deployment names an active signing key. The header
 *     carries that key's `kid`, and the public half is served at
 *     `/.well-known/jwks.json` so other services can verify the token.
 *   - HS256 with `JWT_SECRET`, the default. Still accepted once ES256 is on, so
 *     switching does not sign anybody out.
 *
 * Single-purpose tokens (email links, MFA challenge, upload, realtime tickets…)
 * are not session tokens: this server is their only reader, so they stay HS256
 * in their own modules.
 */
import type { Context } from 'hono';
import { SignJWT, decodeJwt, decodeProtectedHeader, jwtVerify, type JWTPayload } from 'jose';
import type { PrivateSigningJwk, RuntimeContext } from '@lumibase/runtime';
import { formatSafeError } from '@lumibase/contracts/utils';
import type { AppEnv } from '../../env';
import { MAX_TOKEN_CHARS } from '../../modules/external-auth/verifier';
import { TOKEN_AUDIENCE } from './token-audience';

const SESSION_AUDIENCES = [TOKEN_AUDIENCE.studio, TOKEN_AUDIENCE.frontend];

type SigningKeys = RuntimeContext['signingKeys'];

export interface SessionTokenSigner {
  sign(payload: Record<string, unknown>, audience: string, ttl: string): Promise<string>;
}

/**
 * `iss` for ES256 tokens: the configured public origin. Never derived from the
 * request, whose `Host` the caller controls. Unset → the claim is left out.
 */
export function sessionTokenIssuer(publicUrl: string | undefined): string | undefined {
  if (!publicUrl) return undefined;
  try {
    const url = new URL(publicUrl);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.origin : undefined;
  } catch {
    return undefined;
  }
}

function ownIssuer(c: Context<AppEnv>): string | undefined {
  return sessionTokenIssuer(c.env?.LUMIBASE_PUBLIC_URL || process.env.LUMIBASE_PUBLIC_URL);
}

export function createSessionTokenSigner(options: {
  secret: string;
  signingKey: PrivateSigningJwk | null;
  issuer?: string;
}): SessionTokenSigner {
  const { secret, signingKey, issuer } = options;
  return {
    async sign(payload, audience, ttl) {
      const jwt = new SignJWT(payload).setAudience(audience).setIssuedAt().setExpirationTime(ttl);
      if (!signingKey) {
        return jwt.setProtectedHeader({ alg: 'HS256' }).sign(new TextEncoder().encode(secret));
      }
      if (issuer) jwt.setIssuer(issuer);
      return jwt
        .setProtectedHeader({ alg: signingKey.alg, kid: signingKey.kid, typ: 'JWT' })
        .sign(signingKey);
    },
  };
}

/**
 * The signer for this request, or `null` when an active signing key is named
 * but unusable. Fail closed on `null` (500 {@link SIGNING_KEY_INVALID}); do not
 * sign with HS256 instead, which would hide the misconfiguration.
 *
 * Resolve it BEFORE any state change, above all before rotating a refresh
 * token: failing afterwards would spend the caller's token and end the session.
 */
export async function resolveSessionTokenSigner(
  c: Context<AppEnv>,
  secret: string,
): Promise<SessionTokenSigner | null> {
  try {
    const signingKey = (await c.get('runtime')?.signingKeys?.getActiveKey()) ?? null;
    return createSessionTokenSigner({
      secret,
      signingKey,
      issuer: ownIssuer(c),
    });
  } catch (err) {
    console.error('[auth] token signing key unusable:', formatSafeError(err));
    return null;
  }
}

/**
 * Does this bearer claim to be one of our ES256 session tokens? Routing only:
 * nothing is verified here, {@link verifySessionToken} still has to accept it.
 *
 * Lets `withAuth` skip the site's external issuers for our own tokens, which
 * carry an `iss` and would otherwise cost an issuer lookup per request, and be
 * refused on a site that lists this deployment's origin as an issuer. Both
 * claims must match: an outside issuer may happen to use the same `kid`.
 */
export async function claimsOwnSigningKey(c: Context<AppEnv>, token: string): Promise<boolean> {
  const issuer = ownIssuer(c);
  const signingKeys = c.get('runtime')?.signingKeys;
  // Oversized tokens go on to the external branch, which refuses them unparsed.
  if (!issuer || !signingKeys || token.length > MAX_TOKEN_CHARS) return false;
  try {
    const { kid } = decodeProtectedHeader(token);
    if (typeof kid !== 'string' || decodeJwt(token).iss !== issuer) return false;
    return (await signingKeys.getVerificationKey(kid)) !== null;
  } catch {
    return false;
  }
}

/**
 * `SESSION_TOKEN_HS256`: `accept` (default) keeps verifying HS256 session
 * tokens, for the migration to ES256; `reject` closes that window.
 */
export function acceptsHs256Sessions(env: { SESSION_TOKEN_HS256?: string } | undefined): boolean {
  const value = (env?.SESSION_TOKEN_HS256 ?? process.env.SESSION_TOKEN_HS256 ?? '').trim().toLowerCase();
  return value !== 'reject';
}

export const SIGNING_KEY_INVALID = {
  errors: [{ code: 'AUTH_NOT_CONFIGURED', message: 'Token signing key configuration is invalid.' }],
};

/**
 * Verify a session token; throws when it is not acceptable.
 *
 * The `kid` picks the key, and the key fixes the algorithm. A token naming a
 * configured key is checked as ES256 against it and nothing else, so a public
 * key can never be replayed as an HMAC secret. Every other token is checked as
 * HS256 only, so `alg: none`, and ES256 under an unknown or removed `kid`, fail.
 *
 * The audience is pinned to the two session realms (M5): a single-purpose token
 * signed with the same `JWT_SECRET` cannot be replayed as a session.
 */
export async function verifySessionToken(
  token: string,
  deps: { secret: string; signingKeys?: SigningKeys; acceptHs256?: boolean },
): Promise<JWTPayload> {
  const { kid } = decodeProtectedHeader(token);
  const key = typeof kid === 'string' ? await deps.signingKeys?.getVerificationKey(kid) : null;
  // Once the migration window is closed (`SESSION_TOKEN_HS256=reject`), an
  // HS256 session is refused outright: `JWT_SECRET` still signs single-purpose
  // tokens, and must stop being able to mint sessions.
  if (!key && deps.acceptHs256 === false) throw new Error('HS256 session tokens are no longer accepted');
  const { payload } = key
    ? await jwtVerify(token, key, { algorithms: [key.alg], audience: SESSION_AUDIENCES })
    : await jwtVerify(token, new TextEncoder().encode(deps.secret), {
        algorithms: ['HS256'],
        audience: SESSION_AUDIENCES,
      });
  return payload;
}
