/**
 * Find-or-create an invited account and bind it to a site (#794).
 *
 * Shared by `POST /users/invite` and `AccessService.inviteUser` (AI skill), which
 * used to look the account up with a case-sensitive `eq(users.email, …)` — so
 * inviting `Foo@x.com` when `foo@x.com` existed missed the row and then hit
 * `users_email_lower_unique` on insert. The lookup now uses the instance email
 * identity mode, and the account + membership commit together.
 *
 * Returns a public projection only: the previous handlers returned the whole
 * `users` row (password hash and TFA metadata included) to the caller.
 *
 * An existing account is bound only when its mailbox is proven (#856) — see
 * {@link isInviteBindable}. The lookup is case-insensitive and, under `root`
 * mode, alias-aware, so without that check an invite for `victim@corp.com`
 * handed the site role to whichever account claimed a matching address,
 * e.g. an SSO JIT account created from an IdP `email` claim nobody verified.
 *
 * Even a proven account is no longer bound on the inviter's word alone.
 * Accounts are instance-global, so binding one let any site administrator put
 * someone else's account into their own site. Only a pending invitation
 * placeholder (nobody owns it yet; accepting proves the mailbox) and an
 * account already in the site are bound here. Any other account comes back
 * with `bound: false`: the caller emails its owner a join link
 * (`services/auth/site-join`) and the membership is created when they accept.
 * Such a result carries no profile fields of the account.
 *
 * A placeholder is bound only while it reaches nothing beyond the inviting
 * site ({@link reachesBeyondSite}). One that another site already invited is
 * someone else's pending invitation: binding it handed this site's invite
 * email (and the site-editable template that renders the accept link) control
 * of an account that, once activated, also opens the other site. It gets a
 * join link like any other existing account.
 *
 * Every result carries `mailTo`, the address the account itself is stored
 * under. Mail goes there, never to the address the inviter typed: under the
 * `root` email-identity mode `a+x@corp.com` resolves to `a@corp.com`'s
 * account, and a link sent to the typed alias reaches whoever holds that
 * literal address at a provider that does not fold `+` tags.
 */

import { and, eq, ne, sql, type SQL } from 'drizzle-orm';
import { nanoid } from 'nanoid';
import { LEGACY_EXTERNAL_ID_ISSUER, userIdentities, userSites, users, type Database } from '@lumibase/database';

import { reachesBeyondSite } from '../../services/auth/account-reach';
import { emailLookup, isEmailIdentityConflict } from './service';
import { poolColumn, poolForSiteRole } from '../../services/auth/identity-pool';

export interface InvitedUser {
  readonly id: string;
  readonly email: string;
  readonly firstName: string | null;
  readonly lastName: string | null;
  readonly status: string;
}

export type InviteResult =
  | {
      readonly ok: true;
      readonly user: InvitedUser;
      readonly created: boolean;
      /**
       * `false` when the address belongs to an existing account that is not in
       * the site yet: nothing was bound, and the owner must accept a join link.
       * `user` then holds only the id and the address the inviter typed.
       */
      readonly bound: boolean;
      /** Stored address of the account: where any invite mail must go. */
      readonly mailTo: string;
    }
  /** The mailbox is already a member of this `strict` site under another alias. */
  | { readonly ok: false; readonly code: 'EMAIL_IDENTITY_CONFLICT' }
  /**
   * The address matches an account whose mailbox was never proven (#856):
   * an external-login (SSO JIT / SCIM) account, or a self-registration whose
   * verification link was never clicked. Not bound.
   */
  | { readonly ok: false; readonly code: 'INVITEE_EMAIL_UNVERIFIED' };

/** Prefix of the placeholder `externalId` an invite gives a new account. */
const INVITE_PLACEHOLDER_PREFIX = 'shadow_';

/**
 * A pending invitation placeholder: `invited`, no password, and no external
 * login (`externalId` null or an invite's own `shadow_…`). Only such an
 * account may accept an invite link (`POST /auth/accept-invite`), which sets
 * its first password and activates it. A self-registration is `invited` with
 * a password and activates through email verification instead.
 */
export function isPendingInvitePlaceholder(account: {
  readonly status: string;
  readonly hasPassword: boolean;
  readonly externalId: string | null;
}): boolean {
  if (account.status !== 'invited' || account.hasPassword) return false;
  return account.externalId === null || account.externalId.startsWith(INVITE_PLACEHOLDER_PREFIX);
}

/**
 * Whether an existing account found by an invite's email lookup may be bound
 * to the invite (#856). There is no `email_verified` column, so this reads
 * the evidence the account's history leaves:
 *
 *  - **password account past verification** — `/auth/register` keeps a
 *    password account `invited` until the emailed link is clicked; setup and
 *    admin flows create it already trusted;
 *  - **pending invitation placeholder** — `invited`, no password, no external
 *    login (`externalId` null or an invite's own `shadow_…`): it was created
 *    by an earlier invite/org invite, and whoever accepts it still has to do
 *    so from the mailbox;
 *  - **social-login account** — a provider identity (not the legacy
 *    external-JWT issuer) linked under this very address: social login only
 *    creates or links an account when the provider asserts `email_verified`.
 *
 * Everything else is refused, in particular an SSO JIT / SCIM account (an
 * `externalId` from an IdP, `active`, no password): its email is whatever the
 * IdP claimed, so matching on it lets that IdP's user take the invitation.
 */
export async function isInviteBindable(db: Pick<Database, 'select'>, userId: string): Promise<boolean> {
  const [account] = await db
    .select({
      email: users.email,
      status: users.status,
      externalId: users.externalId,
      hasPassword: sql<boolean>`${users.passwordHash} IS NOT NULL`,
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (!account) return false;
  // A self-deleted account (#1049) is never re-bound: an invite or SCIM
  // provisioning must not quietly give it a membership again.
  if (account.status === 'deleted') return false;
  if (account.status === 'invited') return isPendingInvitePlaceholder(account);
  if (account.hasPassword) return true;
  const [identity] = await db
    .select({ id: userIdentities.id })
    .from(userIdentities)
    .where(
      and(
        eq(userIdentities.userId, userId),
        ne(userIdentities.issuer, LEGACY_EXTERNAL_ID_ISSUER),
        sql`lower(${userIdentities.emailAtLink}) = lower(${account.email})`,
      ),
    )
    .limit(1);
  return identity !== undefined;
}

/** User-facing reason for a refused invite. */
export function inviteRefusalMessage(code: Extract<InviteResult, { ok: false }>['code']): string {
  return code === 'INVITEE_EMAIL_UNVERIFIED'
    ? 'An account with this email exists but has not verified the address, so it was not added. Ask its owner to verify it or sign in with a password, or manage this account through its identity provider.'
    : 'This mailbox is already a member of this site under another address.';
}

class InviteeEmailUnverified extends Error {
  constructor() {
    super('invite: matched account has no verified mailbox');
  }
}

const publicColumns = {
  id: users.id,
  email: users.email,
  firstName: users.firstName,
  lastName: users.lastName,
  status: users.status,
};

/**
 * Find the account an address resolves to, or create a pending invitation
 * placeholder for it. Runs inside the caller's transaction, so the account
 * commits together with whatever it is being bound to (a site membership
 * here, an organization owner in instance-plane provisioning, #1108).
 *
 * An existing account is returned only when its mailbox is proven (#856).
 * `where` comes from {@link emailLookup} so the match is identity-aware and
 * pool-scoped; `poolId` is the pool a created placeholder joins (#1202).
 */
export async function findOrCreateInvitedAccount(
  tx: Pick<Database, 'select' | 'insert'>,
  email: string,
  where: SQL,
  poolId: string,
): Promise<{ ok: true; user: InvitedUser; created: boolean } | { ok: false; code: 'INVITEE_EMAIL_UNVERIFIED' }> {
  const [existing] = await tx.select(publicColumns).from(users).where(where).limit(1);
  if (existing) {
    if (!(await isInviteBindable(tx, existing.id))) return { ok: false, code: 'INVITEE_EMAIL_UNVERIFIED' };
    return { ok: true, user: existing, created: false };
  }
  const [user] = await tx
    .insert(users)
    .values({ email, externalId: `${INVITE_PLACEHOLDER_PREFIX}${nanoid()}`, status: 'invited', ...poolColumn(poolId) })
    .returning(publicColumns);
  if (!user) throw new Error('invite: user insert returned no row');
  return { ok: true, user, created: true };
}

export interface InviteInput {
  readonly siteId: string;
  readonly email: string;
  readonly roleId?: string;
  /**
   * Cross-site reads for {@link reachesBeyondSite} (`systemDbFor(c)`).
   * Without it a placeholder that is not in the site yet is never bound.
   */
  readonly systemDb?: Pick<Database, 'select'>;
}

async function attempt(
  db: Database,
  input: InviteInput,
): Promise<{ user: InvitedUser; created: boolean; bound: boolean; mailTo: string }> {
  // Identity pool of the invitee (#1202): a Studio role is staff (default
  // pool); a non-Studio role on a site with its own pool is an end user.
  const poolId = await poolForSiteRole(db, input.siteId, input.roleId);
  const { where } = await emailLookup(db, input.email, poolId);
  return db.transaction(async (tx) => {
    const [existing] = await tx
      .select({ ...publicColumns, externalId: users.externalId, hasPassword: sql<boolean>`${users.passwordHash} IS NOT NULL` })
      .from(users)
      .where(where)
      .limit(1);
    if (existing && !(await isInviteBindable(tx, existing.id))) throw new InviteeEmailUnverified();
    if (existing) {
      const [member] = await tx
        .select({ userId: userSites.userId })
        .from(userSites)
        .where(and(eq(userSites.userId, existing.id), eq(userSites.siteId, input.siteId)))
        .limit(1);
      const bindable =
        member !== undefined ||
        (isPendingInvitePlaceholder(existing) &&
          input.systemDb !== undefined &&
          !(await reachesBeyondSite(input.systemDb, existing.id, input.siteId)));
      if (!bindable) {
        // Someone else's account: consent first. Echo only what the inviter
        // already knows, never the owner's profile.
        return {
          user: { id: existing.id, email: input.email, firstName: null, lastName: null, status: 'invited' },
          created: false,
          bound: false,
          mailTo: existing.email,
        };
      }
    }
    let user: InvitedUser | undefined = existing
      ? { id: existing.id, email: existing.email, firstName: existing.firstName, lastName: existing.lastName, status: existing.status }
      : undefined;
    let created = false;
    if (!user) {
      [user] = await tx
        .insert(users)
        .values({
          email: input.email,
          externalId: `${INVITE_PLACEHOLDER_PREFIX}${nanoid()}`,
          status: 'invited',
          ...poolColumn(poolId),
        })
        .returning(publicColumns);
      created = true;
    }
    if (!user) throw new Error('invite: user insert returned no row');
    // Already a member → no-op. A different alias of an existing member on a
    // strict site raises `user_sites_site_identity_unique` instead.
    await tx
      .insert(userSites)
      .values({ userId: user.id, siteId: input.siteId, roleId: input.roleId })
      .onConflictDoNothing({ target: [userSites.userId, userSites.siteId] });
    return { user, created, bound: true, mailTo: user.email };
  });
}

export async function inviteUserToSite(db: Database, input: InviteInput): Promise<InviteResult> {
  for (let tries = 0; ; tries += 1) {
    try {
      const { user, created, bound, mailTo } = await attempt(db, input);
      return { ok: true, user, created, bound, mailTo };
    } catch (err) {
      if (err instanceof InviteeEmailUnverified) return { ok: false, code: 'INVITEE_EMAIL_UNVERIFIED' };
      if (!isEmailIdentityConflict(err)) throw err;
      // A concurrent invite may have created the account between our lookup and
      // insert; one retry finds it. A second conflict is the membership itself.
      if (tries >= 1) return { ok: false, code: 'EMAIL_IDENTITY_CONFLICT' };
    }
  }
}
