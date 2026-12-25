/**
 * Account resolution and linking for social login (#736) on the
 * `user_identities` table designed in #794.
 *
 * The rules, in the order they are checked:
 *
 *   1. **Known identity** `(issuer, subject)` → sign in that account. Its
 *      status must be `active`. The profile name is only filled where the
 *      account has none: Apple sends the name on the first authorization only,
 *      so a returning Apple user keeps the name stored then, and an edited
 *      name is never overwritten by a provider.
 *   2. **New identity, provider email matches an existing account** → link
 *      automatically ONLY when
 *        - the provider asserts `email_verified` (Google/Apple claim, GitHub
 *          primary + verified),
 *        - the account has verified its own address (`status = 'active'`;
 *          a self-registered account stays `invited` until it clicks the link),
 *        - and the account is a frontend-realm account (no Studio role on any
 *          site, not the bootstrap admin) — staff link deliberately, signed in,
 *        - the provider is a BUILT-IN one (Google, Apple, GitHub), and the
 *          account's address is not vouched for by generic identities alone.
 *          A generic provider is configured by a site admin, who therefore
 *          controls what it asserts (`email_verified`, `trustEmail`); on a
 *          pool shared by several sites that would let one site's admin sign
 *          in as another site's users. Generic identities link signed in.
 *      Otherwise refuse with a code that tells the client to sign in with the
 *      existing method first and link from the account (`/me/identities`).
 *   3. **New identity, no matching account** → create an `active` account
 *      (the provider verified the address) with the site's `subscriber` role.
 *      An unverified provider email never creates an account: it could claim
 *      an address its holder does not control.
 *
 * Matching uses the instance email-identity mode (#794 `emailLookup`): in
 * `root` mode a provider address resolves to the account of its root mailbox,
 * in `exact` mode only the same address matches.
 *
 * Generic providers (configured without code) follow the same rules. Their
 * `email_verified` comes from the configured claim, or from the admin's
 * explicit `trustEmail` switch (off by default); a provider marked
 * `emailOptional` (no address at all, e.g. Zalo) creates accounts with a
 * placeholder address that is never matched or linked.
 *
 * Anonymous accounts (`users.is_anonymous`) are upgraded IN PLACE by linking
 * an identity ({@link upgradeAnonymousWithIdentity}): same user id, same data.
 */

import { markEmailVerified, providerProvesAddress } from '../../services/auth/email-verified';
import { and, asc, count, eq, sql } from 'drizzle-orm';
import {
  DEFAULT_IDENTITY_POOL_ID,
  roles,
  userIdentities,
  userSites,
  users,
  LEGACY_EXTERNAL_ID_ISSUER,
  type Database,
} from '@lumibase/database';
import { insertMembershipUnlessRemoved } from '../../services/site-membership-removal';
import { emailLookup, isEmailIdentityConflict } from '../email-identity/service';
import { normalizeEmail } from '../login-guard/email-normalize';
import { SocialAuthError } from './errors';
import { placeholderEmail } from '../../services/auth/placeholder-email';
import { isSocialProvider, providerForIssuer, type SocialProfile } from './providers';
import { displayIssuer } from './generic';

export type AccountRow = typeof users.$inferSelect;

export interface IdentityRow {
  id: string;
  userId: string;
  issuer: string;
  subject: string;
  emailAtLink: string | null;
  /** Configured provider id that linked it; null on legacy rows and externally managed identities. */
  provider: string | null;
  createdAt: Date;
}

export type UpgradeResult = 'ok' | 'not_anonymous' | 'email_taken' | 'identity_taken';

/** Persistence used by the rules above; Drizzle in production, in-memory in tests. */
export interface IdentityRepo {
  findIdentity(issuer: string, subject: string): Promise<IdentityRow | null>;
  findUserById(userId: string): Promise<AccountRow | null>;
  findUserByEmail(email: string): Promise<AccountRow | null>;
  /** Bootstrap admin, or a role with `appAccess` on any site. */
  hasStudioAccess(user: AccountRow): Promise<boolean>;
  /** New account + subscriber membership + identity, atomically. `null` on an identity/email conflict. */
  createAccount(input: {
    siteId: string;
    profile: SocialProfile;
  }): Promise<AccountRow | null>;
  /** `false` when `(issuer, subject)` is already taken. */
  insertIdentity(userId: string, profile: SocialProfile): Promise<boolean>;
  /**
   * Add a subscriber membership on `siteId` when the account has none there.
   * Refuses (`403 MEMBERSHIP_REMOVED`) when a site admin or SCIM removed the
   * account from the site — only an admin re-add restores it.
   */
  ensureMembership(userId: string, siteId: string): Promise<void>;
  /** Set first/last name and avatar ONLY where the account has none. */
  fillMissingProfile(userId: string, profile: SocialProfile): Promise<AccountRow | null>;
  /** Record that the account proved the mailbox of `email`, its own address (#1250, item 4). */
  markEmailVerified(userId: string, email: string): Promise<void>;
  listIdentities(userId: string): Promise<IdentityRow[]>;
  deleteIdentity(userId: string, identityId: string): Promise<boolean>;
  /**
   * Turn an ANONYMOUS account into a regular one, atomically and in place
   * (same id): set the address (or keep the placeholder when `email` is null),
   * clear the anonymous flag and expiry, and insert `identity` when given.
   */
  upgradeAnonymous(userId: string, input: { email: string | null; identity?: SocialProfile }): Promise<UpgradeResult>;
}

export type SocialLoginOutcome = {
  user: AccountRow;
  /** `existing` identity, `linked` to an existing account, or account `created`. */
  via: 'existing' | 'linked' | 'created';
  /**
   * `linked` only: the caller's `holdAutoLink` kept the identity back (the
   * account needs a second factor first), so nothing was written yet.
   */
  linkPending?: boolean;
};

function assertActive(user: AccountRow): void {
  if (user.status === 'suspended') {
    throw new SocialAuthError('ACCOUNT_SUSPENDED', 403, 'This account is suspended.');
  }
  // Self-deleted (#1049): terminal. Never re-link, never recreate under the address.
  if (user.status === 'deleted') {
    throw new SocialAuthError('ACCOUNT_DISABLED', 403, 'This account has been deleted.');
  }
  if (user.status !== 'active') {
    throw new SocialAuthError(
      'ACCOUNT_NOT_VERIFIED',
      403,
      'This account has not verified its email address yet. Verify it, then sign in.',
    );
  }
}

function assertUsableEmail(profile: SocialProfile): void {
  if (!profile.email) {
    throw new SocialAuthError(
      'SOCIAL_EMAIL_MISSING',
      422,
      'The provider did not share an email address. Allow email access and try again.',
    );
  }
  if (!profile.emailVerified) {
    throw new SocialAuthError(
      'SOCIAL_EMAIL_UNVERIFIED',
      403,
      'The provider has not verified this email address. Verify it with the provider, or sign in another way.',
    );
  }
}

/**
 * One refusal for every reason an upgrade target is unusable — in particular
 * an address that already belongs to another account — so the response never
 * tells a guest whether some address is registered (merge is not supported:
 * the default and only behaviour is refuse).
 */
export function upgradeRefused(): SocialAuthError {
  return new SocialAuthError(
    'UPGRADE_REFUSED',
    409,
    'This guest account cannot be upgraded with these details. If you already have an account, sign in to it instead.',
  );
}

export async function resolveSocialLogin(
  repo: IdentityRepo,
  input: {
    siteId: string;
    profile: SocialProfile;
    /** Called before a brand-new account is created; throw to refuse. */
    beforeSignUp?: (profile: SocialProfile) => Promise<void>;
    /**
     * Called before an automatic link writes anything. `true` holds the link
     * back: the outcome is `linked` + `linkPending`, and the caller attaches
     * the identity itself once the account's second factor is verified.
     */
    holdAutoLink?: (user: AccountRow) => Promise<boolean>;
  },
): Promise<SocialLoginOutcome> {
  const { siteId, profile } = input;

  // 1. Known identity.
  const identity = await repo.findIdentity(profile.issuer, profile.subject);
  if (identity) {
    const user = await repo.findUserById(identity.userId);
    if (!user) throw new SocialAuthError('ACCOUNT_NOT_FOUND', 401, 'The linked account no longer exists.');
    assertActive(user);
    await repo.ensureMembership(user.id, siteId);
    const updated = await repo.fillMissingProfile(user.id, profile);
    // Only while the provider still asserts the account's own address.
    if (providerProvesAddress(profile, user.email)) await repo.markEmailVerified(user.id, user.email);
    return { user: updated ?? user, via: 'existing' };
  }

  if (!profile.email || !profile.emailVerified) {
    // A provider configured as releasing no (verified) address: a new account
    // without one, never matched or linked by email.
    if (profile.emailOptional) {
      await input.beforeSignUp?.(profile);
      const created = await repo.createAccount({ siteId, profile: { ...profile, email: null, emailVerified: false } });
      if (!created) throw new SocialAuthError('IDENTITY_CONFLICT', 409, 'This sign-in was linked concurrently. Try again.');
      return { user: created, via: 'created' };
    }
    assertUsableEmail(profile);
  }
  const email = profile.email!;

  // 2. Existing account with this address.
  const existing = await repo.findUserByEmail(email);
  if (existing) {
    if (existing.status === 'suspended' || existing.status === 'deleted') assertActive(existing);
    if (existing.status !== 'active') {
      throw new SocialAuthError(
        'LINK_REQUIRES_VERIFIED_ACCOUNT',
        409,
        'An account with this email exists but has not verified its address. Verify it and sign in, then link this provider from your account.',
      );
    }
    if (
      !isSocialProvider(profile.provider) ||
      (await repo.hasStudioAccess(existing)) ||
      (await addressVouchedOnlyByGeneric(repo, existing))
    ) {
      throw new SocialAuthError(
        'LINK_REQUIRES_SIGN_IN',
        409,
        'An account with this email already exists. Sign in with your existing method, then link this provider from your account settings.',
      );
    }
    if (await input.holdAutoLink?.(existing)) {
      return { user: existing, via: 'linked', linkPending: true };
    }
    if (!(await repo.insertIdentity(existing.id, profile))) {
      throw new SocialAuthError('IDENTITY_CONFLICT', 409, 'This sign-in was linked concurrently. Try again.');
    }
    await repo.ensureMembership(existing.id, siteId);
    const updated = await repo.fillMissingProfile(existing.id, profile);
    // Linking requires the provider to verify this very address.
    await repo.markEmailVerified(existing.id, existing.email);
    return { user: updated ?? existing, via: 'linked' };
  }

  // 3. Brand-new account.
  await input.beforeSignUp?.(profile);
  const created = await repo.createAccount({ siteId, profile });
  if (!created) {
    throw new SocialAuthError(
      'LINK_REQUIRES_SIGN_IN',
      409,
      'An account with this email already exists. Sign in with your existing method, then link this provider from your account settings.',
    );
  }
  // Created from a provider-verified address.
  await repo.markEmailVerified(created.id, created.email);
  return { user: created, via: 'created' };
}

/**
 * True when nothing but generic (site-configured) identities vouches for the
 * account's address: no password and every linked identity came from a
 * generic provider. A generic IdP is whatever a site admin configured, so it
 * can assert any address; an account it created must not receive a built-in
 * provider's identity automatically (pre-account-takeover), only by a
 * signed-in link.
 */
async function addressVouchedOnlyByGeneric(repo: IdentityRepo, user: AccountRow): Promise<boolean> {
  if (user.passwordHash) return false;
  const identities = await repo.listIdentities(user.id);
  return identities.length > 0 && identities.every((i) => i.provider !== null && !isSocialProvider(i.provider));
}

/**
 * Attach a provider identity to the SIGNED-IN account. The person proved
 * control of both (a live session + a fresh provider authorization), so the
 * provider email does not have to match. Refused when the identity already
 * belongs to someone else.
 */
export async function linkIdentityToUser(
  repo: IdentityRepo,
  input: { userId: string; profile: SocialProfile },
): Promise<{ status: 'linked' | 'already_linked'; identity: IdentityRow | null; upgraded?: boolean }> {
  const { userId, profile } = input;
  const existing = await repo.findIdentity(profile.issuer, profile.subject);
  if (existing) {
    if (existing.userId === userId) return { status: 'already_linked', identity: existing };
    throw new SocialAuthError(
      'IDENTITY_ALREADY_LINKED',
      409,
      'This provider account is already linked to a different LumiBase account.',
    );
  }
  const user = await repo.findUserById(userId);
  if (!user) throw new SocialAuthError('ACCOUNT_NOT_FOUND', 401, 'Account not found.');
  assertActive(user);
  if (user.isAnonymous) {
    await upgradeAnonymousWithIdentity(repo, { user, profile });
    return { status: 'linked', identity: await repo.findIdentity(profile.issuer, profile.subject), upgraded: true };
  }
  if (!(await repo.insertIdentity(userId, profile))) {
    throw new SocialAuthError('IDENTITY_ALREADY_LINKED', 409, 'This provider account is already linked to a different LumiBase account.');
  }
  await repo.fillMissingProfile(userId, profile);
  return { status: 'linked', identity: await repo.findIdentity(profile.issuer, profile.subject) };
}

/**
 * Upgrade an anonymous account by linking a provider identity. The account
 * keeps its id (and so every row attached to it). The provider address
 * becomes the account's address only when the provider verified it (or the
 * provider is configured `trustEmail`); a provider configured `emailOptional`
 * may upgrade without one. An address that belongs to another account is
 * refused with {@link upgradeRefused} — never merged.
 */
export async function upgradeAnonymousWithIdentity(
  repo: IdentityRepo,
  input: { user: AccountRow; profile: SocialProfile },
): Promise<void> {
  const { user, profile } = input;
  const email = profile.email && profile.emailVerified ? profile.email : null;
  if (!email && !profile.emailOptional) assertUsableEmail(profile);
  if (email) {
    const owner = await repo.findUserByEmail(email);
    if (owner && owner.id !== user.id) throw upgradeRefused();
  }
  const result = await repo.upgradeAnonymous(user.id, { email, identity: profile });
  if (result === 'identity_taken') {
    throw new SocialAuthError('IDENTITY_ALREADY_LINKED', 409, 'This provider account is already linked to a different LumiBase account.');
  }
  if (result === 'email_taken') throw upgradeRefused();
  if (result === 'not_anonymous') throw new SocialAuthError('NOT_ANONYMOUS', 409, 'This account is not a guest account.');
}

export interface IdentityView {
  id: string;
  /** Configured provider id (`google`, `microsoft`, `line`…), or `external`. */
  provider: string;
  issuer: string;
  emailAtLink: string | null;
  createdAt: string;
  /** False for the legacy external-JWT identity (managed by its issuer). */
  unlinkable: boolean;
}

function identityProvider(row: IdentityRow): string | null {
  if (row.issuer === LEGACY_EXTERNAL_ID_ISSUER) return null;
  return row.provider ?? providerForIssuer(row.issuer);
}

export function toIdentityView(row: IdentityRow): IdentityView {
  const provider = identityProvider(row);
  return {
    id: row.id,
    provider: provider ?? 'external',
    issuer: displayIssuer(row.issuer),
    emailAtLink: row.emailAtLink,
    createdAt: row.createdAt.toISOString(),
    unlinkable: provider !== null,
  };
}

/**
 * Remove one of the caller's identities. Refuses to remove the last way into
 * the account (no password and no other identity), and refuses the legacy
 * external-JWT identity, which the external issuer — not the member — manages.
 */
export async function unlinkIdentity(
  repo: IdentityRepo,
  input: { userId: string; identityId: string },
): Promise<IdentityRow> {
  const identities = await repo.listIdentities(input.userId);
  const target = identities.find((i) => i.id === input.identityId);
  if (!target) throw new SocialAuthError('NOT_FOUND', 404, 'Linked identity not found.');
  if (!identityProvider(target)) {
    throw new SocialAuthError(
      'IDENTITY_MANAGED_EXTERNALLY',
      409,
      'This identity comes from your organisation’s identity provider and cannot be unlinked here.',
    );
  }
  const user = await repo.findUserById(input.userId);
  const hasPassword = !!user?.passwordHash;
  const remaining = identities.length - 1 + (hasPassword ? 1 : 0);
  if (remaining < 1) {
    throw new SocialAuthError(
      'LAST_LOGIN_METHOD',
      409,
      'This is your only way to sign in. Set a password or link another provider first.',
    );
  }
  if (!(await repo.deleteIdentity(input.userId, input.identityId))) {
    throw new SocialAuthError('NOT_FOUND', 404, 'Linked identity not found.');
  }
  return target;
}

// ── Drizzle repository ────────────────────────────────────────────────────

/** Rolls the upgrade transaction back when the identity is already linked elsewhere. */
class IdentityTaken extends Error {}

function isUniqueViolation(err: unknown): boolean {
  for (let e: unknown = err, depth = 0; e && typeof e === 'object' && depth < 4; depth += 1) {
    if ((e as { code?: unknown }).code === '23505') return true;
    e = (e as { cause?: unknown }).cause;
  }
  return false;
}

export function drizzleIdentityRepo(
  db: Database,
  resolveSubscriberRole: (siteId: string) => Promise<string>,
  /**
   * Identity pool every lookup is confined to (#1202): `(issuer, subject)` and
   * the email match only ever resolve to accounts of this pool, and a new
   * account is created in it.
   */
  poolId: string = DEFAULT_IDENTITY_POOL_ID,
): IdentityRepo {
  const identityCols = {
    id: userIdentities.id,
    userId: userIdentities.userId,
    issuer: userIdentities.issuer,
    subject: userIdentities.subject,
    emailAtLink: userIdentities.emailAtLink,
    provider: userIdentities.provider,
    createdAt: userIdentities.createdAt,
  };

  return {
    async findIdentity(issuer, subject) {
      const [row] = await db
        .select(identityCols)
        .from(userIdentities)
        .where(and(eq(userIdentities.poolId, poolId), eq(userIdentities.issuer, issuer), eq(userIdentities.subject, subject)))
        .limit(1);
      return row ?? null;
    },

    async findUserById(userId) {
      const [row] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
      return row ?? null;
    },

    async findUserByEmail(email) {
      const { where } = await emailLookup(db, normalizeEmail(email), poolId);
      const [row] = await db.select().from(users).where(where).limit(1);
      return row ?? null;
    },

    async hasStudioAccess(user) {
      if (user.isBootstrap) return true;
      const [row] = await db
        .select({ n: count() })
        .from(userSites)
        .innerJoin(roles, eq(roles.id, userSites.roleId))
        .where(and(eq(userSites.userId, user.id), eq(roles.appAccess, true)));
      return (row?.n ?? 0) > 0;
    },

    async createAccount({ siteId, profile }) {
      const roleId = await resolveSubscriberRole(siteId);
      try {
        return await db.transaction(async (tx) => {
          const [created] = await tx
            .insert(users)
            .values({
              // A provider that releases no verified address (`emailOptional`)
              // gets an undeliverable placeholder, never the unverified value.
              email: profile.email && profile.emailVerified ? profile.email : placeholderEmail('noemail'),
              firstName: profile.firstName,
              lastName: profile.lastName,
              avatar: profile.avatar,
              // The provider verified the address; no password is set.
              status: 'active',
              ...(poolId === DEFAULT_IDENTITY_POOL_ID ? {} : { poolId }),
            })
            .returning();
          if (!created) return null;
          await tx.insert(userSites).values({ userId: created.id, siteId, roleId });
          await tx.insert(userIdentities).values({
            userId: created.id,
            issuer: profile.issuer,
            subject: profile.subject,
            emailAtLink: profile.email,
            provider: profile.provider,
          });
          return created;
        });
      } catch (err) {
        if (isEmailIdentityConflict(err) || isUniqueViolation(err)) return null;
        throw err;
      }
    },

    async insertIdentity(userId, profile) {
      const inserted = await db
        .insert(userIdentities)
        .values({ userId, issuer: profile.issuer, subject: profile.subject, emailAtLink: profile.email, provider: profile.provider })
        // `pool_id` is the account's (trigger, migration 0080); the unique key
        // is `(pool_id, issuer, subject)`.
        .onConflictDoNothing({ target: [userIdentities.poolId, userIdentities.issuer, userIdentities.subject] })
        .returning({ id: userIdentities.id });
      return inserted.length > 0;
    },

    async ensureMembership(userId, siteId) {
      const [member] = await db
        .select({ userId: userSites.userId })
        .from(userSites)
        .where(and(eq(userSites.userId, userId), eq(userSites.siteId, siteId)))
        .limit(1);
      if (member) return;
      const roleId = await resolveSubscriberRole(siteId);
      try {
        // Never re-creates a membership a site admin or SCIM removed.
        if (await insertMembershipUnlessRemoved(db, userId, siteId, roleId)) return;
      } catch (err) {
        // A strict site already has another account for this mailbox (#794).
        if (isEmailIdentityConflict(err)) {
          throw new SocialAuthError(
            'LINK_REQUIRES_SIGN_IN',
            409,
            'Another account for this mailbox is already a member of this site. Sign in with it instead.',
          );
        }
        throw err;
      }
      // Not inserted: a concurrent login created it, or the removal record blocks it.
      const [now] = await db
        .select({ userId: userSites.userId })
        .from(userSites)
        .where(and(eq(userSites.userId, userId), eq(userSites.siteId, siteId)))
        .limit(1);
      if (now) return;
      throw new SocialAuthError(
        'MEMBERSHIP_REMOVED',
        403,
        'You were removed from this site. Ask a site admin to add you back.',
      );
    },

    async fillMissingProfile(userId, profile) {
      if (!profile.firstName && !profile.lastName && !profile.avatar) return null;
      const [row] = await db
        .update(users)
        .set({
          firstName: sql`coalesce(nullif(${users.firstName}, ''), ${profile.firstName})`,
          lastName: sql`coalesce(nullif(${users.lastName}, ''), ${profile.lastName})`,
          avatar: sql`coalesce(nullif(${users.avatar}, ''), ${profile.avatar})`,
        })
        .where(eq(users.id, userId))
        .returning();
      return row ?? null;
    },

    async markEmailVerified(userId, email) {
      await markEmailVerified(db, userId, email);
    },

    async listIdentities(userId) {
      return db
        .select(identityCols)
        .from(userIdentities)
        .where(eq(userIdentities.userId, userId))
        .orderBy(asc(userIdentities.createdAt));
    },

    async upgradeAnonymous(userId, { email, identity }) {
      try {
        return await db.transaction(async (tx) => {
          const [updated] = await tx
            .update(users)
            .set({
              isAnonymous: false,
              anonymousExpiresAt: null,
              ...(email ? { email } : {}),
              // New session generation: the guest's access JWTs die (the
              // route also revokes its refresh tokens and mints a new session).
              tokenVersion: sql`${users.tokenVersion} + 1`,
              updatedAt: new Date(),
            })
            // Conditional: a concurrent upgrade or the cleanup job wins cleanly.
            .where(and(eq(users.id, userId), eq(users.isAnonymous, true), eq(users.status, 'active')))
            .returning({ id: users.id });
          if (!updated) return 'not_anonymous' as const;
          if (identity) {
            const inserted = await tx
              .insert(userIdentities)
              .values({
                userId,
                issuer: identity.issuer,
                subject: identity.subject,
                emailAtLink: identity.email,
                provider: identity.provider,
              })
              .onConflictDoNothing({ target: [userIdentities.poolId, userIdentities.issuer, userIdentities.subject] })
              .returning({ id: userIdentities.id });
            if (inserted.length === 0) throw new IdentityTaken();
          }
          return 'ok' as const;
        });
      } catch (err) {
        if (err instanceof IdentityTaken) return 'identity_taken';
        if (isEmailIdentityConflict(err) || isUniqueViolation(err)) return 'email_taken';
        throw err;
      }
    },

    async deleteIdentity(userId, identityId) {
      const removed = await db
        .delete(userIdentities)
        .where(and(eq(userIdentities.id, identityId), eq(userIdentities.userId, userId)))
        .returning({ id: userIdentities.id });
      return removed.length > 0;
    },
  };
}
