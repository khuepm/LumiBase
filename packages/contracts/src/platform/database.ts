/**
 * Database resolver — contracts.
 *
 * Every request, queue job and scheduled job runs on the one database the
 * runtime is configured with. A deployment that keeps some sites on another
 * Postgres instance registers a resolver; on the routed paths — the request
 * path and the queue consumers both runtimes run — the CMS then asks it, per
 * site, which database to use before it issues the first statement for that
 * site.
 *
 * NOT routed yet, and still run on the default database for every site: the
 * cron sweeps on both runtimes, the Docker-only queue consumers (audit log,
 * CDC dispatch, veto commit, scheduler, deployment poll) and the site-less
 * system/organization helpers. See backlog B243–B246; the CMS logs this list
 * at startup when a resolver is registered.
 *
 * This seam differs from the others on one point, on purpose: it FAILS CLOSED.
 * A resolver that throws, rejects or answers with something that is neither
 * `'default'` nor a handle makes the site unavailable (`503
 * DATABASE_UNAVAILABLE` on the request path, a failed and retried job on a
 * queue). On the routed request and queue paths the CMS never falls back to
 * the default database: running a site's statements on a database that is not
 * the site's is a cross-tenant fault, which is worse than an outage.
 *
 * Pure types plus one guard: no driver is imported here. A connection is
 * `unknown` for the same reason it is in the runtime's `DatabaseProvider` —
 * it is a postgres.js client on both runtimes, but this package does not
 * depend on it.
 */

import type { SeamContext, TenantRef } from './index';

/**
 * One database, as a pair of connections. Structurally the read side of the
 * runtime's `DatabaseProvider`, so an instance of the runtime's Hyperdrive
 * (Workers) or pool (Docker) provider is a valid handle.
 */
export interface DatabaseHandle<TConnection = unknown> {
  /**
   * The application-role connection: the request path. Under
   * `LUMIBASE_DB_RLS=enforce` every statement on it runs with `app.site_id`
   * set, exactly as on the default database.
   */
  getConnection(): TConnection;
  /**
   * The system-role connection (BYPASSRLS): queue consumers. Without a
   * dedicated system connection this returns the application connection.
   */
  getSystemConnection(): TConnection;
  /** Whether a dedicated system connection exists. Required under `enforce`. */
  hasSystemConnection(): boolean;
}

/** `'default'`: the runtime's own database, obtained exactly as without a resolver. */
export type DatabaseResolution<TConnection = unknown> = 'default' | DatabaseHandle<TConnection>;

export interface DatabaseResolver<TRuntime = unknown, TConnection = unknown> {
  /**
   * Which database serves `tenant.siteId`.
   *
   * - `tenant.siteId` is always a non-empty string here; calls with no site
   *   are never routed and never reach the resolver.
   * - `tenant.organizationId` is always `null` here. Looking it up is a query,
   *   and no query may run before the database is chosen.
   * - Called at most once per site per request and once per queue job. The
   *   CMS keeps the answer for that request or job only; caching across them
   *   is the implementation's business.
   * - Connection lifetime belongs to the implementation. On Workers a client
   *   must not outlive the invocation that created it: build the handle per
   *   invocation, keyed on `ctx.runtime` (a new object for every request,
   *   queue batch and cron run). On Node, return a long-lived pool.
   */
  resolve(
    ctx: SeamContext<TRuntime>,
    tenant: TenantRef,
  ): DatabaseResolution<TConnection> | Promise<DatabaseResolution<TConnection>>;
}

/** Error code of the fail-closed refusal. */
export const DATABASE_UNAVAILABLE = 'DATABASE_UNAVAILABLE' as const;

/** Whether `value` is something a resolver may answer with. */
export function isDatabaseResolution(value: unknown): value is DatabaseResolution {
  if (value === 'default') return true;
  if (typeof value !== 'object' || value === null) return false;
  const handle = value as Partial<Record<keyof DatabaseHandle, unknown>>;
  return (
    typeof handle.getConnection === 'function' &&
    typeof handle.getSystemConnection === 'function' &&
    typeof handle.hasSystemConnection === 'function'
  );
}
