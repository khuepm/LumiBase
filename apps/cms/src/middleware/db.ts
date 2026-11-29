import {
  DatabaseUnavailable,
  databaseRouteErrorBody,
  findDatabaseRouteError,
  type TenantRef,
} from '@lumibase/contracts/platform';
import { schema, type Database } from '@lumibase/database';
import {
  createOrganizationScopedSql,
  scopedOrganizationIdOf,
  createSiteScopedSql,
  isSiteScopedSql,
  scopedSiteIdOf,
  unscopedSqlOf,
} from '@lumibase/runtime';
import { drizzle } from 'drizzle-orm/postgres-js';
import type { Context, MiddlewareHandler } from 'hono';
import postgres from 'postgres';
import { DbRlsConfigError, resolveDbRlsMode, rlsErrorBody, type DbRlsMode } from '../config/db-rls';
import type { AppEnv } from '../env';
import {
  databaseForRoute,
  databaseSeamEnabled,
  resolveDatabaseRoute,
  routeForSite,
  type DatabaseRouteMemo,
} from '../platform/database';
import type { CmsSeamContext } from '../platform/types';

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
 * With a `database` resolver registered (platform seam, `platform/database.ts`)
 * none of the order below applies: the request is routed once, every db of
 * the request comes from the routed target, and a failure answers 503 without
 * touching the runtime database. See "Database resolver seam" below.
 *
 * Connection resolution order (no resolver registered — unchanged):
 * 1. In local development: create a fresh connection per request and close it
 *    when the request ends. This avoids Wrangler's strict "Cannot perform I/O
 *    on behalf of a different request" error caused by sharing TCP sockets
 *    across async request boundaries.
 * 2. If a RuntimeContext is available (`c.get('runtime')`), use its
 *    DatabaseProvider — this works for both Cloudflare and Docker modes.
 * 3. Fallback: use the Hyperdrive binding directly.
 */

type Kind = 'app' | 'system';
type AppContext = Context<AppEnv>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnySql = postgres.Sql<any>;

type Resolved =
  | { ok: true; sql: AnySql; hasSystemConnection: boolean }
  | { ok: false; status: 500 | 503; body: unknown };

function isDevEnv(c: AppContext): boolean {
  return c.env?.LUMIBASE_ENV === 'development' || process.env.LUMIBASE_ENV === 'development';
}

function resolveSql(c: AppContext, kind: Kind): Resolved {
  // Registered resolver: never the runtime database, never a dev connection.
  // The registered branches below build from the route instead; reaching this
  // line with a resolver registered is a bug, and it refuses.
  if (databaseSeamEnabled()) {
    return { ok: false, status: 503, body: databaseRouteErrorBody(new DatabaseUnavailable()) };
  }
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
  if (databaseSeamEnabled()) return c.get('databaseRoute')?.route.target.hasSystemConnection() === true;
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
export function dbClientOf(db: Database | undefined): unknown {
  return (db as { $client?: unknown } | undefined)?.$client;
}

function scoped(sql: AnySql, siteId: string): Database {
  return drizzle(createSiteScopedSql(sql, siteId), { schema }) as unknown as Database;
}

// ─── Database resolver seam (registered path) ────────────────────────────────
//
// With a `database` resolver registered (`platform/database.ts`) the runtime
// `DatabaseProvider`, the development fresh-connection path and the Hyperdrive
// fallback above are all bypassed: the request asks the resolver once, keeps
// the route on the context (`databaseRoute`) and builds every db of the
// request from that route's target. Every failure answers 503 (409 for a
// stale route) and nothing is ever opened on the runtime database.
//
// Clients are built by `databaseForRoute` (scope, then guard, then statement
// inside each transaction).

/** Requests already resolving their route, so concurrent callers share one call. */
const pendingRoutes = new WeakMap<object, Promise<DatabaseRouteMemo>>();

/** Same as `seamContextFor` in `platform/request.ts` (which imports this module). */
function requestSeamContext(c: AppContext): CmsSeamContext {
  return { runtime: c.get('runtime'), requestId: c.get('requestId') ?? null };
}

function requestHost(c: AppContext): string | null {
  const host = (c.req.header('host') ?? '').split(':')[0]?.toLowerCase() ?? '';
  return host || null;
}

/**
 * Resolve (once) and memoise this request's database route. The tenant is the
 * site `withTenant` set, if any; the organization is passed only when a
 * verified principal already named it, because routing must not probe a
 * tenant database to find it out.
 */
export function ensureDatabaseRoute(c: AppContext): Promise<DatabaseRouteMemo> {
  const memo = c.get('databaseRoute');
  if (memo) return Promise.resolve(memo);
  let pending = pendingRoutes.get(c);
  if (!pending) {
    const siteId = c.get('siteId') ?? null;
    const tenant: TenantRef = { siteId, organizationId: c.get('organization')?.id ?? null };
    pending = resolveDatabaseRoute(requestSeamContext(c), tenant, requestHost(c)).then((route) => {
      const routed: DatabaseRouteMemo = { route, siteId, sites: new Map() };
      if (siteId) routed.sites.set(siteId, route);
      c.set('databaseRoute', routed);
      return routed;
    });
    pendingRoutes.set(c, pending);
    // A failed resolution is not cached as a success, but it is not retried
    // within the request either: every later caller sees the same refusal.
  }
  return pending;
}

/**
 * Admit `siteId` to this request's target, for handlers that learn the site
 * after `withDb` (from the path or a verified token). Resolves the site and
 * refuses (`DatabaseUnavailable`, 503) when it lives on a different target
 * than the one the request is already bound to: one request, one target.
 * No-op when no resolver is registered.
 */
export async function routeSiteDatabase(c: AppContext, siteId: string): Promise<void> {
  if (!databaseSeamEnabled()) return;
  const memo = await ensureDatabaseRoute(c);
  if (memo.sites.has(siteId)) return;
  const route = await routeForSite(requestSeamContext(c), siteId);
  if (route.target.id !== memo.route.target.id) {
    throw new DatabaseUnavailable(
      `Site ${siteId} is served by another database target than the one this request is bound to.`,
    );
  }
  memo.sites.set(siteId, route);
}

function requireRoute(c: AppContext): DatabaseRouteMemo {
  const memo = c.get('databaseRoute');
  if (!memo) {
    throw new DatabaseUnavailable('No database route for this request: withDb()/withSystemDb() must run first.');
  }
  return memo;
}

/** The answer for a refusal raised while routing, or rethrow anything else. */
function refusal(c: AppContext, err: unknown): Response {
  const typed = findDatabaseRouteError(err);
  if (!typed) throw err;
  return c.json(databaseRouteErrorBody(typed), typed.status);
}

export const withDb = (): MiddlewareHandler<AppEnv> => async (c, next) => {
  if (c.get('db')) {
    await next();
    return;
  }

  const mode = modeOf(c);
  if (mode instanceof DbRlsConfigError) return misconfigured(c, mode.message);

  if (databaseSeamEnabled()) {
    try {
      const memo = await ensureDatabaseRoute(c);
      const siteId = c.get('siteId') ?? null;
      if (mode === 'enforce' && !memo.route.target.hasSystemConnection()) return misconfigured(c, MISSING_SYSTEM);
      c.set('db', databaseForRoute(memo.route, 'app', siteId, mode === 'enforce' && siteId ? { siteId } : null));
    } catch (err) {
      return refusal(c, err);
    }
    await next();
    return;
  }

  const resolved = resolveSql(c, 'app');
  if (!resolved.ok) return c.json(resolved.body as Record<string, unknown>, resolved.status);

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
  if (databaseSeamEnabled()) {
    try {
      const memo = await ensureDatabaseRoute(c);
      if (mode === 'enforce' && !memo.route.target.hasSystemConnection()) return misconfigured(c, MISSING_SYSTEM);
      const db = databaseForRoute(memo.route, 'system', memo.siteId, null);
      c.set('systemDb', db);
      c.set('db', db);
    } catch (err) {
      return refusal(c, err);
    }
    await next();
    return;
  }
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
  if (databaseSeamEnabled()) {
    // Same target as the request db (one request, one target), system role.
    const memo = requireRoute(c);
    const hasSystem = memo.route.target.hasSystemConnection();
    if (mode === 'off' && !hasSystem && current && !isSiteScopedSql(dbClientOf(current))) {
      c.set('systemDb', current);
      return current;
    }
    if (mode === 'enforce' && !hasSystem) throw new DbRlsConfigError(MISSING_SYSTEM);
    const db = databaseForRoute(memo.route, 'system', memo.siteId, null);
    c.set('systemDb', db);
    return db;
  }
  if (mode === 'off' && !hasDedicatedSystemConnection(c) && current && !isSiteScopedSql(dbClientOf(current))) {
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
  if (databaseSeamEnabled()) return routedScopedDb(c, current, siteId, mode);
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
 * `scopedDbFor` with a resolver registered. The site must already be admitted
 * to this request's target (the request's own site, or one passed to
 * `routeSiteDatabase`); any other site is refused with 503, because whether
 * it lives on the same target cannot be known without resolving it.
 */
function routedScopedDb(c: AppContext, current: Database, siteId: string, mode: DbRlsMode): Database {
  const memo = requireRoute(c);
  const route = memo.sites.get(siteId);
  if (!route) {
    throw new DatabaseUnavailable(`Site ${siteId} is not routed for this request.`);
  }
  if (siteId === memo.siteId && (mode === 'off' || scopedSiteIdOf(dbClientOf(current)) === siteId)) return current;
  let perSite = scopedCache.get(c);
  if (!perSite) {
    perSite = new Map();
    scopedCache.set(c, perSite);
  }
  let db = perSite.get(siteId);
  if (!db) {
    db = databaseForRoute(route, 'app', siteId, mode === 'enforce' ? { siteId } : null);
    perSite.set(siteId, db);
  }
  return db;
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
  if (databaseSeamEnabled()) {
    // Same target as the request; the guard scope stays the request's site
    // (none on organization routes, which fencing 'required' refuses).
    const memo = requireRoute(c);
    return databaseForRoute(memo.route, 'app', memo.siteId, { organizationId });
  }
  return drizzle(createOrganizationScopedSql(
    unscopedSqlOf(dbClientOf(current) as AnySql), organizationId,
  ), { schema }) as unknown as Database;
}
