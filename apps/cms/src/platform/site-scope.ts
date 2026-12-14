import { inArray, isNull, notInArray, or, sql, type AnyColumn, type SQL } from 'drizzle-orm';

/**
 * Which sites one pass of a cross-site job may touch (#1110).
 *
 * A sweep (cron) or batch consumer that scans every site runs once per
 * database when a database resolver is registered (`forEachSiteDatabase` in
 * `./database`). Each pass gets the db of one database and the scope of the
 * sites that database serves:
 *
 *  - `undefined`: no resolver registered. The job scans everything, exactly
 *    as before; the helpers below add nothing to the query.
 *  - `{ include }`: a routed database. Only the sites the resolver sent there.
 *  - `{ exclude }`: the default database. Every site except the ones routed
 *    elsewhere or whose resolution failed — a copy of a routed site's rows
 *    left on the default database is never acted on (no fallback).
 *
 * Import-light on purpose: services import it without pulling in the routing
 * modules or the platform registry.
 */
export type SiteScope =
  | { readonly include: readonly string[] }
  | { readonly exclude: readonly string[] };

/**
 * The `WHERE` term restricting `column` (a `site_id` column) to `scope`, or
 * `undefined` when there is nothing to restrict — `and(...)` drops it, so the
 * statement is byte-identical to the unscoped one. Rows with a NULL site are
 * outside every `include` and inside every `exclude` (the default database).
 */
export function siteScopeWhere(target: AnyColumn | SQL, scope: SiteScope | undefined): SQL | undefined {
  if (!scope) return undefined;
  // The operators take either; only their overloads do not accept the union.
  const column = target as AnyColumn;
  if ('include' in scope) {
    return scope.include.length === 0 ? sql`false` : inArray(column, [...scope.include]);
  }
  // `NOT IN` alone drops NULL rows; a row with no site belongs to the default
  // database's pass, as `inSiteScope` says.
  return scope.exclude.length === 0 ? undefined : or(isNull(column), notInArray(column, [...scope.exclude]));
}

/**
 * The same restriction for a raw statement: ` AND (…)` on `column` (for
 * example sql`s.site_id`), or nothing when unscoped.
 */
export function andSiteScope(column: SQL, scope: SiteScope | undefined): SQL {
  const term = siteScopeWhere(column, scope);
  return term ? sql` AND (${term})` : sql``;
}

/** Whether `siteId` belongs to `scope`, for jobs that list sites first and loop. */
export function inSiteScope(siteId: string | null | undefined, scope: SiteScope | undefined): boolean {
  if (!scope) return true;
  if ('include' in scope) return siteId != null && scope.include.includes(siteId);
  return siteId == null || !scope.exclude.includes(siteId);
}

/** `rows` without the ones outside `scope`. Returns `rows` itself when unscoped. */
export function filterSiteScope<T extends { siteId: string | null }>(
  rows: T[],
  scope: SiteScope | undefined,
): T[] {
  if (!scope) return rows;
  return rows.filter((row) => inSiteScope(row.siteId, scope));
}
