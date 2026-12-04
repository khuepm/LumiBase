/**
 * Database resolver — contracts.
 *
 * Every request, queue job and scheduled job runs on the one database the
 * runtime is configured with. A deployment that keeps some sites on another
 * Postgres instance registers a resolver; the CMS then asks it, per site,
 * which database to use before it issues the first statement for that site:
 * on the request path, in every queue consumer, and in every cron sweep (one
 * pass per database, each limited to the sites that database serves).
 *
 * The control plane — users, organizations, memberships, roles, API keys and
 * the site registry — stays on the default database whatever the resolver
 * answers (`CONTROL_PLANE_TABLES` in the CMS). The CMS logs that list at
 * startup when a resolver is registered.
 *
 * This seam differs from the others on one point, on purpose: it FAILS CLOSED.
 * A resolver that throws, rejects or answers with something that is neither
 * `'default'` nor a handle makes the site unavailable (`503
 * DATABASE_UNAVAILABLE` on the request path, a failed and retried job on a
 * queue, a site skipped for that cron pass). The CMS never falls back to the
 * default database for a site's data: running a site's statements on a
 * database that is not the site's is a cross-tenant fault, which is worse than
 * an outage.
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
   * The system-role connection (BYPASSRLS): queue consumers and cron sweeps. Without a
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
   * - Called at most once per site per request, once per queue job, and once
   *   per site for every cron pass. The CMS keeps the answer for that request,
   *   job or pass only; caching across them is the implementation's business.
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
