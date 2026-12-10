import { and, eq, sql } from 'drizzle-orm';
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

/**
 * Self-service membership creation (external-JWT JIT, social login): insert the
 * `(userId, siteId)` membership if — and only if — there is none and no admin
 * removal is recorded for it. An existing membership is left as is (its role
 * is the admins' call). One statement, so a removal committed before it runs is
 * always honoured. Returns whether a row was inserted; `false` means either a
 * concurrent login created it or a removal record blocks it — callers re-check
 * the membership to tell the two apart.
 */
export async function insertMembershipUnlessRemoved(
  db: Pick<Database, 'execute'>,
  userId: string,
  siteId: string,
  roleId: string | null,
): Promise<boolean> {
  const inserted = await db.execute(sql`
    INSERT INTO ${userSites} (user_id, site_id, role_id)
    SELECT ${userId}, ${siteId}, ${roleId}::text
    WHERE NOT EXISTS (
      SELECT 1 FROM ${userSiteRemovals}
      WHERE ${userSiteRemovals.siteId} = ${siteId} AND ${userSiteRemovals.userId} = ${userId}
    )
    ON CONFLICT (user_id, site_id) DO NOTHING
    RETURNING user_id`);
  return (inserted as unknown as unknown[]).length > 0;
}
