import {
  DatabaseUnavailable,
  findDatabaseRouteError,
  type DatabaseResolver,
  type DatabaseRoute,
  type DatabaseTarget,
  type GuardScope,
  type TenantRef,
} from '@lumibase/contracts/platform';
import { formatSafeError } from '@lumibase/contracts/utils';
import { schema, type Database } from '@lumibase/database';
import { createGuardedSql, createOrganizationScopedSql, createSiteScopedSql } from '@lumibase/runtime';
import type { GuardedAccess, RuntimeContext, StatementGuard } from '@lumibase/runtime';
import { drizzle } from 'drizzle-orm/postgres-js';
import type postgres from 'postgres';
import { isPlatformSeamRegistered, platform } from './registry';
import type { CmsSeamContext } from './types';

/**
 * Database resolver seam — CMS side (contract: `@lumibase/contracts/platform`).
 *
 * Two states, decided by registration and never by what `resolve` returns:
 *
 *  - Not registered: every call site uses the runtime's `DatabaseProvider`
 *    exactly as before. Nothing here runs; `databaseSeamEnabled()` is the only
 *    check, and it does no I/O.
 *  - Registered: the resolver is the only source of tenant connections, and
 *    every failure is a refusal (`DatabaseUnavailable`, 503). No helper here
 *    returns, or falls back to, the runtime database.
 *
 * Request path: `middleware/db.ts`. Background work: `forEachSweepTarget`
 * (scheduled sweeps) and `siteJobDatabase` (queue consumers), used by the
 * Workers entry and by the Node entry (`node-background.ts`).
 */

/** Whether a deployment registered a database resolver. */
export function databaseSeamEnabled(): boolean {
  return isPlatformSeamRegistered('database');
}

function resolver(): DatabaseResolver<RuntimeContext> {
  return platform().database;
}

const DEFAULT_RESOLVE_TIMEOUT_MS = 5_000;
let resolveTimeoutMs = DEFAULT_RESOLVE_TIMEOUT_MS;

/** Test hook: shorten (or restore, with no argument) the resolver timeout. */
export function setDatabaseResolveTimeoutForTests(ms?: number): void {
  resolveTimeoutMs = ms ?? DEFAULT_RESOLVE_TIMEOUT_MS;
}

function withTimeout<T>(promise: Promise<T>, operation: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new DatabaseUnavailable(`DatabaseResolver.${operation} timed out after ${resolveTimeoutMs}ms.`)),
      resolveTimeoutMs,
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function reportDatabaseSeamFailure(operation: string, requestId: string | null, err: unknown): void {
  console.error('[lumibase-cms] database resolver failed; refusing (no fallback to the runtime database)', {
    seam: 'database',
    operation,
    requestId,
    err: formatSafeError(err),
  });
}

/** A value with the shape of a `DatabaseTarget` (an `id` and the two functions). */
export function isDatabaseTarget(value: unknown): value is DatabaseTarget {
  if (!value || typeof value !== 'object') return false;
  const t = value as Record<string, unknown>;
  return (
    typeof t.id === 'string' &&
    t.id.length > 0 &&
    typeof t.connection === 'function' &&
    typeof t.hasSystemConnection === 'function'
  );
}

/**
 * The route `value` describes, or a `DatabaseUnavailable` explaining why it is
 * not one. `null`, `undefined` and every malformed value are failures.
 */
export function validateDatabaseRoute(value: unknown): DatabaseRoute {
  if (!value || typeof value !== 'object') {
    throw new DatabaseUnavailable('DatabaseResolver.resolve returned no route.');
  }
  const r = value as Record<string, unknown>;
  if (!isDatabaseTarget(r.target)) {
    throw new DatabaseUnavailable('DatabaseResolver.resolve returned a route without a valid target.');
  }
  const generation = r.generation;
  if (!(generation === null || (typeof generation === 'number' && Number.isFinite(generation)))) {
    throw new DatabaseUnavailable('DatabaseResolver.resolve returned a route whose generation is not a number or null.');
  }
  if (r.fencing !== 'required' && r.fencing !== 'none') {
    throw new DatabaseUnavailable("DatabaseResolver.resolve returned a route whose fencing is not 'required' or 'none'.");
  }
  return { target: r.target, generation, fencing: r.fencing };
}

/**
 * Checks that only depend on the route, done before any query: with
 * `fencing: 'required'` the resolver must supply both guards and the route
 * must carry a generation.
 */
function assertFencingSatisfiable(route: DatabaseRoute): void {
  if (route.fencing !== 'required') return;
  const r = resolver();
  if (typeof r.guardWrite !== 'function' || typeof r.guardRead !== 'function') {
    throw new DatabaseUnavailable("fencing is 'required' but the resolver supplies no guardWrite/guardRead.");
  }
  if (route.generation === null) {
    throw new DatabaseUnavailable("fencing is 'required' but the route carries no generation.");
  }
}

/**
 * Ask the registered resolver for a tenant's route. Validates the answer and
 * enforces a timeout; every failure is logged and rethrown as
 * `DatabaseUnavailable`. Only call when `databaseSeamEnabled()`.
 */
export async function resolveDatabaseRoute(
  ctx: CmsSeamContext,
  tenant: TenantRef,
  host: string | null,
): Promise<DatabaseRoute> {
  try {
    const answer = await withTimeout(
      Promise.resolve().then(() => resolver().resolve(ctx, tenant, host)),
      'resolve',
    );
    const route = validateDatabaseRoute(answer);
    assertFencingSatisfiable(route);
    return route;
  } catch (err) {
    reportDatabaseSeamFailure('resolve', ctx.requestId, err);
    const typed = findDatabaseRouteError(err);
    // A StaleRoute from resolve itself keeps its meaning (409); everything
    // else, including a plain Error, is a 503.
    if (typed) throw typed;
    throw new DatabaseUnavailable('The database resolver failed.', { cause: err });
  }
}

/** Route for work that carries its site outside a request (queue messages). */
export function routeForSite(ctx: CmsSeamContext, siteId: string): Promise<DatabaseRoute> {
  return resolveDatabaseRoute(ctx, { siteId, organizationId: null }, null);
}

/**
 * The targets scheduled work sweeps when a resolver is registered: only valid
 * targets, deduplicated by `id` (first one wins). An empty list, a throw or a
 * timeout yields `[]` and is logged — the runtime database is never added.
 */
export async function backgroundTargets(ctx: CmsSeamContext): Promise<DatabaseTarget[]> {
  let listed: unknown;
  try {
    listed = await withTimeout(Promise.resolve().then(() => resolver().targets(ctx)), 'targets');
  } catch (err) {
    reportDatabaseSeamFailure('targets', ctx.requestId, err);
    return [];
  }
  if (!Array.isArray(listed)) {
    reportDatabaseSeamFailure('targets', ctx.requestId, new TypeError('targets() did not return an array'));
    return [];
  }
  const seen = new Set<string>();
  const out: DatabaseTarget[] = [];
  for (const target of listed as unknown[]) {
    if (!isDatabaseTarget(target)) {
      reportDatabaseSeamFailure('targets', ctx.requestId, new TypeError('targets() listed a malformed target; skipped'));
      continue;
    }
    if (seen.has(target.id)) continue;
    seen.add(target.id);
    out.push(target);
  }
  if (out.length === 0) {
    console.warn('[lumibase-cms] database resolver listed no target; scheduled work sweeps nothing', {
      requestId: ctx.requestId,
    });
  }
  return out;
}

/**
 * The connection a target gives for `role`, mirroring the runtime rule: the
 * system connection only when the target has a distinct one. A target whose
 * `connection()` throws or returns nothing is a `DatabaseUnavailable`.
 */
export function targetConnection(target: DatabaseTarget, role: 'app' | 'system'): unknown {
  let conn: unknown;
  let hasSystem: boolean;
  try {
    hasSystem = target.hasSystemConnection() === true;
    conn = target.connection(role === 'system' && hasSystem ? 'system' : 'app');
  } catch (err) {
    throw new DatabaseUnavailable(`Target ${target.id} gave no connection.`, { cause: err });
  }
  if (typeof conn !== 'function' && (typeof conn !== 'object' || conn === null)) {
    throw new DatabaseUnavailable(`Target ${target.id} gave no connection.`);
  }
  return conn;
}

/**
 * The statement guard for a connection serving `scope` under `route`, or
 * `null` when there is nothing to call (fencing `none` and no guards), in
 * which case the connection is used unwrapped.
 *
 * With `fencing: 'required'`, a site-less scope (an organization route, a
 * system operation whose sites are unknown) refuses every statement with 503:
 * the affected sites cannot be determined, so the guard cannot be called.
 * Any non-typed guard error becomes a `DatabaseUnavailable`.
 */
export function statementGuardFor(route: DatabaseRoute, scope: GuardScope | null): StatementGuard | null {
  const r = resolver();
  const guardWrite = typeof r.guardWrite === 'function' ? r.guardWrite.bind(r) : undefined;
  const guardRead = typeof r.guardRead === 'function' ? r.guardRead.bind(r) : undefined;
  const required = route.fencing === 'required';
  if (!required && !guardWrite && !guardRead) return null;

  return async (tx: unknown, access: GuardedAccess) => {
    const guard = access === 'read' ? guardRead : guardWrite;
    if (!guard) {
      if (required) throw new DatabaseUnavailable(`fencing is 'required' but the resolver has no guard for ${access}s.`);
      return;
    }
    if (!scope || ('siteIds' in scope && scope.siteIds.length === 0)) {
      if (required) throw new DatabaseUnavailable("fencing is 'required' but the sites this operation touches are unknown.");
      return;
    }
    if (required && route.generation === null) {
      throw new DatabaseUnavailable("fencing is 'required' but the route carries no generation.");
    }
    try {
      await guard(tx, scope, route.generation);
    } catch (err) {
      const typed = findDatabaseRouteError(err);
      if (typed) throw typed;
      throw new DatabaseUnavailable('The database guard failed.', { cause: err });
    }
  };
}

/**
 * A request's route, kept on the context (`databaseRoute`). `sites` holds
 * every site admitted to this request's target, with its own route (and so
 * its own generation); the request's own site is in it from the start.
 */
export interface DatabaseRouteMemo {
  route: DatabaseRoute;
  /** The site the request was routed for; `null` for a site-less request. */
  siteId: string | null;
  sites: Map<string, DatabaseRoute>;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnySql = postgres.Sql<any>;

/** RLS scope applied inside the guard (`LUMIBASE_DB_RLS=enforce` only). */
export type RouteRlsScope = { siteId: string } | { organizationId: string } | null;

/**
 * One drizzle db on a routed target. Layering, innermost first: the target's
 * connection for `kind`, the RLS scope (when given), the route guard (when the
 * route asks for one, scoped to `guardSite`). Inside every transaction the
 * order is therefore: scope, guard, statement. Throws `DatabaseUnavailable`.
 *
 * The only builder of tenant dbs on a resolved target: the request path
 * (`middleware/db.ts`) and queue consumers use it.
 */
export function databaseForRoute(
  route: DatabaseRoute,
  kind: 'app' | 'system',
  guardSite: string | null,
  rls: RouteRlsScope,
): Database {
  const raw = targetConnection(route.target, kind) as AnySql;
  let sql: AnySql = raw;
  if (rls && 'siteId' in rls) sql = createSiteScopedSql(raw, rls.siteId);
  else if (rls) sql = createOrganizationScopedSql(raw, rls.organizationId);
  const guard = statementGuardFor(route, guardSite ? { siteId: guardSite } : null);
  if (guard) sql = createGuardedSql(sql, guard);
  return drizzle(sql, { schema }) as unknown as Database;
}

/**
 * System-role db for one queue job, on the target the resolver names for the
 * site the job carries, guarded for that site when the route asks for it.
 * Rejects with `DatabaseUnavailable` (the job is retried); never the runtime
 * database. Shared by the Workers queue consumers and the Node workers.
 */
export async function siteJobDatabase(ctx: CmsSeamContext, siteId: string): Promise<Database> {
  const route = await routeForSite(ctx, siteId);
  return databaseForRoute(route, 'system', siteId, null);
}

/**
 * Let the resolver release its targets' connections (`DatabaseResolver.close`).
 * Called once by the Node entry on shutdown. A no-op when no resolver is
 * registered or it has no `close`; a failure is logged, never thrown.
 */
export async function closeDatabaseResolver(): Promise<void> {
  if (!databaseSeamEnabled()) return;
  const r = resolver();
  if (typeof r.close !== 'function') return;
  try {
    await r.close();
  } catch (err) {
    console.error('[lumibase-cms] database resolver close failed', { seam: 'database', err: formatSafeError(err) });
  }
}

/**
 * System-role db on a target listed by `targets()`, for scheduled sweeps.
 * Unguarded: a sweep crosses the target's sites and `targets()` carries no
 * per-site generation. Splitting sweeps per site so each transaction can be
 * guarded is not done yet.
 */
export function databaseForTarget(target: DatabaseTarget): Database {
  return drizzle(targetConnection(target, 'system') as AnySql, { schema }) as unknown as Database;
}

/**
 * Run `work` once per target scheduled work must sweep, with that target's
 * system db. A failure on one target is logged and does not stop the others.
 * With no valid target nothing runs (`backgroundTargets` logs why).
 */
export async function forEachSweepTarget(
  ctx: CmsSeamContext,
  work: (db: Database, target: DatabaseTarget) => void | Promise<void>,
): Promise<void> {
  for (const target of await backgroundTargets(ctx)) {
    try {
      await work(databaseForTarget(target), target);
    } catch (err) {
      console.error('[lumibase-cms] scheduled work failed on a database target', {
        target: target.id,
        err: formatSafeError(err),
      });
    }
  }
}
