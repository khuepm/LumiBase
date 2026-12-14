/**
 * Stateless "join this site" consent tokens for existing accounts.
 *
 * `POST /users/invite` used to bind an existing account to the inviting site
 * straight away. Accounts are instance-global, so any site administrator could
 * attach someone else's account to their own site without the owner knowing:
 * the account then showed up in that site's member list and became reachable
 * by that site's member-management flows.
 *
 * An invite for an existing account now only emails the owner this token. The
 * membership is created when the owner opens the link and confirms
 * (`POST /auth/site-invite`), which proves control of the mailbox.
 *
 * Same shape as {@link import('./invite-accept')}: an HS256 JWT signed with
 * `JWT_SECRET`, with its own audience so the link can never double as a
 * session, reset, verification or first-password token. The role the inviter
 * picked travels in the token and is re-checked against the site on accept.
 * Re-accepting is idempotent (the membership already exists); a removal
 * recorded after the token was issued voids it.
 */

import { SignJWT, jwtVerify } from 'jose';
import { TOKEN_AUDIENCE } from './token-audience';

/** Validity window for a join link (same as a first-password invite link). */
export const SITE_JOIN_TOKEN_TTL_SECONDS = 7 * 24 * 60 * 60;

export interface SiteJoinClaims {
  /** Internal `users.id` of the invited account. */
  userId: string;
  /** Site the account is invited to. */
  siteId: string;
  /** Role the inviter picked; `null` for a membership without a role. */
  roleId: string | null;
}

export interface VerifiedSiteJoinClaims extends SiteJoinClaims {
  /** When the link was minted (seconds since the epoch). */
  issuedAt: number;
}

export async function signSiteJoinToken(claims: SiteJoinClaims, secret: string): Promise<string> {
  const key = new TextEncoder().encode(secret);
  return new SignJWT({ siteId: claims.siteId, roleId: claims.roleId })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(claims.userId)
    .setAudience(TOKEN_AUDIENCE.siteJoin)
    .setIssuedAt()
    .setExpirationTime(`${SITE_JOIN_TOKEN_TTL_SECONDS}s`)
    .sign(key);
}

/** Claims on success; `null` for an invalid, expired or wrong-audience token. Never throws. */
export async function verifySiteJoinToken(token: string, secret: string): Promise<VerifiedSiteJoinClaims | null> {
  try {
    const key = new TextEncoder().encode(secret);
    const { payload } = await jwtVerify(token, key, {
      algorithms: ['HS256'],
      audience: TOKEN_AUDIENCE.siteJoin,
    });
    const userId = typeof payload.sub === 'string' ? payload.sub : null;
    const siteId = typeof payload.siteId === 'string' ? payload.siteId : null;
    const roleId = typeof payload.roleId === 'string' ? payload.roleId : null;
    const issuedAt = typeof payload.iat === 'number' ? payload.iat : null;
    if (!userId || !siteId || issuedAt === null) return null;
    return { userId, siteId, roleId, issuedAt };
  } catch {
    return null;
  }
}
