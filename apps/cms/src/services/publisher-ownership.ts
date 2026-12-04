/**
 * Publisher ownership lookups (#649) shared by the publisher self-service
 * routes and the publish / lifecycle gates. Publisher tables are global (the
 * catalog is instance-global, `site_id IS NULL`), so no site filter applies:
 * access is decided by `lumibase_publisher_members`.
 */

import { and, eq } from 'drizzle-orm';
import {
  marketplaceSlugs,
  publisherKeys,
  publisherMembers,
  publisherNamespaces,
  type Database,
} from '@lumibase/database';
import { PUBLISHER_ROLES, slugInNamespace, type PublisherRole } from './marketplace-publishers';

/** The caller's role on a publisher, or null when not a member. */
export async function publisherRoleOf(
  db: Database,
  publisherId: string,
  userId: string | null | undefined,
): Promise<PublisherRole | null> {
  if (!userId) return null;
  const [row] = await db
    .select({ role: publisherMembers.role })
    .from(publisherMembers)
    .where(and(eq(publisherMembers.publisherId, publisherId), eq(publisherMembers.userId, userId)))
    .limit(1);
  const role = row?.role as PublisherRole | undefined;
  return role && (PUBLISHER_ROLES as readonly string[]).includes(role) ? role : null;
}

/** Publisher a registered key belongs to (null: env key, operator-seeded key, or unknown). */
export async function keyPublisherId(db: Database, keyId: string): Promise<string | null> {
  const [row] = await db
    .select({ publisherId: publisherKeys.publisherId })
    .from(publisherKeys)
    .where(eq(publisherKeys.keyId, keyId))
    .limit(1);
  return row?.publisherId ?? null;
}

/** Explicit claim on a slug (case-insensitive), if any. */
export async function slugClaim(db: Database, slug: string): Promise<{ publisherId: string } | null> {
  const [row] = await db
    .select({ publisherId: marketplaceSlugs.publisherId })
    .from(marketplaceSlugs)
    .where(eq(marketplaceSlugs.slug, slug.toLowerCase()))
    .limit(1);
  return row ?? null;
}

/** The verified namespace (and its publisher) a slug falls in, if any. */
export async function verifiedNamespaceOf(
  db: Database,
  slug: string,
): Promise<{ id: string; namespace: string; publisherId: string } | null> {
  const rows = await db
    .select({ id: publisherNamespaces.id, namespace: publisherNamespaces.namespace, publisherId: publisherNamespaces.publisherId })
    .from(publisherNamespaces)
    .where(eq(publisherNamespaces.status, 'verified'));
  // Namespaces never overlap (enforced at claim), so at most one matches.
  return rows.find((r) => slugInNamespace(slug, r.namespace)) ?? null;
}

/**
 * The publisher that controls `slug` through the #649 model, or null when the
 * slug is governed by the legacy "first publish wins" rule only:
 *  1. an explicit claim always decides;
 *  2. otherwise a verified namespace decides for a slug nobody has published.
 * A legacy slug published before its namespace was verified keeps its legacy
 * owner until it is claimed.
 */
export async function slugControllingPublisher(
  db: Database,
  slug: string,
  hasPublishedRows: boolean,
): Promise<string | null> {
  const claim = await slugClaim(db, slug);
  if (claim) return claim.publisherId;
  if (hasPublishedRows) return null;
  return (await verifiedNamespaceOf(db, slug))?.publisherId ?? null;
}
