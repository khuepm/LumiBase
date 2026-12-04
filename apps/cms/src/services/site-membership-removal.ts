import { and, eq } from 'drizzle-orm';
import { userSiteRemovals, userSites, type Database } from '@lumibase/database';

/**
 * Remove a site membership and record the removal, in one transaction.
 *
 * The removal record (`lumibase_user_site_removals`) is what stops external-JWT
 * JIT provisioning from re-creating the membership on the member's next login —
 * without it, deleting the `user_sites` row did not revoke an SSO user's access.
 * Re-adding the member is an explicit admin action that writes `user_sites`
 * directly; JIT never clears the record.
 *
 * Returns the deleted membership row, or `undefined` when there was none (no
 * record is written then).
 */
export async function removeSiteMembership(
  db: Database,
  siteId: string,
  userId: string,
  removedBy: string | null = null,
): Promise<typeof userSites.$inferSelect | undefined> {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .delete(userSites)
      .where(and(eq(userSites.siteId, siteId), eq(userSites.userId, userId)))
      .returning();
    if (!row) return undefined;
    const removedAt = new Date();
    await tx
      .insert(userSiteRemovals)
      .values({ siteId, userId, removedBy, removedAt })
      .onConflictDoUpdate({
        target: [userSiteRemovals.siteId, userSiteRemovals.userId],
        set: { removedBy, removedAt },
      });
    return row;
  });
}
