import type { Context } from 'hono';
import {
  DATABASE_UNAVAILABLE,
  isDatabaseResolution,
  type DatabaseResolution,
} from '@lumibase/contracts/platform';
import type { AppEnv } from '../env';
import { isPlatformSeamRegistered, platform } from '../platform/registry';
import type { CmsSeamContext } from '../platform/types';

/**
 * Per-site database routing (#1110): asks the `database` platform seam which
 * database serves a site, and remembers the answer for the current request.
 *
 * This module only decides; it never builds a client. Request dbs are still
 * built in `./db`, background dbs in `../platform/database` (tripwire T2 in
 * `__tests__/rls-scope.wiring.test.ts`).
 *
 * FAIL CLOSED. Unlike the other platform seams, a resolver that throws,
 * rejects or answers with a malformed value makes the site unavailable
 * (`DatabaseUnavailableError`, 503). There is no fallback to the default
 * database anywhere in this file or its callers: a site's statements on a
 * database that is not the site's would be a cross-tenant fault.
 *
 * With nothing registered, every function here returns before doing any work.
 */

type AppContext = Context<AppEnv>;

export class DatabaseUnavailableError extends Error {
  readonly code = DATABASE_UNAVAILABLE;
  readonly status = 503;
  constructor(message = 'The database for this site is unavailable.') {
    super(message);
    this.name = 'DatabaseUnavailableError';
  }
}

/** Same check by shape, for an error that crossed a module-copy boundary. */
export function isDatabaseUnavailableError(err: unknown): err is DatabaseUnavailableError {
  return (
    err instanceof DatabaseUnavailableError ||
    (err instanceof Error && (err as { code?: unknown }).code === DATABASE_UNAVAILABLE)
  );
}

/**
 * What may be logged about a resolver failure: the error name, and its message
 * with any URL credentials removed. A resolver deals in connection strings, so
 * neither the stack nor the raw message is safe to print.
 */
function describeResolverError(err: unknown): { name: string; message: string } {
  const name = err instanceof Error ? err.name : typeof err;
  const raw = err instanceof Error ? err.message : '';
  return { name, message: raw.replace(/\/\/[^/\s@]*@/g, '//<redacted>@').slice(0, 300) };
}

/** Body of the 503. Says nothing about which database or why. */
export function databaseUnavailableBody() {
  return {
    errors: [{ code: DATABASE_UNAVAILABLE, message: 'The database for this site is unavailable. Please retry.' }],
  };
}

/** Whether the deployment entry registered a database resolver. */
export function databaseRoutingEnabled(): boolean {
  return isPlatformSeamRegistered('database');
}

/**
 * Ask the resolver about one site. Rejects with `DatabaseUnavailableError` on
 * any failure; callers must let that propagate (or answer 503), never catch it
 * and continue on another database.
 *
 * `organizationId` is `null` by contract: finding it is a query, and no query
 * may run before the database is chosen.
 */
export async function resolveDatabase(ctx: CmsSeamContext, siteId: string): Promise<DatabaseResolution> {
  if (typeof siteId !== 'string' || siteId.length === 0) {
    throw new DatabaseUnavailableError('A site id is required to choose a database.');
  }
  let answer: unknown;
  try {
    answer = await platform().database.resolve(ctx, { siteId, organizationId: null });
  } catch (err) {
    console.error('[lumibase-cms] database resolver failed; refusing the site (no fallback)', {
      requestId: ctx.requestId,
      err: describeResolverError(err),
    });
    throw new DatabaseUnavailableError();
  }
  if (!isDatabaseResolution(answer)) {
    console.error('[lumibase-cms] database resolver returned a malformed answer; refusing the site (no fallback)', {
      requestId: ctx.requestId,
    });
    throw new DatabaseUnavailableError();
  }
  return answer;
}

interface Entry {
  promise: Promise<DatabaseResolution>;
  /** Set once the promise fulfils; a rejection leaves it unset. */
  value?: DatabaseResolution;
}

/** Request → site → resolution. Dies with the request context. */
const resolutions = new WeakMap<object, Map<string, Entry>>();

/**
 * The database for `siteId` in this request; the resolver runs at most once
 * per site per request, and a failure is remembered for the rest of it.
 * Only call when `databaseRoutingEnabled()`.
 */
export function resolveSiteDatabase(c: AppContext, siteId: string): Promise<DatabaseResolution> {
  let perSite = resolutions.get(c);
  if (!perSite) {
    perSite = new Map();
    resolutions.set(c, perSite);
  }
  let entry = perSite.get(siteId);
  if (!entry) {
    const created: Entry = {
      promise: resolveDatabase({ runtime: c.get('runtime'), requestId: c.get('requestId') ?? null }, siteId),
    };
    created.promise.then(
      (value) => {
        created.value = value;
      },
      () => undefined,
    );
    perSite.set(siteId, created);
    entry = created;
  }
  return entry.promise;
}

/** The already-resolved database for `siteId`, or `undefined` if not resolved (or failed). */
export function resolvedSiteDatabase(c: AppContext, siteId: string): DatabaseResolution | undefined {
  return resolutions.get(c)?.get(siteId)?.value;
}

/**
 * Resolve the database of a site that `withTenant` did not announce (delivery,
 * webhooks and other routes that carry the site in the URL or a token), so the
 * synchronous `scopedDbFor(c, siteId)` that follows can use it.
 *
 * No-op without a registered resolver. Rejects with `DatabaseUnavailableError`
 * (answered as 503 by the app error handler) when the resolver fails.
 */
export async function prepareSiteDatabase(c: AppContext, siteId: string | null | undefined): Promise<void> {
  if (!databaseRoutingEnabled() || !siteId) return;
  await resolveSiteDatabase(c, siteId);
}

/**
 * The 503 for a site whose database could not be chosen.
 *
 * Marks the request as already captured: the operator error capture would
 * otherwise write its row for this 5xx on the default database, and a refused
 * request must issue no statement there at all. The failure is on the console
 * (`resolveDatabase`) with the request id.
 */
export function databaseUnavailableResponse(c: AppContext): Response {
  c.set('opsErrorCaptured', true);
  return c.json(databaseUnavailableBody(), 503);
}
