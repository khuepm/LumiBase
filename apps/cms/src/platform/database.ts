import { schema, type Database } from '@lumibase/database';
import type { DatabaseHandle } from '@lumibase/contracts/platform';
import type { RuntimeContext } from '@lumibase/runtime';
import { drizzle } from 'drizzle-orm/postgres-js';
import type postgres from 'postgres';
import { parseDbRlsMode } from '../config/db-rls';
import { DatabaseUnavailableError, databaseRoutingEnabled, resolveDatabase } from '../middleware/db-routing';

/**
 * Per-site database for work outside a request (#1110): queue consumers.
 *
 * A consumer is handed the default system db when it is registered. A job
 * names its site, so before the job touches the database the consumer asks
 * `jobDbFor(deps.db, siteId)`:
 *
 *  - no resolver registered, or the resolver answers `'default'`: the very
 *    same db object the consumer was registered with;
 *  - a handle: a db on the handle's SYSTEM connection, the same role the
 *    default background db uses (tripwire T3 in `rls-scope.wiring.test.ts`);
 *  - a resolver failure: the job rejects with `DatabaseUnavailableError`. The
 *    queue retries it and eventually dead-letters it. It never runs on the
 *    default database.
 *
 * Lifetime. Nothing here opens, pools or closes a connection: the handle owns
 * its clients. The drizzle wrapper is remembered per handle object in a
 * `WeakMap`, so it lives exactly as long as the implementation keeps the
 * handle — one per process when a Node implementation returns a long-lived
 * pool, one per invocation when a Workers implementation builds a handle per
 * queue batch. No client is ever shared across Worker invocations by the CMS.
 *
 * Wiring. The entrypoint calls `attachSiteDatabases({ db, runtime })` once for
 * the system db it builds (`serve.ts` per process, `cloudflare-queue-common.ts`
 * per batch). The lookup travels with that db object, so a consumer needs no
 * extra dependency and its registration call does not change. A db nobody
 * attached (tests, embedders that never route) is returned as is.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnySql = postgres.Sql<any>;

/** `siteId` → the db that site's job must run on. Rejects instead of guessing. */
export type SiteDbResolver = (siteId: string) => Promise<Database>;

export interface BackgroundSiteDbDeps {
  /** The default system db: what the job runs on without a resolver. */
  db: Database;
  runtime: RuntimeContext;
  /** Where `LUMIBASE_DB_RLS` is read from; falls back to `process.env`. */
  env?: Record<string, unknown>;
}

const handleDbs = new WeakMap<object, Database>();

function systemDbOf(handle: DatabaseHandle, enforce: boolean): Database {
  const known = handleDbs.get(handle);
  if (known) return known;
  let sql: AnySql | null | undefined;
  try {
    // Under enforce the app role sees no rows of RLS tables without a scope,
    // so a handle with no system connection cannot serve background work.
    if (enforce && handle.hasSystemConnection() !== true) {
      throw new Error('LUMIBASE_DB_RLS=enforce needs a system connection on the resolved database');
    }
    sql = handle.getSystemConnection() as AnySql | null | undefined;
    if (typeof sql !== 'function' && (typeof sql !== 'object' || sql === null)) {
      throw new TypeError('DatabaseHandle.getSystemConnection() returned no client');
    }
  } catch {
    console.error(
      '[lumibase-cms] resolved database handle could not provide a system connection; failing the job (no fallback)',
    );
    throw new DatabaseUnavailableError();
  }
  const db = drizzle(sql, { schema }) as unknown as Database;
  handleDbs.set(handle, db);
  return db;
}

function enforceMode(env: Record<string, unknown> | undefined): boolean {
  const fromEnv = typeof env?.LUMIBASE_DB_RLS === 'string' ? env.LUMIBASE_DB_RLS : undefined;
  const fromProcess = typeof process !== 'undefined' ? process.env?.LUMIBASE_DB_RLS : undefined;
  return parseDbRlsMode(fromEnv ?? fromProcess) === 'enforce';
}

/** Default system db → its per-site lookup. Dies with the db object. */
const attached = new WeakMap<object, SiteDbResolver>();

/** The per-site db lookup over one default system db. */
export function backgroundSiteDb(deps: BackgroundSiteDbDeps): SiteDbResolver {
  return async (siteId) => {
    if (!databaseRoutingEnabled()) return deps.db;
    const route = await resolveDatabase({ runtime: deps.runtime, requestId: null }, siteId);
    if (route === 'default') return deps.db;
    return systemDbOf(route, enforceMode(deps.env));
  };
}

/**
 * Make `deps.db` routable: `jobDbFor(deps.db, siteId)` will consult the
 * resolver. Called by the entrypoints, once per system db they build.
 */
export function attachSiteDatabases(deps: BackgroundSiteDbDeps): SiteDbResolver {
  const dbForSite = backgroundSiteDb(deps);
  attached.set(deps.db, dbForSite);
  return dbForSite;
}

/**
 * The db one job of `siteId` must run on. `db` is the consumer's own (default)
 * db; it comes back unchanged unless an entrypoint attached a lookup to it and
 * a resolver routes the site elsewhere. Rejects rather than fall back.
 */
export function jobDbFor(db: Database, siteId: string): Promise<Database> {
  const dbForSite = attached.get(db);
  return dbForSite ? dbForSite(siteId) : Promise.resolve(db);
}
