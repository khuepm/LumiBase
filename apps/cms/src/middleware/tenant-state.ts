import type { Context, MiddlewareHandler } from 'hono';
import { tenantStateDenialBody } from '@lumibase/contracts/platform';
import type { AppEnv } from '../env';
import { isPlatformSeamRegistered } from '../platform/registry';
import { modeAllowsApiRequest, modeAllowsDelivery, tenantStateFor } from '../platform/tenant-state';
import { siteExists } from '../services/domains/site-exists-cache';
import { isValidSiteId } from '../services/identifier-guard';
import { tenantNotFound } from './tenant-exists';

type AppContext = Context<AppEnv>;

/**
 * Tenant state check on the authenticated `/api/v1` chain.
 *
 * With no guard registered this is a pass-through: no tenant lookup, no cache
 * read. With one registered, the guard is asked once per request, directly
 * after `withTenantExists` — so only a real site is ever put to it — and
 * before `withAuth`, so a refused request costs no credential work, no rate
 * limit counter and no audit row.
 *
 *  - `read_only`: safe methods are served; anything else is `403
 *    TENANT_READ_ONLY`. Sign-in, the caller's own account (`/me`) and data
 *    export keep working.
 *  - `suspended`: `403 TENANT_SUSPENDED`, except sign-in and data export.
 *
 * The same response on REST, GraphQL and MCP, because all three sit behind this
 * one mount. A guard that throws is logged and the request proceeds (see
 * `tenantStateFor`). A request with no site passes through.
 */
export function withTenantState(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (!isPlatformSeamRegistered('tenantState')) return next();
    if (!c.get('siteId')) return next();

    const state = await tenantStateFor(c);
    if (state.mode === 'active' || modeAllowsApiRequest(state.mode, c.req.method, c.req.path)) return next();
    return c.json(tenantStateDenialBody({ mode: state.mode, reasonCode: state.reasonCode }), 403);
  };
}

/**
 * Tenant state check on public delivery, where the site is in the URL.
 *
 * A suspended site must not be told apart from one that does not exist, so
 * with a guard registered both are answered here, by the same statement: `404
 * TENANT_NOT_FOUND`. (Left to the routes, an unknown site gets a different
 * body per route, and a suspended one could be recognised by not matching it.)
 * `read_only` is served unchanged. With no guard registered this is a
 * pass-through and the routes answer as they always have.
 *
 * @param resolveSiteId where the site is on this mount; a path it cannot be
 *   read from, or a malformed id, is the route handler's to reject.
 */
export function withDeliveryTenantState(
  resolveSiteId: (c: AppContext) => string | null | undefined,
): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (!isPlatformSeamRegistered('tenantState')) return next();

    let siteId: string | null = null;
    try {
      siteId = resolveSiteId(c) ?? null;
    } catch {
      siteId = null;
    }
    const db = c.get('db');
    if (!siteId || !isValidSiteId(siteId) || !db) return next();

    let known: boolean;
    try {
      known = await siteExists(db, c.get('runtime')?.cache, siteId);
    } catch {
      // Existence could not be established: leave the request to the route.
      return next();
    }
    if (known && modeAllowsDelivery((await tenantStateFor(c, siteId)).mode)) return next();
    return tenantNotFound(c);
  };
}
