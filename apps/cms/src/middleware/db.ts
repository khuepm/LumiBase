import { schema, type Database } from '@lumibase/database';
import { READ_QUERY_TIMEOUT_S, createOrganizationScopedSql, scopedOrganizationIdOf, createSiteScopedSql, isSiteScopedSql, scopedSiteIdOf, unscopedSqlOf } from '@lumibase/runtime';
import { drizzle } from 'drizzle-orm/postgres-js';
import type { Context, MiddlewareHandler } from 'hono';
import postgres from 'postgres';
import { DbRlsConfigError, resolveDbRlsMode, rlsErrorBody, type DbRlsMode } from '../config/db-rls';
import type { DatabaseHandle, DatabaseResolution } from '@lumibase/contracts/platform';
import type { AppEnv } from '../env';
import {
  DatabaseUnavailableError,
  databaseRoutingEnabled,
  databaseUnavailableResponse,
  isDatabaseUnavailableError,
  resolveSiteDatabase,
  resolvedSiteDatabase,
} from './db-routing';
import { toReadDatabase, type ReadDatabase } from '../services/read-database';

/**
 * Per-request database clients (B130, `.kiro/specs/rls-request-scope/`).
 *
 * Every request db in `apps/cms/src` is built here (tripwire T2 in
 * `__tests__/rls-scope.wiring.test.ts`):
 *
 * - `withDb()` — the app-role db on `c.get('db')`. With
 *   `LUMIBASE_DB_RLS=enforce` and a `siteId` on the context it is wrapped by
 *   `createSiteScopedSql`, so every statement runs in its own transaction with
 *   `app.site_id` set. `withDb` runs right after `withTenant` in `index.ts`, so
 *   the middlewares that read RLS tables before the handler are scoped too.
 * - `scopedDbFor(c, siteId)` — for routers that learn the site only in the
 *   handler (`deliver`, public shares, pageviews hit, email unsubscribe, git
 *   webhook/preview).
 * - `withSystemDb()` / `systemDbFor(c)` — the system-role db (BYPASSRLS,
 *   unscoped) for system routes and writes that legitimately cross sites.
 *
 * With the flag `off` (default) these behave as before: one unscoped app db,
 * and the "system" db is that same connection unless `DATABASE_SYSTEM_URL` /
 * `HYPERDRIVE_SYSTEM` is configured.
 *
 * Connection resolution order (unchanged):
 * 1. In local development: create a fresh connection per request and close it
 *    when the request ends. This avoids Wrangler's strict "Cannot perform I/O
 *    on behalf of a different request" error caused by sharing TCP sockets
 *    across async request boundaries.
 * 2. If a RuntimeContext is available (`c.get('runtime')`), use its
 *    DatabaseProvider — this works for both Cloudflare and Docker modes.
 * 3. Fallback: use the Hyperdrive binding directly.
 *
 * Per-site routing (#1110). When the deployment entry registers a `database`
 * platform seam, `withDb()` and `scopedDbFor()` first ask it which database
 * serves the site (`./db-routing`). `'default'` goes through the resolution
 * order above, unchanged; a handle supplies the app connection instead, and
 * the same `app.site_id` scope is applied on it. A resolver failure is a 503
 * for that site, never a fallback. `withSystemDb()` / `systemDbFor()` and
 * `organizationScopedDbFor()` carry no site: they serve the control plane
 * (users, organizations, memberships, roles, API keys, the site registry —
 * `CONTROL_PLANE_TABLES`) and stay on the default database. A system-role
 * statement on one site's data uses `systemDbForSite(c, siteId)` instead.
 * With no resolver registered none of this code runs.
 */

type Kind = 'app' | 'system';
type AppContext = Context<AppEnv>;
/** A postgres.js client of any row type; shared with `platform/database.ts`. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnySql = postgres.Sql<any>;

type Resolved =
  | { ok: true; sql: AnySql; hasSystemConnection: boolean }
  | { ok: false; status: 500; body: unknown };

/**
 * The app connection of a resolved handle. A handle that throws here, or that
 * hands back nothing usable, is as unavailable as a resolver that threw.
 */
function handleSql(handle: DatabaseHandle): Resolved {
  try {
    const hasSystemConnection = handle.hasSystemConnection() === true;
    const sql = handle.getConnection() as AnySql | null | undefined;
    if (typeof sql !== 'function' && (typeof sql !== 'object' || sql === null)) {
      throw new TypeError('DatabaseHandle.getConnection() returned no client');
    }
    return { ok: true, sql, hasSystemConnection };
  } catch {
    console.error('[db] resolved database handle could not provide a connection; refusing the site (no fallback)');
    throw new DatabaseUnavailableError();
  }
}

/** What `c.get('db')` was built on, for requests that went through the resolver. */
const requestRoute = new WeakMap<object, DatabaseResolution>();
/** Per-request default app client, so a dev-mode request opens one, not one per site. */
const defaultSqlCache = new WeakMap<object, AnySql>();

function isDevEnv(c: AppContext): boolean {
  return c.env?.LUMIBASE_ENV === 'development' || process.env.LUMIBASE_ENV === 'development';
}

function resolveSql(c: AppContext, kind: Kind): Resolved {
  if (isDevEnv(c)) {
    const appUrl =
      c.env.DATABASE_URL || process.env.DATABASE_URL || 'postgresql://lumibase:lumibase@localhost:5432/lumibase';
    const systemUrl = c.env.DATABASE_SYSTEM_URL || process.env.DATABASE_SYSTEM_URL;
    const sql = postgres(kind === 'system' && systemUrl ? systemUrl : appUrl, {
      max: 10,
      idle_timeout: 0.1,
      prepare: false,
    });
    return { ok: true, sql, hasSystemConnection: Boolean(systemUrl) };
  }

  // Prefer RuntimeContext if available (set by withRuntime middleware).
  const runtime = c.get('runtime');
  if (runtime) {
    // DatabaseProvider returns a postgres.Sql instance (from both Cloudflare
    // and Docker adapters). The interface types it as `unknown` to avoid
    // coupling to postgres-js.
    const db = runtime.database;
    // Optional calls: older providers (and test doubles) without the B130
    // methods behave as "no dedicated system connection".
    const hasSystemConnection = db.hasSystemConnection?.() ?? false;
    const sql = (
      kind === 'system' && hasSystemConnection ? db.getSystemConnection() : db.getConnection()
    ) as AnySql;
    return { ok: true, sql, hasSystemConnection };
  }

  // Fallback: direct Hyperdrive binding (backward compatibility).
  const system = c.env.HYPERDRIVE_SYSTEM;
  const hyperdrive = kind === 'system' && system ? system : c.env.HYPERDRIVE;
  if (!hyperdrive) {
    return {
      ok: false,
      status: 500,
      body: { error: 'Database connection is not configured. Ensure runtime or HYPERDRIVE binding is available.' },
    };
  }
  // Same client options as `createDb` in @lumibase/database.
  const sql = postgres(hyperdrive.connectionString, { max: 5, prepare: false });
  return { ok: true, sql, hasSystemConnection: Boolean(system?.connectionString) };
}

/** Is a dedicated system connection configured? (Never opens one.) */
function hasDedicatedSystemConnection(c: AppContext): boolean {
  if (isDevEnv(c)) return Boolean(c.env.DATABASE_SYSTEM_URL || process.env.DATABASE_SYSTEM_URL);
  const db = c.get('runtime')?.database;
  if (db) return db.hasSystemConnection?.() ?? false;
  return Boolean(c.env?.HYPERDRIVE_SYSTEM?.connectionString);
}

function modeOf(c: AppContext): DbRlsMode | DbRlsConfigError {
  try {
    return resolveDbRlsMode(c.env);
  } catch (err) {
    if (err instanceof DbRlsConfigError) return err;
    throw err;
  }
}

function misconfigured(c: AppContext, message: string) {
  console.error('[db] RLS misconfigured', { requestId: c.get('requestId'), message });
  return c.json(rlsErrorBody('RLS_MISCONFIGURED', message), 503);
}

const MISSING_SYSTEM =
  'LUMIBASE_DB_RLS=enforce needs a system connection: set DATABASE_SYSTEM_URL (Docker) ' +
  'or bind HYPERDRIVE_SYSTEM (Workers) to a BYPASSRLS role.';

/**
 * Per-request cache of scoped dbs, so one handler that calls
 * `scopedDbFor(c, x)` several times builds one drizzle instance.
 */
const scopedCache = new WeakMap<object, Map<string, Database>>();

/** The postgres.js client under a drizzle db (drizzle sets `$client`). */
export function dbClientOf(db: object | undefined): unknown {
  return (db as { $client?: unknown } | undefined)?.$client;
}

function scoped(sql: AnySql, siteId: string): Database {
  return drizzle(createSiteScopedSql(sql, siteId), { schema }) as unknown as Database;
}

/**
 * The replica connection of this request, or `null` (#872). A replica that
 * cannot even be constructed (malformed URL) must not fail a request the
 * primary can serve, so it counts as absent; `/health` reports it.
 */
export function readReplicaSql(c: AppContext): AnySql | null {
  try {
    if (isDevEnv(c)) {
      const url = c.env?.DATABASE_READ_URL || process.env.DATABASE_READ_URL;
      return url ? postgres(url, { max: 10, idle_timeout: 0.1, connect_timeout: 3, query_timeout: READ_QUERY_TIMEOUT_S, prepare: false }) : null;
    }
    const runtime = c.get('runtime');
    if (runtime) {
      const db = runtime.database;
      // Optional calls: older providers and test doubles have no replica.
      return db?.hasReadConnection?.() ? ((db.getReadConnection?.() as AnySql | undefined) ?? null) : null;
    }
    const url = c.env?.HYPERDRIVE_READ?.connectionString;
    return url ? postgres(url, { max: 5, query_timeout: READ_QUERY_TIMEOUT_S, prepare: false }) : null;
  } catch {
    console.error('[db] the read replica connection could not be created; reads use the primary', {
      requestId: c.get('requestId'),
    });
    return null;
  }
}

/**
 * The primary connection the replica health probe should use, or `null` to use
 * the request's own (#872). A provider with a shared request pool (Docker)
 * offers a connection of its own, so that a pool with no free connection does
 * not make the probe time out. In development the request opens its own
 * client, as on Workers, and there is nothing to separate.
 */
export function primaryProbeSql(c: AppContext): AnySql | null {
  if (isDevEnv(c)) return null;
  try {
    return (c.get('runtime')?.database?.getProbeConnection?.() as AnySql | undefined) ?? null;
  } catch {
    return null;
  }
}

/** The replica side of {@link primaryProbeSql}: `null` to use the request's replica client. */
export function replicaProbeSql(c: AppContext): AnySql | null {
  if (isDevEnv(c)) return null;
  try {
    const db = c.get('runtime')?.database;
    return db?.hasReadConnection?.() ? ((db.getReadProbeConnection?.() as AnySql | undefined) ?? null) : null;
  } catch {
    return null;
  }
}

/** Set `c.get('readDb')` with the same site scope as the request db. */
function setReadDb(c: AppContext, mode: DbRlsMode): void {
  const sql = readReplicaSql(c);
  if (!sql) return;
  const siteId = c.get('siteId');
  // Under enforce an unscoped replica db would serve nobody: leave it unset.
  if (mode === 'enforce' && !siteId) return;
  const db = mode === 'enforce' ? scoped(sql, siteId) : (drizzle(sql, { schema }) as unknown as Database);
  c.set('readDb', toReadDatabase(db) satisfies ReadDatabase);
}

export const withDb = (): MiddlewareHandler<AppEnv> => async (c, next) => {
  if (c.get('db')) {
    await next();
    return;
  }

  const mode = modeOf(c);
  if (mode instanceof DbRlsConfigError) return misconfigured(c, mode.message);

  // Per-site routing (#1110). Only when a resolver is registered and the site
  // is already known; a failure answers 503 before any client is obtained.
  let route: DatabaseResolution = 'default';
  const routedSiteId = databaseRoutingEnabled() ? c.get('siteId') : undefined;
  let resolved: Resolved;
  try {
    if (routedSiteId) route = await resolveSiteDatabase(c, routedSiteId);
    resolved = route === 'default' ? resolveSql(c, 'app') : handleSql(route);
  } catch (err) {
    if (isDatabaseUnavailableError(err)) return databaseUnavailableResponse(c);
    throw err;
  }
  if (!resolved.ok) return c.json(resolved.body as Record<string, unknown>, resolved.status);
  if (databaseRoutingEnabled()) requestRoute.set(c, route);

  if (mode === 'enforce') {
    if (!resolved.hasSystemConnection) return misconfigured(c, MISSING_SYSTEM);
    const siteId = c.get('siteId');
    // Without a siteId the db stays unscoped: on a NOBYPASSRLS role it sees no
    // rows of RLS tables, which is the fail-closed outcome. Routers that learn
    // the site later re-scope via `scopedDbFor`.
    c.set('db', siteId ? scoped(resolved.sql, siteId) : (drizzle(resolved.sql, { schema }) as unknown as Database));
  } else {
    c.set('db', drizzle(resolved.sql, { schema }) as unknown as Database);
  }
  // The replica follows the default database only. A site that a resolver
  // routes elsewhere has no replica here (#1110).
  if (route === 'default') setReadDb(c, mode);
  await next();
};

/**
 * Use the system-role db as `c.get('db')` for this router (setup, recovery,
 * SCIM, git OAuth). Unscoped, BYPASSRLS under enforce.
 */
export const withSystemDb = (): MiddlewareHandler<AppEnv> => async (c, next) => {
  if (c.get('db')) {
    await next();
    return;
  }
  const mode = modeOf(c);
  if (mode instanceof DbRlsConfigError) return misconfigured(c, mode.message);
  const resolved = resolveSql(c, 'system');
  if (!resolved.ok) return c.json(resolved.body as Record<string, unknown>, resolved.status);
  if (mode === 'enforce' && !resolved.hasSystemConnection) return misconfigured(c, MISSING_SYSTEM);
  const db = drizzle(resolved.sql, { schema }) as unknown as Database;
  c.set('systemDb', db);
  c.set('db', db);
  await next();
};

/**
 * The system-role db for one statement that must cross sites inside a
 * request (e.g. auditing an API key under the key's own site). Memoised on
 * the context.
 *
 * Flag off without a dedicated system connection: returns `c.get('db')` when
 * set, which is the same connection as today.
 */
export function systemDbFor(c: AppContext): Database {
  const existing = c.get('systemDb');
  if (existing) return existing;
  const mode = modeOf(c);
  if (mode instanceof DbRlsConfigError) throw mode;

  // Flag off with no dedicated system connection: the request db IS the
  // system db, exactly as before (no new connection, no runtime lookup).
  const current = c.get('db');
  // With a resolver registered the request db may sit on a routed database;
  // the system db is the default database's, so reuse it only when it is.
  const currentOnDefault = !databaseRoutingEnabled() || (requestRoute.get(c) ?? 'default') === 'default';
  if (
    mode === 'off' &&
    !hasDedicatedSystemConnection(c) &&
    current &&
    currentOnDefault &&
    !isSiteScopedSql(dbClientOf(current))
  ) {
    c.set('systemDb', current);
    return current;
  }

  const resolved = resolveSql(c, 'system');
  if (!resolved.ok) throw new Error('Database connection is not configured.');
  if (mode === 'enforce' && !resolved.hasSystemConnection) throw new DbRlsConfigError(MISSING_SYSTEM);
  const db = drizzle(resolved.sql, { schema }) as unknown as Database;
  c.set('systemDb', db);
  return db;
}

/**
 * The app-role db scoped to `siteId`, for routers whose site comes from the
 * path or a verified token rather than `withTenant`. Requires `withDb()`.
 *
 * Flag off: returns `c.get('db')` unchanged (no scope, as before).
 */
export function scopedDbFor(c: AppContext, siteId: string): Database {
  const current = c.get('db');
  if (!current) throw new Error('scopedDbFor: withDb() must run before the handler');
  const mode = modeOf(c);
  if (mode instanceof DbRlsConfigError) throw mode;
  if (databaseRoutingEnabled()) return routedDbFor(c, siteId, mode, current);
  if (mode === 'off') return current;
  if (scopedSiteIdOf(dbClientOf(current)) === siteId) return current;

  let perSite = scopedCache.get(c);
  if (!perSite) {
    perSite = new Map();
    scopedCache.set(c, perSite);
  }
  let db = perSite.get(siteId);
  if (!db) {
    db = scoped(unscopedSqlOf(dbClientOf(current) as AnySql), siteId);
    perSite.set(siteId, db);
  }
  return db;
}

/**
 * `scopedDbFor` with a database resolver registered (#1110).
 *
 * The site's database must already be resolved in this request — by `withDb`
 * for the request's own site, by `prepareSiteDatabase(c, siteId)` for a site
 * learned in the handler. A site that was not resolved, or whose resolution
 * failed, throws `DatabaseUnavailableError` (503): this function is
 * synchronous and cannot ask, and it must not guess the default database.
 */
function routedDbFor(c: AppContext, siteId: string, mode: DbRlsMode, current: Database): Database {
  const route = resolvedSiteDatabase(c, siteId);
  if (route === undefined) {
    console.error('[db] site database was not resolved before scopedDbFor; refusing the site (no fallback)', {
      requestId: c.get('requestId'),
    });
    throw new DatabaseUnavailableError();
  }

  const sameDatabase = (requestRoute.get(c) ?? 'default') === route;
  if (sameDatabase) {
    if (mode === 'off') return current;
    if (scopedSiteIdOf(dbClientOf(current)) === siteId) return current;
  }

  let perSite = scopedCache.get(c);
  if (!perSite) {
    perSite = new Map();
    scopedCache.set(c, perSite);
  }
  let db = perSite.get(siteId);
  if (db) return db;

  let sql: AnySql;
  if (sameDatabase) {
    sql = unscopedSqlOf(dbClientOf(current) as AnySql);
  } else if (route === 'default') {
    let base = defaultSqlCache.get(c);
    if (!base) {
      const resolved = resolveSql(c, 'app');
      if (!resolved.ok) throw new Error('Database connection is not configured.');
      if (mode === 'enforce' && !resolved.hasSystemConnection) throw new DbRlsConfigError(MISSING_SYSTEM);
      base = resolved.sql;
      defaultSqlCache.set(c, base);
    }
    sql = base;
  } else {
    const resolved = handleSql(route);
    if (!resolved.ok) throw new DatabaseUnavailableError();
    if (mode === 'enforce' && !resolved.hasSystemConnection) throw new DbRlsConfigError(MISSING_SYSTEM);
    sql = resolved.sql;
  }
  db = mode === 'enforce' ? scoped(sql, siteId) : (drizzle(sql, { schema }) as unknown as Database);
  perSite.set(siteId, db);
  return db;
}

/** Request → handle → system-role db on that handle. Dies with the request. */
const handleSystemDbs = new WeakMap<object, Map<DatabaseHandle, Database>>();

/**
 * The system-role db (BYPASSRLS, unscoped) on the database that serves
 * `siteId` (#1110, B249) — for a system-connection statement that writes or
 * reads one site's DATA rather than the control plane (an audit row under an
 * API key's own site, an upload claim, a site's extensions).
 *
 * No resolver registered, or the site resolves to `'default'`: exactly
 * `systemDbFor(c)`. A handle: a db on the handle's system connection.
 * A resolver failure rejects with `DatabaseUnavailableError` (503); it never
 * falls back to the default database.
 *
 * Control-plane statements (users, sessions, organizations, memberships,
 * roles, API keys, the site registry: `CONTROL_PLANE_TABLES` in
 * `platform/routing-coverage.ts`) keep using `systemDbFor(c)`.
 */
export async function systemDbForSite(c: AppContext, siteId: string): Promise<Database> {
  if (!databaseRoutingEnabled()) return systemDbFor(c);
  const route = await resolveSiteDatabase(c, siteId);
  if (route === 'default') return systemDbFor(c);
  return handleSystemDb(c, route);
}

function handleSystemDb(c: AppContext, handle: DatabaseHandle): Database {
  let perHandle = handleSystemDbs.get(c);
  if (!perHandle) {
    perHandle = new Map();
    handleSystemDbs.set(c, perHandle);
  }
  const known = perHandle.get(handle);
  if (known) return known;
  const mode = modeOf(c);
  if (mode instanceof DbRlsConfigError) throw mode;
  let sql: AnySql | null | undefined;
  try {
    if (mode === 'enforce' && handle.hasSystemConnection() !== true) throw new DbRlsConfigError(MISSING_SYSTEM);
    sql = handle.getSystemConnection() as AnySql | null | undefined;
    if (typeof sql !== 'function' && (typeof sql !== 'object' || sql === null)) {
      throw new TypeError('DatabaseHandle.getSystemConnection() returned no client');
    }
  } catch {
    console.error('[db] resolved database handle could not provide a system connection; refusing the site (no fallback)', {
      requestId: c.get('requestId'),
    });
    throw new DatabaseUnavailableError();
  }
  const db = drizzle(sql, { schema }) as unknown as Database;
  perHandle.set(handle, db);
  return db;
}

/** Sites that share one database, with the system-role db to read them on. */
export interface SiteSystemDbGroup {
  db: Database;
  siteIds: string[];
}

/**
 * `systemDbForSite` for a set of sites, grouped by database (handle identity),
 * for one request that reads several sites' data (a user's history across
 * their sites). No resolver: one group on `systemDbFor(c)` with every site.
 * Any site whose resolution fails rejects the whole call with
 * `DatabaseUnavailableError` — a partial answer would silently omit a site.
 */
export async function systemDbsForSites(c: AppContext, siteIds: readonly string[]): Promise<SiteSystemDbGroup[]> {
  const unique = [...new Set(siteIds)];
  if (!databaseRoutingEnabled()) return [{ db: systemDbFor(c), siteIds: unique }];
  const groups = new Map<Database, SiteSystemDbGroup>();
  for (const siteId of unique) {
    const db = await systemDbForSite(c, siteId);
    let group = groups.get(db);
    if (!group) {
      group = { db, siteIds: [] };
      groups.set(db, group);
    }
    group.siteIds.push(siteId);
  }
  return [...groups.values()];
}

/** Re-scope only AFTER the organization guard has verified the principal. */
export function organizationScopedDbFor(c: AppContext, organizationId: string): Database {
  if (!organizationId) throw new Error('organizationScopedDbFor: organizationId is required');
  const current = c.get('db');
  if (!current) throw new Error('organizationScopedDbFor: withDb() must run first');
  const mode = modeOf(c);
  if (mode instanceof DbRlsConfigError) throw mode;
  if (mode === 'off') return current;
  if (scopedOrganizationIdOf(dbClientOf(current)) === organizationId) return current;
  return drizzle(createOrganizationScopedSql(
    unscopedSqlOf(dbClientOf(current) as AnySql), organizationId,
  ), { schema }) as unknown as Database;
}
