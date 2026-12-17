/**
 * Self-service account deletion (#1049).
 *
 * MVP scope: the account becomes `status = 'deleted'` (a soft delete) and every
 * credential that could still act as the user is destroyed. What happens to
 * the account's content and profile afterwards (hard delete, anonymisation,
 * grace period) is decided later and is deliberately NOT done here.
 *
 * All statements cross sites — the user's refresh tokens, memberships and API
 * keys live under every site they belong to — so callers pass the system-role
 * database (`systemDbFor(c)`), never the site-scoped request db.
 */

import { and, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import {
  apiKeys,
  organizationMembers,
  refreshTokens,
  userMetadata,
  roles,
  sites,
  userPasskeys,
  userRoles,
  userSites,
  userTotpCredentials,
  userTotpRecoveryCodes,
  users,
  type Database,
} from '@lumibase/database';
import type { AccountDeletionBlocker } from '@lumibase/contracts/schemas';

export type AccountDeletionDb = Pick<Database, 'select' | 'update' | 'delete' | 'transaction'>;
type ReadDb = Pick<Database, 'select'>;

export interface DeletionAccount {
  id: string;
  email: string;
  status: string;
  isBootstrap: boolean;
  passwordHash: string | null;
}

export async function loadDeletionAccount(db: ReadDb, userId: string): Promise<DeletionAccount | null> {
  const [row] = await db
    .select({
      id: users.id,
      email: users.email,
      status: users.status,
      isBootstrap: users.isBootstrap,
      passwordHash: users.passwordHash,
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return row ?? null;
}

/** The typed confirmation must name the account: case-insensitive, trimmed. */
export function emailConfirmationMatches(account: { email: string }, typed: string): boolean {
  return typed.trim().toLowerCase() === account.email.trim().toLowerCase();
}

/** Sites where `userId` holds an `admin_access` role, directly or as an extra role. */
async function sitesAdministeredBy(db: ReadDb, userId: string): Promise<string[]> {
  const direct = await db
    .select({ siteId: userSites.siteId })
    .from(userSites)
    .innerJoin(roles, and(eq(roles.id, userSites.roleId), eq(roles.siteId, userSites.siteId)))
    .where(and(eq(userSites.userId, userId), eq(roles.adminAccess, true)));
  const extra = await db
    .select({ siteId: userRoles.siteId })
    .from(userRoles)
    .innerJoin(roles, and(eq(roles.id, userRoles.roleId), eq(roles.siteId, userRoles.siteId)))
    .where(and(eq(userRoles.userId, userId), eq(roles.adminAccess, true)));
  return [...new Set([...direct, ...extra].map((r) => r.siteId))].sort();
}

/**
 * Whether an ACTIVE account other than `userId` can still administer `siteId`:
 * an `admin_access` role on the site, an owner/admin of the site's
 * organization (who inherits the administrator role), or the bootstrap admin.
 */
async function otherSiteAdminExists(db: ReadDb, siteId: string, userId: string): Promise<boolean> {
  const [direct] = await db
    .select({ id: users.id })
    .from(userSites)
    .innerJoin(users, eq(users.id, userSites.userId))
    .innerJoin(roles, and(eq(roles.id, userSites.roleId), eq(roles.siteId, userSites.siteId)))
    .where(and(
      eq(userSites.siteId, siteId),
      ne(userSites.userId, userId),
      eq(users.status, 'active'),
      eq(roles.adminAccess, true),
    ))
    .limit(1);
  if (direct) return true;

  const [extra] = await db
    .select({ id: users.id })
    .from(userRoles)
    .innerJoin(users, eq(users.id, userRoles.userId))
    .innerJoin(roles, and(eq(roles.id, userRoles.roleId), eq(roles.siteId, userRoles.siteId)))
    .where(and(
      eq(userRoles.siteId, siteId),
      ne(userRoles.userId, userId),
      eq(users.status, 'active'),
      eq(roles.adminAccess, true),
    ))
    .limit(1);
  if (extra) return true;

  const [viaOrg] = await db
    .select({ id: users.id })
    .from(sites)
    .innerJoin(organizationMembers, eq(organizationMembers.organizationId, sites.organizationId))
    .innerJoin(users, eq(users.id, organizationMembers.userId))
    .where(and(
      eq(sites.id, siteId),
      ne(organizationMembers.userId, userId),
      inArray(organizationMembers.role, ['owner', 'admin']),
      eq(users.status, 'active'),
    ))
    .limit(1);
  if (viaOrg) return true;

  const [bootstrap] = await db
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.isBootstrap, true), ne(users.id, userId), eq(users.status, 'active')))
    .limit(1);
  return Boolean(bootstrap);
}

/** Any ACTIVE account other than `userId` with an `admin_access` role on any site. */
async function otherInstanceAdminExists(db: ReadDb, userId: string): Promise<boolean> {
  const [direct] = await db
    .select({ id: users.id })
    .from(userSites)
    .innerJoin(users, eq(users.id, userSites.userId))
    .innerJoin(roles, and(eq(roles.id, userSites.roleId), eq(roles.siteId, userSites.siteId)))
    .where(and(ne(userSites.userId, userId), eq(users.status, 'active'), eq(roles.adminAccess, true)))
    .limit(1);
  if (direct) return true;
  const [extra] = await db
    .select({ id: users.id })
    .from(userRoles)
    .innerJoin(users, eq(users.id, userRoles.userId))
    .innerJoin(roles, and(eq(roles.id, userRoles.roleId), eq(roles.siteId, userRoles.siteId)))
    .where(and(ne(userRoles.userId, userId), eq(users.status, 'active'), eq(roles.adminAccess, true)))
    .limit(1);
  return Boolean(extra);
}

/**
 * Everything that forbids deleting this account, so the instance never loses
 * the last person able to administer it. Empty = deletable.
 *
 *   - `LAST_ORGANIZATION_OWNER` — the only active owner of an organization
 *     (same rule as `ensureAnotherOrganizationOwner`, but an owner whose
 *     account is not active does not count);
 *   - `LAST_SITE_ADMIN` — holds an `admin_access` role on a site that no other
 *     active account can administer;
 *   - `LAST_INSTANCE_ADMIN` — the bootstrap admin while no other active
 *     account holds an administrator role anywhere.
 */
export async function findDeletionBlockers(
  db: ReadDb,
  account: Pick<DeletionAccount, 'id' | 'isBootstrap'>,
): Promise<AccountDeletionBlocker[]> {
  const blockers: AccountDeletionBlocker[] = [];

  const owned = await db
    .select({ organizationId: organizationMembers.organizationId })
    .from(organizationMembers)
    .where(and(eq(organizationMembers.userId, account.id), eq(organizationMembers.role, 'owner')));
  const lastOwnerOf: string[] = [];
  for (const { organizationId } of owned) {
    const [other] = await db
      .select({ id: users.id })
      .from(organizationMembers)
      .innerJoin(users, eq(users.id, organizationMembers.userId))
      .where(and(
        eq(organizationMembers.organizationId, organizationId),
        eq(organizationMembers.role, 'owner'),
        ne(organizationMembers.userId, account.id),
        eq(users.status, 'active'),
      ))
      .limit(1);
    if (!other) lastOwnerOf.push(organizationId);
  }
  if (lastOwnerOf.length > 0) blockers.push({ code: 'LAST_ORGANIZATION_OWNER', ids: lastOwnerOf.sort() });

  const lastAdminOf: string[] = [];
  for (const siteId of await sitesAdministeredBy(db, account.id)) {
    if (!(await otherSiteAdminExists(db, siteId, account.id))) lastAdminOf.push(siteId);
  }
  if (lastAdminOf.length > 0) blockers.push({ code: 'LAST_SITE_ADMIN', ids: lastAdminOf });

  if (account.isBootstrap && !(await otherInstanceAdminExists(db, account.id))) {
    blockers.push({ code: 'LAST_INSTANCE_ADMIN', ids: [] });
  }
  return blockers;
}

export interface AccountDeletionResult {
  revokedRefreshTokens: number;
  removedPasskeys: number;
  removedTotp: boolean;
  removedRecoveryCodes: number;
  revokedApiKeys: string[];
}

/** Another request deleted (or disabled) the account first. */
export class AccountNoLongerActiveError extends Error {
  constructor() {
    super('account-deletion: account is no longer active');
  }
}

/**
 * Soft-delete the account and destroy every credential, in one transaction:
 *
 *   - `status = 'deleted'`, `tokenVersion + 1` (every outstanding access JWT
 *     dies), `passwordChangedAt = now` (every outstanding reset link dies),
 *     the `tfa` mirror cleared;
 *   - every live refresh token on EVERY site revoked;
 *   - passkeys, TOTP credential and recovery codes deleted;
 *   - the per-site application metadata deleted on every site;
 *   - API keys the user created and that are still live revoked.
 *
 * The `status = 'active'` predicate on the update makes a concurrent second
 * request a no-op that throws {@link AccountNoLongerActiveError}. A caller
 * deleting on the owner's behalf (the identity service) may also accept other
 * non-terminal states through `fromStatuses`; `deleted` is never one of them.
 */
export async function executeAccountDeletion(
  db: AccountDeletionDb,
  userId: string,
  now: Date = new Date(),
  fromStatuses: readonly ('active' | 'invited' | 'suspended')[] = ['active'],
): Promise<AccountDeletionResult> {
  return db.transaction(async (tx) => {
    const flipped = await tx
      .update(users)
      .set({
        status: 'deleted',
        tokenVersion: sql`${users.tokenVersion} + 1`,
        passwordChangedAt: now,
        tfa: {},
        updatedAt: now,
      })
      .where(and(
        eq(users.id, userId),
        fromStatuses.length === 1 ? eq(users.status, fromStatuses[0]!) : inArray(users.status, [...fromStatuses]),
      ))
      .returning({ id: users.id });
    if (flipped.length === 0) throw new AccountNoLongerActiveError();

    const tokens = await tx
      .update(refreshTokens)
      .set({ revokedAt: now })
      .where(and(eq(refreshTokens.userId, userId), isNull(refreshTokens.revokedAt)))
      .returning({ id: refreshTokens.id });
    const passkeys = await tx
      .delete(userPasskeys)
      .where(eq(userPasskeys.userId, userId))
      .returning({ id: userPasskeys.id });
    const totp = await tx
      .delete(userTotpCredentials)
      .where(eq(userTotpCredentials.userId, userId))
      .returning({ userId: userTotpCredentials.userId });
    const codes = await tx
      .delete(userTotpRecoveryCodes)
      .where(eq(userTotpRecoveryCodes.userId, userId))
      .returning({ id: userTotpRecoveryCodes.id });
    // The account row stays (soft delete), so its foreign key never cascades.
    await tx.delete(userMetadata).where(eq(userMetadata.userId, userId));
    const keys = await tx
      .update(apiKeys)
      .set({ revokedAt: now, revokedBy: userId })
      .where(and(eq(apiKeys.createdBy, userId), isNull(apiKeys.revokedAt)))
      .returning({ id: apiKeys.id });

    return {
      revokedRefreshTokens: tokens.length,
      removedPasskeys: passkeys.length,
      removedTotp: totp.length > 0,
      removedRecoveryCodes: codes.length,
      revokedApiKeys: keys.map((k) => k.id).sort(),
    };
  });
}
