import {
  DatabaseUnavailable,
  findDatabaseRouteError,
  type DatabaseResolver,
  type DatabaseRoute,
  type DatabaseTarget,
  type GuardScope,
  type TargetLease,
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

/**
 * A value with the shape of a `DatabaseTarget` (an `id`, the two functions,
 * and a `fencing` that is absent, `'required'` or `'none'`).
 */
export function isDatabaseTarget(value: unknown): value is DatabaseTarget {
  if (!value || typeof value !== 'object') return false;
  const t = value as Record<string, unknown>;
  return (
    typeof t.id === 'string' &&
    t.id.length > 0 &&
    typeof t.connection === 'function' &&
    typeof t.hasSystemConnection === 'function' &&
    (t.fencing === undefined || t.fencing === 'required' || t.fencing === 'none')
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

/**
 * Ask the resolver which site an active domain `host` belongs to, for a
 * host-cache miss (`services/domains/host-lookup.ts`). `{ siteId }` is the
 * answer (`siteId: null`: no active domain with that hostname); `null` means
 * there is no answer — the resolver has no `resolveHost`, or it failed,
 * timed out or answered something malformed (logged) — and nothing may be
 * concluded or cached. Only call when `databaseSeamEnabled()`.
 */
export async function resolveHostSiteViaResolver(
  ctx: CmsSeamContext,
  host: string,
): Promise<{ siteId: string | null } | null> {
  const r = resolver();
  const resolveHost = r.resolveHost;
  if (typeof resolveHost !== 'function') return null;
  try {
    const answer: unknown = await withTimeout(
      Promise.resolve().then(() => resolveHost.call(r, ctx, host)),
      'resolveHost',
    );
    if (answer === null) return { siteId: null };
    const siteId = (answer as { siteId?: unknown } | undefined)?.siteId;
    if (typeof siteId === 'string' && siteId.length > 0) return { siteId };
    throw new TypeError('resolveHost() returned neither { siteId } nor null');
  } catch (err) {
    reportDatabaseSeamFailure('resolveHost', ctx.requestId, err);
    return null;
  }
}

/** Route for work that carries its site outside a request (queue messages). */
export function routeForSite(ctx: CmsSeamContext, siteId: string): Promise<DatabaseRoute> {
  return resolveDatabaseRoute(ctx, { siteId, organizationId: null }, null);
}

interface TargetListing {
  targets: DatabaseTarget[];
  /** Why the list is incomplete (`targets()` failed, or listed a malformed target), or `null`. */
  error: unknown;
}

async function listBackgroundTargets(ctx: CmsSeamContext): Promise<TargetListing> {
  let listed: unknown;
  try {
    listed = await withTimeout(Promise.resolve().then(() => resolver().targets(ctx)), 'targets');
  } catch (err) {
    reportDatabaseSeamFailure('targets', ctx.requestId, err);
    return { targets: [], error: err };
  }
  if (!Array.isArray(listed)) {
    const err = new TypeError('targets() did not return an array');
    reportDatabaseSeamFailure('targets', ctx.requestId, err);
    return { targets: [], error: err };
  }
  const seen = new Set<string>();
  const out: DatabaseTarget[] = [];
  let error: unknown = null;
  for (const target of listed as unknown[]) {
    if (!isDatabaseTarget(target)) {
      const err = new TypeError('targets() listed a malformed target; skipped');
      reportDatabaseSeamFailure('targets', ctx.requestId, err);
      error ??= err;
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
  return { targets: out, error };
}

/**
 * The targets scheduled work sweeps when a resolver is registered: only valid
 * targets, deduplicated by `id` (first one wins). An empty list, a throw or a
 * timeout yields `[]` and is logged — the runtime database is never added.
 */
export async function backgroundTargets(ctx: CmsSeamContext): Promise<DatabaseTarget[]> {
  return (await listBackgroundTargets(ctx)).targets;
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
 * Its statements carry no route guard: a sweep crosses the target's sites and
 * `targets()` carries no per-site generation. What fences it instead is the
 * target lease `forEachSweepTarget` holds around the sweep (`leaseTarget`).
 * Only `forEachSweepTarget` should call it.
 */
export function databaseForTarget(target: DatabaseTarget): Database {
  return drizzle(targetConnection(target, 'system') as AnySql, { schema }) as unknown as Database;
}

/**
 * Whether scheduled work on `target` must be fenced: the target's own
 * `fencing`, or, when it says nothing, whether the resolver fences requests
 * (supplies `guardWrite` or `guardRead`).
 */
export function targetRequiresFencing(target: DatabaseTarget): boolean {
  if (target.fencing === 'required') return true;
  if (target.fencing === 'none') return false;
  const r = resolver();
  return typeof r.guardWrite === 'function' || typeof r.guardRead === 'function';
}

function isTargetLease(value: unknown): value is TargetLease {
  return !!value && typeof value === 'object' && typeof (value as { release?: unknown }).release === 'function';
}

async function releaseTargetLease(lease: TargetLease, target: DatabaseTarget, requestId: string | null): Promise<void> {
  try {
    await lease.release();
  } catch (err) {
    console.error('[lumibase-cms] database target lease release failed', {
      seam: 'database',
      target: target.id,
      requestId,
      err: formatSafeError(err),
    });
  }
}

/**
 * The lease a sweep on `target` must hold, or `null` when it needs none (no
 * `leaseTarget` and the target is not fenced). Throws `DatabaseUnavailable`
 * when the target requires fencing and the resolver has no `leaseTarget`, or
 * when `leaseTarget` throws, times out or answers without `release`. A lease
 * granted after the timeout is released as soon as it arrives.
 */
export async function acquireTargetLease(ctx: CmsSeamContext, target: DatabaseTarget): Promise<TargetLease | null> {
  const r = resolver();
  const leaseTarget = r.leaseTarget;
  if (typeof leaseTarget !== 'function') {
    if (targetRequiresFencing(target)) {
      throw new DatabaseUnavailable(
        `Target ${target.id} requires fencing but the resolver supplies no leaseTarget; the sweep is refused on it.`,
      );
    }
    return null;
  }
  const pending = Promise.resolve().then(() => leaseTarget.call(r, ctx, target));
  let answer: unknown;
  try {
    answer = await withTimeout(pending, 'leaseTarget');
  } catch (err) {
    // A lease that arrives after the timeout is not used; give it back.
    void pending.then(
      (late) => (isTargetLease(late) ? releaseTargetLease(late, target, ctx.requestId) : undefined),
      () => undefined,
    );
    const typed = findDatabaseRouteError(err);
    if (typed) throw typed;
    throw new DatabaseUnavailable(`The lease on target ${target.id} was refused.`, { cause: err });
  }
  if (!isTargetLease(answer)) {
    throw new DatabaseUnavailable(`leaseTarget returned no lease (with a release function) for target ${target.id}.`);
  }
  return answer;
}

/** Why scheduled work did not run, or did not complete, on every target. */
export class SweepIncomplete extends Error {
  constructor(
    message: string,
    readonly failedTargets: readonly string[],
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'SweepIncomplete';
  }
}

export interface SweepOptions {
  /**
   * `false` (default, cron): every failure is logged and absorbed.
   * `true` (a queue job that must be retried): every available target is still
   * visited, then the call rejects with `SweepIncomplete` when `targets()`
   * failed or listed a malformed target, or any target failed.
   */
  failOnError?: boolean;
}

/**
 * Run `work` once per target scheduled work must sweep, with that target's
 * system db, while holding the target's lease when one is needed
 * (`acquireTargetLease`). A failure on one target — including a refused or
 * missing lease — is logged and does not stop the others. With no valid
 * target nothing runs (`backgroundTargets` logs why). See `SweepOptions` for
 * whether failures reach the caller.
 */
export async function forEachSweepTarget(
  ctx: CmsSeamContext,
  work: (db: Database, target: DatabaseTarget) => void | Promise<void>,
  options: SweepOptions = {},
): Promise<void> {
  const listing = await listBackgroundTargets(ctx);
  const failed: string[] = [];
  let firstError: unknown = listing.error;
  for (const target of listing.targets) {
    let lease: TargetLease | null = null;
    try {
      lease = await acquireTargetLease(ctx, target);
      await work(databaseForTarget(target), target);
    } catch (err) {
      failed.push(target.id);
      firstError ??= err;
      console.error('[lumibase-cms] scheduled work failed on a database target', {
        target: target.id,
        err: formatSafeError(err),
      });
    } finally {
      if (lease) await releaseTargetLease(lease, target, ctx.requestId);
    }
  }
  if (!options.failOnError) return;
  if (listing.error !== null || failed.length > 0) {
    const parts: string[] = [];
    if (listing.error !== null) parts.push('the target list was incomplete');
    if (failed.length > 0) parts.push(`it failed on ${failed.join(', ')}`);
    throw new SweepIncomplete(`Scheduled work did not complete on every database target: ${parts.join('; ')}.`, failed, {
      cause: firstError,
    });
  }
}
