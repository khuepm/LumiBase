import { schema, sites, type Database } from '@lumibase/database';
import type { DatabaseHandle } from '@lumibase/contracts/platform';
import type { RuntimeContext } from '@lumibase/runtime';
import { drizzle } from 'drizzle-orm/postgres-js';
import { parseDbRlsMode } from '../config/db-rls';
import type { AnySql } from '../middleware/db';
import {
  DatabaseUnavailableError,
  databaseRoutingEnabled,
  isDatabaseUnavailableError,
  resolveDatabase,
} from '../middleware/db-routing';
import type { SiteScope } from './site-scope';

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
const attached = new WeakMap<object, { dbForSite: SiteDbResolver; deps: BackgroundSiteDbDeps }>();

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
  attached.set(deps.db, { dbForSite, deps });
  return dbForSite;
}

/**
 * The db one job of `siteId` must run on. `db` is the consumer's own (default)
 * db; it comes back unchanged unless an entrypoint attached a lookup to it and
 * a resolver routes the site elsewhere. Rejects rather than fall back.
 */
export function jobDbFor(db: Database, siteId: string): Promise<Database> {
  const lookup = attached.get(db);
  return lookup ? lookup.dbForSite(siteId) : Promise.resolve(db);
}

// ── Cross-site work: one pass per database ──────────────────────────────────

/** How many sites are resolved at once when a pass enumerates the registry. */
const RESOLVE_CONCURRENCY = 16;

/** Sites that share one database, with the system db to run their work on. */
export interface SiteDatabaseGroup {
  db: Database;
  /** `true` for the default database (the db the caller passed in). */
  isDefault: boolean;
  siteIds: string[];
}

export interface SiteDatabaseGrouping {
  groups: SiteDatabaseGroup[];
  /** Sites whose resolution failed. Their work runs on no database this time. */
  unavailable: string[];
}

/**
 * Group `siteIds` by the database the resolver sends them to. `db` is a
 * default system db an entrypoint attached (`attachSiteDatabases`); with no
 * resolver registered, or a db nobody attached, every site is in one default
 * group on `db` itself and the resolver is never called.
 *
 * Groups are keyed on handle identity, in first-seen order, the default group
 * first. A site whose resolution fails is in `unavailable` and in no group.
 */
export async function groupSitesByDatabase(db: Database, siteIds: Iterable<string>): Promise<SiteDatabaseGrouping> {
  const unique = [...new Set(siteIds)];
  const lookup = attached.get(db);
  if (!lookup || !databaseRoutingEnabled()) {
    return { groups: [{ db, isDefault: true, siteIds: unique }], unavailable: [] };
  }
  const defaultGroup: SiteDatabaseGroup = { db, isDefault: true, siteIds: [] };
  const byDb = new Map<Database, SiteDatabaseGroup>([[db, defaultGroup]]);
  const unavailable: string[] = [];
  for (let i = 0; i < unique.length; i += RESOLVE_CONCURRENCY) {
    const chunk = unique.slice(i, i + RESOLVE_CONCURRENCY);
    const settled = await Promise.allSettled(chunk.map((siteId) => lookup.dbForSite(siteId)));
    settled.forEach((result, index) => {
      const siteId = chunk[index]!;
      if (result.status === 'rejected') {
        // Anything else is a bug worth seeing, but it is refused all the same.
        if (!isDatabaseUnavailableError(result.reason)) {
          console.error('[lumibase-cms] site database lookup failed unexpectedly; refusing the site (no fallback)');
        }
        unavailable.push(siteId);
        return;
      }
      let group = byDb.get(result.value);
      if (!group) {
        group = { db: result.value, isDefault: false, siteIds: [] };
        byDb.set(result.value, group);
      }
      group.siteIds.push(siteId);
    });
  }
  return { groups: [...byDb.values()], unavailable };
}

/** One pass of a cross-site job. */
export interface SiteDatabasePass {
  /** The system db of the database this pass runs on. */
  db: Database;
  /** The sites this pass may touch; `undefined` (everything) without a resolver. */
  scope: SiteScope | undefined;
  isDefault: boolean;
}

/**
 * Run a cross-site job (a cron sweep, a tick that scans every site) once per
 * database (#1110).
 *
 * Without a registered resolver, or on a db no entrypoint attached, this is
 * exactly `[await run({ db, scope: undefined })]`: one pass, the same db, no
 * scope, no extra statement.
 *
 * With one, the sites are listed from the default database's site registry
 * (`lumibase_sites`, control plane) and grouped by resolver answer:
 *
 *  - the default database runs one pass scoped to `{ exclude }` every site
 *    routed elsewhere or whose resolution failed, so rows of those sites that
 *    are still on the default database are never acted on;
 *  - each routed database runs one pass on its handle's system connection,
 *    scoped to `{ include }` the sites routed there;
 *  - a site whose resolution failed runs nowhere this time, with a logged
 *    error. It is picked up by a later pass once its database resolves.
 *
 * Passes run one after another. A failing pass does not stop the others; the
 * first failure is rethrown once all have run, so callers log it as before.
 * Resolves with the results of the passes that succeeded.
 */
export async function forEachSiteDatabase<T>(
  db: Database,
  run: (pass: SiteDatabasePass) => Promise<T>,
  options: { tag?: string } = {},
): Promise<T[]> {
  if (!attached.has(db) || !databaseRoutingEnabled()) return [await run({ db, scope: undefined, isDefault: true })];

  const tag = options.tag ?? 'site-databases';
  const registry = await db.select({ id: sites.id }).from(sites);
  const { groups, unavailable } = await groupSitesByDatabase(
    db,
    registry.map((row) => row.id),
  );
  if (unavailable.length > 0) {
    console.error(
      `[${tag}] ${unavailable.length} site(s) skipped: their database could not be resolved (no fallback)`,
      { siteIds: unavailable.slice(0, 20) },
    );
  }
  const elsewhere = [...unavailable];
  for (const group of groups) if (!group.isDefault) elsewhere.push(...group.siteIds);

  const results: T[] = [];
  let failed = false;
  let firstError: unknown;
  for (const group of groups) {
    const scope: SiteScope = group.isDefault ? { exclude: elsewhere } : { include: group.siteIds };
    try {
      results.push(await run({ db: group.db, scope, isDefault: group.isDefault }));
    } catch (err) {
      console.error(`[${tag}] pass failed on ${group.isDefault ? 'the default' : 'a routed'} database`);
      if (!failed) firstError = err;
      failed = true;
    }
  }
  if (failed) throw firstError;
  return results;
}
