/**
 * Plan for copying `lumibase_site_domains` rows from routed site databases
 * (#1110) to the default database, where the domain registry now lives
 * (control plane, `CONTROL_PLANE_TABLES`). Pure: no I/O, so every rule is
 * testable; `scripts/copy-site-domains-to-default.ts` reads and writes.
 *
 * Rules, per source row:
 * - the default database already has the hostname for the SAME site → `present`
 *   (left as is: the default copy is the one the CMS has been writing since);
 * - it has the hostname for ANOTHER site → `conflict`, never overwritten;
 * - two sources (or two sites) claim the same hostname → `conflict` for each;
 *   the same site listing it twice keeps one row (active first, then newest);
 * - the row's site is not in the default database's `lumibase_sites` → `missing-site`
 *   (the foreign key would reject it; copy the site first);
 * - the row's id is already used by another default row → `conflict`;
 * - otherwise → `insert`, with every column kept. A row marked primary for a
 *   site that already has a primary on the default database (or another
 *   inserted primary) is inserted with `isPrimary: false` and noted.
 */

export interface SiteDomainRow {
  id: string;
  siteId: string;
  hostname: string;
  kind: string;
  isPrimary: boolean;
  status: string;
  statusReason: string | null;
  cfHostnameId: string | null;
  sslStatus: string | null;
  verification: unknown;
  verifiedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

/** A row as read from one source database, with that source's label. */
export interface SourceRow {
  source: string;
  row: SiteDomainRow;
}

export type PlanEntry =
  | { action: 'insert'; source: string; row: SiteDomainRow; demotedPrimary: boolean }
  | { action: 'present'; source: string; row: SiteDomainRow }
  | { action: 'conflict'; source: string; row: SiteDomainRow; reason: string }
  | { action: 'missing-site'; source: string; row: SiteDomainRow }
  | { action: 'duplicate'; source: string; row: SiteDomainRow; keptFrom: string };

export interface CopyPlan {
  entries: PlanEntry[];
  inserts: SiteDomainRow[];
}

export interface DefaultState {
  /** Every `lumibase_site_domains` row already on the default database. */
  rows: readonly Pick<SiteDomainRow, 'id' | 'siteId' | 'hostname' | 'isPrimary'>[];
  /** Ids in the default database's `lumibase_sites`. */
  siteIds: ReadonlySet<string>;
}

export function normalizeHostname(hostname: string): string {
  return hostname.trim().toLowerCase();
}

/** Prefer an active row, then the most recently updated one. */
function better(a: SourceRow, b: SourceRow): SourceRow {
  const aActive = a.row.status === 'active';
  const bActive = b.row.status === 'active';
  if (aActive !== bActive) return aActive ? a : b;
  return b.row.updatedAt.getTime() > a.row.updatedAt.getTime() ? b : a;
}

export function planSiteDomainCopy(sources: readonly SourceRow[], target: DefaultState): CopyPlan {
  const entries: PlanEntry[] = [];
  const byHost = new Map<string, Pick<SiteDomainRow, 'id' | 'siteId'>>();
  const ids = new Map<string, string>();
  const primarySites = new Set<string>();
  for (const r of target.rows) {
    byHost.set(normalizeHostname(r.hostname), r);
    ids.set(r.id, normalizeHostname(r.hostname));
    if (r.isPrimary) primarySites.add(r.siteId);
  }

  // Group the sources by hostname to find claims that disagree.
  const groups = new Map<string, SourceRow[]>();
  for (const s of sources) {
    const host = normalizeHostname(s.row.hostname);
    const list = groups.get(host) ?? [];
    list.push(s);
    groups.set(host, list);
  }

  const inserts: SiteDomainRow[] = [];
  for (const [host, claims] of groups) {
    const existing = byHost.get(host);
    if (existing) {
      for (const c of claims) {
        entries.push(
          existing.siteId === c.row.siteId
            ? { action: 'present', source: c.source, row: c.row }
            : {
                action: 'conflict',
                source: c.source,
                row: c.row,
                reason: `hostname already belongs to site ${existing.siteId} on the default database`,
              },
        );
      }
      continue;
    }

    const sites = new Set(claims.map((c) => c.row.siteId));
    if (sites.size > 1) {
      for (const c of claims) {
        entries.push({
          action: 'conflict',
          source: c.source,
          row: c.row,
          reason: `hostname claimed by several sites (${[...sites].sort().join(', ')})`,
        });
      }
      continue;
    }

    const kept = claims.reduce(better);
    for (const c of claims) {
      if (c !== kept) entries.push({ action: 'duplicate', source: c.source, row: c.row, keptFrom: kept.source });
    }
    if (!target.siteIds.has(kept.row.siteId)) {
      entries.push({ action: 'missing-site', source: kept.source, row: kept.row });
      continue;
    }
    const idOwner = ids.get(kept.row.id);
    if (idOwner !== undefined) {
      entries.push({
        action: 'conflict',
        source: kept.source,
        row: kept.row,
        reason: `id already used on the default database by ${idOwner}`,
      });
      continue;
    }

    let demotedPrimary = false;
    let row: SiteDomainRow = { ...kept.row, hostname: host };
    if (row.isPrimary) {
      if (primarySites.has(row.siteId)) {
        row = { ...row, isPrimary: false };
        demotedPrimary = true;
      } else {
        primarySites.add(row.siteId);
      }
    }
    ids.set(row.id, host);
    byHost.set(host, row);
    inserts.push(row);
    entries.push({ action: 'insert', source: kept.source, row, demotedPrimary });
  }
  return { entries, inserts };
}
