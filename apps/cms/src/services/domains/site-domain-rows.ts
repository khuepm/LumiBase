import { siteDomains, type Database } from '@lumibase/database';

export type SiteDomainRow = typeof siteDomains.$inferSelect;

/**
 * The one insert into `lumibase_site_domains`, shared by `POST /domains` and
 * instance-plane provisioning (#1108). A taken hostname surfaces as the
 * `site_domains_hostname_unique` violation — see {@link isSiteDomainTaken}.
 * Writing the host→site cache entry is the caller's job, after its commit.
 */
export async function insertSiteDomain(
  db: Pick<Database, 'insert'>,
  values: typeof siteDomains.$inferInsert,
  opts: { ignoreConflict?: boolean } = {},
): Promise<SiteDomainRow | undefined> {
  const insert = db.insert(siteDomains).values(values);
  // `ignoreConflict`: inside a transaction a unique violation would abort it,
  // so a taken hostname comes back as no row instead (the caller answers 409).
  const [row] = opts.ignoreConflict ? await insert.onConflictDoNothing().returning() : await insert.returning();
  return row;
}

/** A free subdomain is live immediately: no DNS records, no certificate to wait for. */
export function activeSubdomainValues(siteId: string, hostname: string): typeof siteDomains.$inferInsert {
  return {
    siteId, hostname, kind: 'subdomain', status: 'active', statusReason: null,
    sslStatus: null, cfHostnameId: null, verification: { records: [] }, verifiedAt: new Date(),
  };
}

function pgField(err: unknown, field: 'code' | 'constraint_name'): string | undefined {
  for (let e: unknown = err, depth = 0; e && typeof e === 'object' && depth < 4; depth += 1) {
    const value = (e as Record<string, unknown>)[field];
    if (value !== undefined) return String(value);
    e = (e as { cause?: unknown }).cause;
  }
  return undefined;
}

/** Unique violation on the hostname (also through a driver/ORM `cause` chain). */
export function isSiteDomainTaken(err: unknown): boolean {
  return pgField(err, 'code') === '23505' && pgField(err, 'constraint_name') === 'site_domains_hostname_unique';
}
