/**
 * Stateless password-reset tokens for self-service end-users.
 *
 * Mirrors {@link import('./email-verification')}: a short-lived HS256 JWT
 * (signed with `JWT_SECRET`) carrying the user id + site and a dedicated
 * `password-reset` audience so the link can never double as a session or
 * verification token. `POST /auth/forgot-password` mints it (emailed
 * inside the link); `POST /auth/reset-password` verifies it and sets the
 * new password hash.
 *
 * Stateless trade-off (same as verification, see ADR-010): no per-token
 * revocation and a reset token stays valid until expiry. We keep the TTL
 * short (1h). Single use comes from account state: a replay is refused by
 * {@link isResetTokenStale} (`users.password_changed_at` vs `iat`), and
 * concurrent requests with one link are single-winner through the
 * `token_version` compare-and-swap in `single-use-consume.ts` (#732).
 */

import { SignJWT, jwtVerify } from 'jose';
import { TOKEN_AUDIENCE } from './token-audience';

/** Validity window for a reset link. Deliberately shorter than verify. */
const RESET_TOKEN_TTL = '1h';

/**
 * Which channel carried the link: the requesting site's own URL/template, or
 * the instance's (see `account-reach.ts`). The consumer refuses a
 * site-delivered link for an account that reaches beyond that site.
 */
export type ResetDelivery = 'site' | 'instance';

export interface PasswordResetClaims {
  /** Internal `users.id` whose password is being reset. */
  userId: string;
  /** Site the reset belongs to (must match the request tenant). */
  siteId: string;
  /** Read as `site` when absent: links minted before this claim all were. */
  delivery: ResetDelivery;
  /**
   * Issued-at (seconds since epoch). The consumer rejects the token when
   * this predates `users.password_changed_at`, making the token single-use:
   * once the password changes, this and every earlier link are stale.
   */
  issuedAt: number;
  /**
   * Identity pool of the account (#1202). Absent = the default pool; tokens
   * for default-pool accounts carry no claim, as before.
   */
  poolId?: string;
}

export async function signPasswordResetToken(
  claims: Pick<PasswordResetClaims, 'userId' | 'siteId' | 'poolId'> & { delivery?: ResetDelivery },
  secret: string,
): Promise<string> {
  const key = new TextEncoder().encode(secret);
  return new SignJWT({
    siteId: claims.siteId,
    delivery: claims.delivery ?? 'site',
    ...(claims.poolId ? { poolId: claims.poolId } : {}),
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(claims.userId)
    .setAudience(TOKEN_AUDIENCE.passwordReset)
    .setIssuedAt()
    .setExpirationTime(RESET_TOKEN_TTL)
    .sign(key);
}

/**
 * Single-use guard (H1): a reset token is stale when it was issued before
 * the account's last password change. Consuming a reset (or a self-service
 * change) stamps `users.password_changed_at`, so a replayed link — or any
 * older outstanding link — fails this check. `issuedAt` is the JWT `iat`
 * (whole seconds); a null `passwordChangedAt` (never changed) is never stale.
 */
export function isResetTokenStale(
  issuedAtSeconds: number,
  passwordChangedAt: Date | null | undefined,
): boolean {
  if (!passwordChangedAt) return false;
  return issuedAtSeconds * 1000 < passwordChangedAt.getTime();
}

/**
 * Verify a reset token. Returns the claims on success or `null` when the
 * token is invalid, expired, has the wrong audience, or is missing
 * required fields. Never throws.
 */
export async function verifyPasswordResetToken(
  token: string,
  secret: string,
): Promise<PasswordResetClaims | null> {
  try {
    const key = new TextEncoder().encode(secret);
    const { payload } = await jwtVerify(token, key, {
      algorithms: ['HS256'],
      audience: TOKEN_AUDIENCE.passwordReset,
    });
    const userId = typeof payload.sub === 'string' ? payload.sub : null;
    const siteId = typeof payload.siteId === 'string' ? payload.siteId : null;
    const issuedAt = typeof payload.iat === 'number' ? payload.iat : null;
    if (!userId || !siteId || issuedAt === null) return null;
    const delivery: ResetDelivery = payload.delivery === 'instance' ? 'instance' : 'site';
    const poolId = typeof payload.poolId === 'string' && payload.poolId ? payload.poolId : undefined;
    return { userId, siteId, delivery, issuedAt, ...(poolId ? { poolId } : {}) };
  } catch {
    return null;
  }
}
