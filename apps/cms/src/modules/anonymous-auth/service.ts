/**
 * Anonymous (guest) accounts of the frontend realm.
 *
 * A guest account is a normal `users` row with `is_anonymous = true`: it has
 * a stable id from the first request, so everything the visitor creates is
 * attached to it, and it can later be upgraded IN PLACE — same id, same data —
 * by a password + emailed code, an emailed code alone, or a social identity.
 *
 *   - It has no address: `email` is an undeliverable placeholder
 *     (`placeholder-email.ts`) that no provider can assert and no email rule
 *     matches.
 *   - It is short-lived: `anonymous_expires_at` (site setting
 *     `auth.anonymous.ttlHours`, 7 days by default). Past it, sign-in stops
 *     working and {@link cleanupExpiredAnonymousAccounts} deletes it.
 *   - It may not use sensitive actions (`guard.ts`).
 *   - Upgrading into an address another account owns is REFUSED, never
 *     merged, with the same answer as every other refusal, so a guest cannot
 *     probe which addresses are registered.
 */

import { and, eq, inArray, lte, sql } from 'drizzle-orm';
import { DEFAULT_IDENTITY_POOL_ID, userSites, users, type Database } from '@lumibase/database';
import { placeholderEmail } from '../../services/auth/placeholder-email';
import { findUserByEmail } from '../../services/auth/identity-pool';
import { isEmailIdentityConflict } from '../email-identity/service';

export type UserRow = typeof users.$inferSelect;

export async function createAnonymousAccount(
  db: Database,
  input: { siteId: string; poolId: string; roleId: string; ttlHours: number; now?: Date },
): Promise<UserRow> {
  const now = input.now ?? new Date();
  const expiresAt = new Date(now.getTime() + input.ttlHours * 3600_000);
  return db.transaction(async (tx) => {
    const [created] = await tx
      .insert(users)
      .values({
        email: placeholderEmail('anon'),
        status: 'active',
        isAnonymous: true,
        anonymousExpiresAt: expiresAt,
        ...(input.poolId === DEFAULT_IDENTITY_POOL_ID ? {} : { poolId: input.poolId }),
      })
      .returning();
    if (!created) throw new Error('anonymous account insert returned no row');
    await tx.insert(userSites).values({ userId: created.id, siteId: input.siteId, roleId: input.roleId });
    return created;
  });
}

/** True when `email` belongs to an account other than `selfId` in `poolId`. */
export async function emailTakenByAnother(db: Database, poolId: string, email: string, selfId: string): Promise<boolean> {
  const owner = await findUserByEmail(db, poolId, email);
  return !!owner && owner.id !== selfId;
}

export type EmailUpgradeResult = { ok: true; user: UserRow } | { ok: false; reason: 'not_anonymous' | 'email_taken' };

function isUniqueViolation(err: unknown): boolean {
  for (let e: unknown = err, depth = 0; e && typeof e === 'object' && depth < 4; depth += 1) {
    if ((e as { code?: unknown }).code === '23505') return true;
    e = (e as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * Upgrade a guest to a regular account with a verified address (and a
 * password when one was chosen). Conditional on the row still being an
 * active guest, so a concurrent upgrade or the cleanup job wins cleanly; the
 * unique email index is the backstop against a concurrent registration.
 * Bumps `tokenVersion`: access tokens carrying the placeholder address die.
 */
export async function upgradeAnonymousWithEmail(
  db: Database,
  input: { userId: string; email: string; passwordHash: string | null; now?: Date },
): Promise<EmailUpgradeResult> {
  const now = input.now ?? new Date();
  try {
    const [row] = await db
      .update(users)
      .set({
        email: input.email,
        isAnonymous: false,
        anonymousExpiresAt: null,
        ...(input.passwordHash ? { passwordHash: input.passwordHash, passwordChangedAt: now } : {}),
        tokenVersion: sql`${users.tokenVersion} + 1`,
        updatedAt: now,
      })
      .where(and(eq(users.id, input.userId), eq(users.isAnonymous, true), eq(users.status, 'active')))
      .returning();
    return row ? { ok: true, user: row } : { ok: false, reason: 'not_anonymous' };
  } catch (err) {
    if (isEmailIdentityConflict(err) || isUniqueViolation(err)) return { ok: false, reason: 'email_taken' };
    throw err;
  }
}

/** Whether a guest's lifetime is over (also refused by `withAuth`). */
export function anonymousExpired(user: Pick<UserRow, 'isAnonymous' | 'anonymousExpiresAt'>, now = new Date()): boolean {
  return !!user.isAnonymous && !!user.anonymousExpiresAt && user.anonymousExpiresAt.getTime() <= now.getTime();
}

const FOREIGN_KEY_VIOLATION = '23503';

function isForeignKeyViolation(err: unknown): boolean {
  for (let e: unknown = err, depth = 0; e && typeof e === 'object' && depth < 4; depth += 1) {
    if ((e as { code?: unknown }).code === FOREIGN_KEY_VIOLATION) return true;
    e = (e as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * Cleanup job: delete guest accounts whose lifetime is over and that were
 * never upgraded. Memberships, identities and other owned rows cascade. A row
 * another table still references without a cascade cannot be deleted: it is
 * retired instead (`status = 'deleted'`, terminal — no sign-in ever again),
 * so the job never fails on it and never retries it. Bounded per pass.
 *
 * `users` is identity-global (no `site_id`), so this runs once on the system
 * connection, not per site.
 */
export async function cleanupExpiredAnonymousAccounts(
  db: Database,
  options: { now?: Date; batchSize?: number } = {},
): Promise<{ deleted: number; retired: number }> {
  const now = options.now ?? new Date();
  const expired = await db
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.isAnonymous, true), lte(users.anonymousExpiresAt, now)))
    .limit(options.batchSize ?? 500);
  if (expired.length === 0) return { deleted: 0, retired: 0 };
  const ids = expired.map((r) => r.id);
  // Fast path: the whole batch at once. Re-checks the predicate so an account
  // upgraded since the select is never touched.
  const stillGuest = and(inArray(users.id, ids), eq(users.isAnonymous, true), lte(users.anonymousExpiresAt, now));
  try {
    const removed = await db.delete(users).where(stillGuest).returning({ id: users.id });
    return { deleted: removed.length, retired: 0 };
  } catch (err) {
    if (!isForeignKeyViolation(err)) throw err;
  }
  let deleted = 0;
  let retired = 0;
  for (const id of ids) {
    const one = and(eq(users.id, id), eq(users.isAnonymous, true), lte(users.anonymousExpiresAt, now));
    try {
      deleted += (await db.delete(users).where(one).returning({ id: users.id })).length;
    } catch (err) {
      if (!isForeignKeyViolation(err)) throw err;
      const done = await db
        .update(users)
        .set({ status: 'deleted', isAnonymous: false, anonymousExpiresAt: null, updatedAt: now })
        .where(one)
        .returning({ id: users.id });
      retired += done.length;
    }
  }
  return { deleted, retired };
}

/** Scheduled entry (hourly, both runtimes). Best-effort: never throws. */
export async function runScheduledAnonymousCleanup(db: Database): Promise<{ deleted: number; retired: number }> {
  try {
    const result = await cleanupExpiredAnonymousAccounts(db);
    if (result.deleted || result.retired) {
      console.log(`[lumibase-cms] anonymous cleanup removed ${result.deleted}, retired ${result.retired} expired guest account(s).`);
    }
    return result;
  } catch (err) {
    console.error('[lumibase-cms] anonymous cleanup failed:', err instanceof Error ? err.message : 'unknown error');
    return { deleted: 0, retired: 0 };
  }
}
