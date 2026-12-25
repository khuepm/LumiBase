import { and, count, eq, inArray, sum, type AnyColumn, type SQL } from 'drizzle-orm';
import type { TenantRef } from '@lumibase/contracts/platform';
import { files, organizationMembers, siteDomains, sites, uploadSessions, type Database } from '@lumibase/database';

/**
 * What an organization holds, for the count dimensions of `./quota.ts`.
 *
 * Each counter runs on the gate's transaction, after the dimension's lock, so
 * it sees every write an earlier holder of the lock committed. A site without
 * an organization is counted on its own. Every statement is restricted to the
 * organization's sites (or the one site), never the whole table.
 *
 * With a database resolver routing an organization's sites to several
 * databases (#1110), a counter sees the sites of the database it runs on; a
 * deployment that splits one organization across databases meters those
 * dimensions from usage events instead.
 */

/** `column` (a `site_id`) restricted to the tenant's sites. */
export function tenantSites(db: Database, column: AnyColumn, tenant: TenantRef): SQL {
  if (tenant.organizationId) {
    return inArray(column, db.select({ id: sites.id }).from(sites).where(eq(sites.organizationId, tenant.organizationId)));
  }
  return eq(column, tenant.siteId ?? '');
}

function asNumber(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

/** Sites of the organization. */
export async function countSites(db: Database, tenant: TenantRef): Promise<number> {
  if (!tenant.organizationId) return 0;
  const [row] = await db.select({ n: count() }).from(sites).where(eq(sites.organizationId, tenant.organizationId));
  return asNumber(row?.n);
}

/** Members of the organization. */
export async function countSeats(db: Database, tenant: TenantRef): Promise<number> {
  if (!tenant.organizationId) return 0;
  const [row] = await db
    .select({ n: count() })
    .from(organizationMembers)
    .where(eq(organizationMembers.organizationId, tenant.organizationId));
  return asNumber(row?.n);
}

/** Hostnames of the organization's sites, in any status. */
export async function countHostnames(db: Database, tenant: TenantRef): Promise<number> {
  const [row] = await db.select({ n: count() }).from(siteDomains).where(tenantSites(db, siteDomains.siteId, tenant));
  return asNumber(row?.n);
}

/** Stored bytes of the organization's sites plus the declared length of uploads in progress. */
export async function countStorageBytes(db: Database, tenant: TenantRef): Promise<number> {
  const [stored] = await db.select({ n: sum(files.filesize) }).from(files).where(tenantSites(db, files.siteId, tenant));
  const [pending] = await db
    .select({ n: sum(uploadSessions.length) })
    .from(uploadSessions)
    .where(and(eq(uploadSessions.status, 'active'), tenantSites(db, uploadSessions.siteId, tenant)));
  return asNumber(stored?.n) + asNumber(pending?.n);
}
