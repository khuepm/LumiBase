/**
 * Accept-invite links for invite emails.
 *
 * A teammate created by an invite is a pending placeholder (`invited`, no
 * password) until they accept. The link points at the Studio page that made
 * the invite request (`/accept-invite?token=…`), and only when that page's
 * `Origin` is already trusted: an arbitrary header must never decide where a
 * set-password link goes.
 */

import { eq, sql } from 'drizzle-orm';
import { users, type Database } from '@lumibase/database';

import { trustedRequestOrigin, webAuthnEnvFrom, type WebAuthnEnv } from '../mfa/webauthn-config';
import { signInviteAcceptToken } from '../../services/auth/invite-accept';
import { signSiteJoinToken } from '../../services/auth/site-join';
import { reachesBeyondSite } from '../../services/auth/account-reach';
import { isPendingInvitePlaceholder } from './invite';

export interface InviteLinkRequest {
  readonly db: Pick<Database, 'select'>;
  /** Cross-site reads (`systemDbFor(c)`) for {@link reachesBeyondSite}. */
  readonly systemDb: Pick<Database, 'select'>;
  readonly env: (Partial<WebAuthnEnv> & { JWT_SECRET?: string }) | undefined;
  /** Full URL of the request that made the invite (the API's own origin counts as trusted). */
  readonly requestUrl: string;
  /** The request's `Origin` header: the Studio page that made the invite. */
  readonly origin: string | undefined;
  readonly siteId: string;
  readonly userId: string;
}

export interface InviteAcceptLink {
  readonly url: string;
  /**
   * The account already reaches beyond the inviting site, so the link must go
   * out in the built-in message only — never through the site's own template,
   * which the site admin edits and which could send the link anywhere.
   */
  readonly builtInOnly: boolean;
}

/** Studio accept link for a pending invitee, or `null` (existing account, no trusted origin, no secret). */
export async function inviteAcceptUrl(req: InviteLinkRequest): Promise<InviteAcceptLink | null> {
  const studioOrigin = trustedRequestOrigin(webAuthnEnvFrom(req.env), req.requestUrl, req.origin);
  if (!studioOrigin) return null;
  const secret = req.env?.JWT_SECRET || (typeof process !== 'undefined' ? process.env.JWT_SECRET : undefined);
  if (!secret) return null;

  const [account] = await req.db
    .select({
      status: users.status,
      externalId: users.externalId,
      hasPassword: sql<boolean>`${users.passwordHash} IS NOT NULL`,
    })
    .from(users)
    .where(eq(users.id, req.userId))
    .limit(1);
  if (!account || !isPendingInvitePlaceholder(account)) return null;

  const beyondSite = await reachesBeyondSite(req.systemDb, req.userId, req.siteId);
  const token = await signInviteAcceptToken({ userId: req.userId, siteId: req.siteId, beyondSite }, secret);
  return { url: `${studioOrigin}/accept-invite?token=${encodeURIComponent(token)}`, builtInOnly: beyondSite };
}

export interface SiteJoinLinkRequest {
  readonly env: (Partial<WebAuthnEnv> & { JWT_SECRET?: string }) | undefined;
  /** Full URL of the request that made the invite (the API's own origin counts as trusted). */
  readonly requestUrl: string;
  /** The request's `Origin` header: the Studio page that made the invite. */
  readonly origin: string | undefined;
  readonly siteId: string;
  readonly userId: string;
  readonly roleId: string | null;
}

/**
 * Studio consent link for an existing account invited to a site it is not in
 * (`/accept-invite?mode=join&token=…`), or `null` (no trusted origin, no
 * secret). Same origin rule as {@link inviteAcceptUrl}.
 */
export async function siteJoinUrl(req: SiteJoinLinkRequest): Promise<string | null> {
  const studioOrigin = trustedRequestOrigin(webAuthnEnvFrom(req.env), req.requestUrl, req.origin);
  if (!studioOrigin) return null;
  const secret = req.env?.JWT_SECRET || (typeof process !== 'undefined' ? process.env.JWT_SECRET : undefined);
  if (!secret) return null;
  const token = await signSiteJoinToken({ userId: req.userId, siteId: req.siteId, roleId: req.roleId }, secret);
  return `${studioOrigin}/accept-invite?mode=join&token=${encodeURIComponent(token)}`;
}
