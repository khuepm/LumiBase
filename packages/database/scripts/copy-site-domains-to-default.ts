/**
 * Copy `lumibase_site_domains` rows from routed site databases (#1110) to the
 * default database, where the domain registry lives since it became control
 * plane. Needed once by a deployment that routed sites to their own databases
 * before that change: until their rows are on the default database, those
 * sites' domains do not resolve once the host cache misses.
 *
 * Usage:
 *
 *   DATABASE_SYSTEM_URL=postgres://…default…  \
 *   SITE_DATABASE_URLS=postgres://…a…,postgres://…b…  \
 *   pnpm -F @lumibase/database copy:site-domains [--apply] [--site <id>]…
 *
 * - The default database is `DATABASE_SYSTEM_URL`, else `DATABASE_URL`. Use a
 *   role that may write every site's rows (the system role: RLS bypass).
 * - `SITE_DATABASE_URLS` lists the routed databases, separated by commas or
 *   newlines. URLs come from the environment, never the command line, and are
 *   printed only as `host/database`.
 * - Without `--apply` it is a dry run: it reads and prints the plan.
 * - `--site <id>` (repeatable) limits what is reported and written to those
 *   sites. Every site's rows are still read, so a hostname another site also
 *   claims is still a conflict.
 *
 * Rules (see `src/ops/site-domains-copy.ts`): rows are inserted with their id
 * and every column; a hostname the default database already has is never
 * overwritten (same site: left as is; another site: reported as a conflict);
 * a hostname two sites claim is not copied; a row whose site is not in the
 * default `lumibase_sites` is skipped. Safe to run again: the second run finds
 * the rows present. Source rows are not deleted.
 *
 * Exit code: 0 when nothing is left to resolve, 1 when a conflict or missing
 * site remains, 2 on bad usage.
 *
 * The host cache needs nothing: a miss reads the default database.
 */
import postgres from 'postgres';
import {
  planSiteDomainCopy,
  type PlanEntry,
  type SiteDomainRow,
  type SourceRow,
} from '../src/ops/site-domains-copy';

function usage(message: string): never {
  console.error(message);
  console.error(
    'Usage: DATABASE_SYSTEM_URL=… SITE_DATABASE_URLS=url1,url2 pnpm -F @lumibase/database copy:site-domains [--apply] [--site <id>]…',
  );
  process.exit(2);
}

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const siteFilter: string[] = [];
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === '--apply') continue;
  if (arg === '--site') {
    const value = args[++i];
    if (!value) usage('--site needs a site id');
    siteFilter.push(value);
    continue;
  }
  usage(`Unknown argument: ${arg}`);
}

const defaultUrl = process.env.DATABASE_SYSTEM_URL ?? process.env.DATABASE_URL;
if (!defaultUrl) usage('DATABASE_SYSTEM_URL or DATABASE_URL is required (the default database)');
const sourceUrls = (process.env.SITE_DATABASE_URLS ?? '')
  .split(/[,\n]/)
  .map((s) => s.trim())
  .filter(Boolean);
if (sourceUrls.length === 0) usage('SITE_DATABASE_URLS is required (the routed site databases)');

/** `host[:port]/database`, never the credentials. */
function label(url: string): string {
  try {
    const u = new URL(url);
    return `${u.host}${u.pathname}`;
  } catch {
    return '<unparseable url>';
  }
}

function sameDatabase(a: string, b: string): boolean {
  try {
    const x = new URL(a);
    const y = new URL(b);
    return x.host === y.host && x.pathname === y.pathname;
  } catch {
    return a === b;
  }
}

for (const url of sourceUrls) {
  if (sameDatabase(url, defaultUrl)) usage(`A source is the default database (${label(url)}); remove it from SITE_DATABASE_URLS`);
}

const COLUMNS = `id, site_id, hostname, kind, is_primary, status, status_reason, cf_hostname_id,
  ssl_status, verification, verified_at, created_at, updated_at`;

interface DbRow {
  id: string;
  site_id: string;
  hostname: string;
  kind: string;
  is_primary: boolean;
  status: string;
  status_reason: string | null;
  cf_hostname_id: string | null;
  ssl_status: string | null;
  verification: unknown;
  verified_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

function fromDb(r: DbRow): SiteDomainRow {
  return {
    id: r.id,
    siteId: r.site_id,
    hostname: r.hostname,
    kind: r.kind,
    isPrimary: r.is_primary,
    status: r.status,
    statusReason: r.status_reason,
    cfHostnameId: r.cf_hostname_id,
    sslStatus: r.ssl_status,
    verification: r.verification,
    verifiedAt: r.verified_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function describe(e: PlanEntry): string {
  const head = `${e.row.hostname} (site ${e.row.siteId}, ${e.row.status}) from ${e.source}`;
  switch (e.action) {
    case 'insert':
      return `insert   ${head}${e.demotedPrimary ? ' — inserted as non-primary: the site already has a primary' : ''}`;
    case 'present':
      return `present  ${head}`;
    case 'conflict':
      return `CONFLICT ${head} — ${e.reason}`;
    case 'missing-site':
      return `MISSING  ${head} — site not in the default lumibase_sites; copy the site first`;
    case 'duplicate':
      return `dup      ${head} — same site, kept the row from ${e.keptFrom}`;
    default:
      return head;
  }
}

const target = postgres(defaultUrl, { max: 1, prepare: false });
let exitCode = 0;
try {
  const sources: SourceRow[] = [];
  for (const url of sourceUrls) {
    const src = postgres(url, { max: 1, prepare: false });
    try {
      // Every site is read, even with --site: a hostname another routed site
      // also claims must still show up as a conflict.
      const rows = await src<DbRow[]>`SELECT ${src.unsafe(COLUMNS)} FROM lumibase_site_domains`;
      console.log(`read ${rows.length} row(s) from ${label(url)}`);
      for (const r of rows) sources.push({ source: label(url), row: fromDb(r) });
    } finally {
      await src.end();
    }
  }

  await target.begin(async (tx) => {
    // One writer at a time: the plan is made and applied under this lock.
    await tx`LOCK TABLE lumibase_site_domains IN SHARE ROW EXCLUSIVE MODE`;
    const existing = await tx<{ id: string; site_id: string; hostname: string; is_primary: boolean }[]>`
      SELECT id, site_id, hostname, is_primary FROM lumibase_site_domains`;
    const siteIds = [...new Set(sources.map((s) => s.row.siteId))];
    const known = siteIds.length
      ? await tx<{ id: string }[]>`SELECT id FROM lumibase_sites WHERE id IN ${tx(siteIds)}`
      : [];
    const full = planSiteDomainCopy(sources, {
      rows: existing.map((r) => ({ id: r.id, siteId: r.site_id, hostname: r.hostname, isPrimary: r.is_primary })),
      siteIds: new Set(known.map((r) => r.id)),
    });
    const inScope = (siteId: string) => siteFilter.length === 0 || siteFilter.includes(siteId);
    const plan = {
      entries: full.entries.filter((e) => inScope(e.row.siteId)),
      inserts: full.inserts.filter((r) => inScope(r.siteId)),
    };

    for (const e of plan.entries) console.log(describe(e));
    const count = (a: PlanEntry['action']) => plan.entries.filter((e) => e.action === a).length;
    console.log(
      `\nplan: ${count('insert')} insert, ${count('present')} present, ${count('duplicate')} duplicate, ` +
        `${count('conflict')} conflict, ${count('missing-site')} missing site`,
    );
    if (count('conflict') + count('missing-site') > 0) exitCode = 1;

    if (!apply) {
      console.log('dry run: nothing written (pass --apply to write)');
      return;
    }
    for (const r of plan.inserts) {
      await tx`INSERT INTO lumibase_site_domains (${tx.unsafe(COLUMNS)}) VALUES (
        ${r.id}, ${r.siteId}, ${r.hostname}, ${r.kind}, ${r.isPrimary}, ${r.status}, ${r.statusReason},
        ${r.cfHostnameId}, ${r.sslStatus}, ${tx.json((r.verification ?? {}) as postgres.JSONValue)},
        ${r.verifiedAt}, ${r.createdAt}, ${r.updatedAt})`;
    }
    console.log(`applied: ${plan.inserts.length} row(s) inserted on the default database`);
  });
} finally {
  await target.end();
}
process.exit(exitCode);
