/**
 * Database resolver seam — contracts.
 *
 * By default every request, queue job and scheduled sweep uses the one
 * database the runtime was configured with. A deployment that needs some
 * tenants on a different Postgres (sharding a large instance, keeping a site's
 * data in a given region) registers a `DatabaseResolver`, and the CMS asks it
 * which target serves a tenant before the first tenant-data query.
 *
 * Unlike the other seams this one fails closed. A resolver that throws, times
 * out, or answers with anything that is not a valid route makes the request
 * answer 503 `DATABASE_UNAVAILABLE`; once a resolver is registered the CMS
 * never falls back to the runtime's own database, because a wrong answer here
 * sends one tenant's queries to another tenant's database. A deployment that
 * keeps some tenants on the original database returns that database as an
 * explicit target.
 *
 * The CMS-side helpers live in `apps/cms/src/platform/database.ts`.
 */
import type { SeamContext, TenantRef } from './index';

/** `app`: the request role (RLS applies). `system`: the role that bypasses RLS. */
export type DatabaseRole = 'app' | 'system';

export interface DatabaseTarget {
  /** Stable identifier. The CMS uses it to log, to deduplicate and to compare targets. */
  id: string;
  /**
   * The connection for `role`, of the same type as the runtime's
   * `DatabaseProvider.getConnection()` (a postgres.js client on both runtimes).
   */
  connection(role: DatabaseRole): unknown;
  /** Whether `connection('system')` is a distinct, RLS-bypassing connection. */
  hasSystemConnection(): boolean;
  /**
   * Whether scheduled work on this target must be fenced. Scheduled sweeps
   * write across the target's sites with the system role and no per-site
   * generation, so with `required` the CMS runs a sweep on this target only
   * while it holds a lease from {@link DatabaseResolver.leaseTarget}, and
   * refuses the sweep on this target when the resolver has no `leaseTarget`.
   *
   * Omitted: `required` when the resolver supplies `guardWrite` or
   * `guardRead` (a resolver that fences requests fences sweeps too), `none`
   * otherwise. Set it to `required` on every target that serves a tenant whose
   * route says `fencing: 'required'`.
   */
  fencing?: 'required' | 'none';
}

/**
 * A hold on one target for the duration of one scheduled sweep, returned by
 * {@link DatabaseResolver.leaseTarget}.
 */
export interface TargetLease {
  /** Called once when the sweep on the target ends, whether it succeeded or not. */
  release(): Promise<void>;
}

export interface DatabaseRoute {
  target: DatabaseTarget;
  /**
   * Route generation of the tenant (not of the target: several tenants share
   * one target). Passed back to the guards so the target can refuse work that
   * was routed before the tenant moved.
   */
  generation: number | null;
  /**
   * `required`: the CMS refuses (503) when the resolver has no guards, the
   * generation is `null`, or the sites an operation touches cannot be
   * determined. `none`: missing guards are no-ops.
   */
  fencing: 'required' | 'none';
}

/** What a guard protects: one site, or every site an operation touches. */
export type GuardScope = { siteId: string } | { siteIds: readonly string[] };

export interface DatabaseResolver<TRuntime = unknown> {
  /**
   * The route for one tenant. Always an explicit target: there is no "use the
   * default" answer. Throwing, timing out or returning anything that is not a
   * valid route answers 503 and is never replaced by the runtime database.
   *
   * @param host lower-cased request host without port, `null` outside a request.
   */
  resolve(ctx: SeamContext<TRuntime>, tenant: TenantRef, host: string | null): Promise<DatabaseRoute>;
  /**
   * Every serving target that scheduled work must sweep, the original database
   * included when it still holds tenants. A target that is not serving
   * (blocked, draining, …) is left out.
   */
  targets(ctx: SeamContext<TRuntime>): Promise<readonly DatabaseTarget[]>;
  /**
   * Called as the first statement of a write transaction, on the transaction
   * handle. Throw {@link StaleRoute} or {@link DatabaseUnavailable} to refuse;
   * the transaction is rolled back.
   */
  guardWrite?(tx: unknown, scope: GuardScope, generation: number | null): Promise<void>;
  /** Same as `guardWrite`, at the start of a read transaction. */
  guardRead?(sql: unknown, scope: GuardScope, generation: number | null): Promise<void>;
  /**
   * Hold `target` for one scheduled sweep. `targets()` is a snapshot, so a
   * tenant can start moving off a target after it was listed; while the lease
   * is held the resolver must not cut any tenant over away from (or onto)
   * this target, and it must refuse (throw) when a cutover is already under
   * way or the target stopped serving. The CMS calls `release()` when the
   * sweep on the target ends. A throw, a timeout or an answer without a
   * `release` function skips the target and counts as a failed target; the
   * sweep never runs on it unleased.
   *
   * Required for sweeps on a target whose fencing is `required` (see
   * {@link DatabaseTarget.fencing}); when present it is used on every target.
   */
  leaseTarget?(ctx: SeamContext<TRuntime>, target: DatabaseTarget): Promise<TargetLease>;
  /**
   * The site an **active** domain belongs to, for a request whose host is not
   * in the CMS's host cache (the `site-host:<fqdn>` entry expired or was
   * flushed). `null`: no active domain has this hostname. With a resolver
   * registered the domain table may live on any target, so this is the only
   * read-through the CMS does; without it a cache miss stays a miss and the
   * request needs `X-Lumi-Site`. A throw, a timeout or a malformed answer
   * counts as "no site" and is not cached.
   *
   * @param host lower-cased request host without port.
   */
  resolveHost?(ctx: SeamContext<TRuntime>, host: string): Promise<{ siteId: string } | null>;
  /**
   * Release the connections the targets hold. The resolver owns them: the CMS
   * only wraps what `connection()` returns and never opens or closes a client
   * itself, so `connection()` should hand back the same client on every call.
   * The Node entry calls this once on shutdown; Workers never call it.
   */
  close?(): Promise<void>;
}

/** Error code of a refusal for which the target cannot serve the tenant (503). */
export const DATABASE_UNAVAILABLE = 'DATABASE_UNAVAILABLE' as const;
/** Error code of a refusal for work routed before the tenant moved (409). */
export const STALE_ROUTE = 'STALE_ROUTE' as const;

/**
 * The tenant's database cannot be determined or is not serving. Answers 503
 * `DATABASE_UNAVAILABLE`. Thrown by the CMS on resolver failure, and by guards.
 */
export class DatabaseUnavailable extends Error {
  readonly code = DATABASE_UNAVAILABLE;
  readonly status = 503 as const;

  constructor(message = 'The database for this tenant is unavailable.', options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'DatabaseUnavailable';
  }
}

/**
 * The work was routed with a generation the target no longer serves (the
 * tenant moved, or is moving). Answers 409 `STALE_ROUTE`. Thrown by guards.
 */
export class StaleRoute extends Error {
  readonly code = STALE_ROUTE;
  readonly status = 409 as const;

  constructor(message = 'The route for this tenant is stale.', options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'StaleRoute';
  }
}

export type DatabaseRouteError = DatabaseUnavailable | StaleRoute;

function asRouteError(value: unknown): DatabaseRouteError | null {
  if (value instanceof DatabaseUnavailable || value instanceof StaleRoute) return value;
  // Matched by shape too, so an error built by another copy of this module in
  // the bundle still counts.
  if (value instanceof Error) {
    const code = (value as { code?: unknown }).code;
    if (value.name === 'DatabaseUnavailable' && code === DATABASE_UNAVAILABLE) return value as DatabaseUnavailable;
    if (value.name === 'StaleRoute' && code === STALE_ROUTE) return value as StaleRoute;
  }
  return null;
}

/**
 * The database-route error in `err` or its `cause` chain (a query builder may
 * wrap the error a guard threw), or `null`.
 */
export function findDatabaseRouteError(err: unknown): DatabaseRouteError | null {
  let current: unknown = err;
  for (let depth = 0; depth < 8 && current !== undefined && current !== null; depth += 1) {
    const found = asRouteError(current);
    if (found) return found;
    current = current instanceof Error ? (current as { cause?: unknown }).cause : undefined;
  }
  return null;
}

/** Error body of a database-route refusal, in the CMS `{ errors: [...] }` format. */
export interface DatabaseRouteErrorBody {
  errors: [{ code: typeof DATABASE_UNAVAILABLE | typeof STALE_ROUTE; message: string; retryable: true }];
}

export function databaseRouteErrorBody(err: DatabaseRouteError): DatabaseRouteErrorBody {
  return {
    errors: [
      err.code === STALE_ROUTE
        ? { code: STALE_ROUTE, message: 'The tenant was moved; retry the request.', retryable: true }
        : { code: DATABASE_UNAVAILABLE, message: 'The database for this tenant is unavailable.', retryable: true },
    ],
  };
}
