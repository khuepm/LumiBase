/**
 * Stateless "accept invite" tokens for teammates created by an invite.
 *
 * An invite (Setup Wizard or `POST /users/invite`) creates the account as
 * `status: 'invited'` with no password. Nothing could turn that into a usable
 * account: login and `/forgot-password` both require an `active` account with
 * a password. The invite email now carries this token; `POST
 * /auth/accept-invite` verifies it, sets the first password and activates the
 * account in one conditional update.
 *
 * Same shape as {@link import('./password-reset')}: an HS256 JWT signed with
 * `JWT_SECRET`, with its own audience so the link can never double as a
 * session, reset or verification token. The TTL is longer than a reset link
 * (an invitee may not read the mail for days); re-inviting mints a fresh link.
 * Single use comes from account state: the consume only matches an account
 * that is still `invited` and passwordless, so a used link matches nothing.
 */

import { SignJWT, jwtVerify } from 'jose';
import { TOKEN_AUDIENCE } from './token-audience';

/** Validity window for an invite link. */
export const INVITE_TOKEN_TTL_SECONDS = 7 * 24 * 60 * 60;

export interface InviteAcceptClaims {
  /** Internal `users.id` of the invited account. */
  userId: string;
  /** Site the invite belongs to (must match the request tenant). */
  siteId: string;
}

export async function signInviteAcceptToken(claims: InviteAcceptClaims, secret: string): Promise<string> {
  const key = new TextEncoder().encode(secret);
  return new SignJWT({ siteId: claims.siteId })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(claims.userId)
    .setAudience(TOKEN_AUDIENCE.inviteAccept)
    .setIssuedAt()
    .setExpirationTime(`${INVITE_TOKEN_TTL_SECONDS}s`)
    .sign(key);
}

/** Claims on success; `null` for an invalid, expired or wrong-audience token. Never throws. */
export async function verifyInviteAcceptToken(token: string, secret: string): Promise<InviteAcceptClaims | null> {
  try {
    const key = new TextEncoder().encode(secret);
    const { payload } = await jwtVerify(token, key, {
      algorithms: ['HS256'],
      audience: TOKEN_AUDIENCE.inviteAccept,
    });
    const userId = typeof payload.sub === 'string' ? payload.sub : null;
    const siteId = typeof payload.siteId === 'string' ? payload.siteId : null;
    if (!userId || !siteId) return null;
    return { userId, siteId };
  } catch {
    return null;
  }
}
