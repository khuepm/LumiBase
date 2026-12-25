import type { Context, MiddlewareHandler } from 'hono';
import { tenantStateDenialBody } from '@lumibase/contracts/platform';
import type { AppEnv } from '../env';
import { isPlatformSeamRegistered } from '../platform/registry';
import {
  modeAllowsApiRequest,
  modeAllowsPublic,
  organizationTenantState,
  tenantStateFor,
  type PublicSurfaceKind,
} from '../platform/tenant-state';
import { isMcpPath } from '../services/organization-access';
import { siteExists } from '../services/domains/site-exists-cache';
import { isValidSiteId } from '../services/identifier-guard';
import { tenantNotFound } from './tenant-exists';

type AppContext = Context<AppEnv>;

/**
 * Whether this request's caller has been established as someone the site may
 * explain itself to: an authenticated, non-anonymous principal that
 * `withSiteMembership` let through. Only such a caller is told the mode and
 * the guard's `reasonCode`.
 */
function isEstablishedCaller(c: AppContext): boolean {
  const auth = c.get('auth');
  return Boolean(auth && auth.type !== 'anonymous');
}

/**
 * Tenant state check on the authenticated `/api/v1` chain.
 *
 * With no guard registered this is a pass-through: no tenant lookup, no cache
 * read. With one registered, the guard is asked once per request, directly
 * after `withSiteMembership` — so only a real site is ever put to it, and the
 * caller is known — and before `withRateLimit`, so a refused request costs no
 * rate limit counter and no audit row.
 *
 *  - `read_only`: safe methods are served; anything else is `403
 *    TENANT_READ_ONLY`. Sign-in, the caller's own account (`/me`), data
 *    export and the realtime ticket routes keep working.
 *  - `suspended`: `403 TENANT_SUSPENDED`, except sign-in and data export.
 *
 * The mode and the guard's `reasonCode` are told only to an established caller
 * (a member, or an API key bound to the site). Anyone else — anonymous, or on
 * a path that authenticates inside its own router — gets a suspended site as
 * `404 TENANT_NOT_FOUND`, exactly like a site that does not exist, and a
 * `read_only` refusal without the `reasonCode`. A caller with a bad or foreign
 * credential never gets this far: `withAuth` and `withSiteMembership` answer it
 * the same way whatever the mode.
 *
 * The same response on REST, GraphQL and MCP, because all three sit behind this
 * one mount. A guard that throws is logged and the request proceeds (see
 * `tenantStateFor`). Organization MCP with an organization key and no site is
 * asked about the key's organization; `/orgs/*` is checked by the organization
 * access guard once it has verified the organization (`organizationTenantStateRefusal`).
 */
export function withTenantState(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (!isPlatformSeamRegistered('tenantState')) return next();
    if (!c.get('siteId')) {
      if (!isOrganizationMcp(c)) return next();
      const refusal = await organizationTenantStateRefusal(c);
      return refusal ?? next();
    }

    const state = await tenantStateFor(c);
    if (state.mode === 'active' || modeAllowsApiRequest(state.mode, c.req.method, c.req.path)) return next();
    if (isEstablishedCaller(c)) {
      return c.json(tenantStateDenialBody({ mode: state.mode, reasonCode: state.reasonCode }), 403);
    }
    if (state.mode === 'suspended') return tenantNotFound(c);
    return c.json(tenantStateDenialBody({ mode: state.mode }), 403);
  };
}

function isOrganizationMcp(c: AppContext): boolean {
  const apiKey = c.get('auth')?.apiKey;
  return isMcpPath(c.req.path) && apiKey?.scope === 'organization' && typeof apiKey.organizationId === 'string';
}

/**
 * The refusal for an organization-plane request whose organization the guard
 * restricts, or `null` when it is served. Called once the organization is
 * verified — by the organization access guard on `/orgs/:orgId/*`, and for an
 * organization key on MCP — so the caller is a member and is told the mode.
 * The same method rule as a site: `read_only` serves safe methods only.
 */
export async function organizationTenantStateRefusal(c: AppContext): Promise<Response | null> {
  if (!isPlatformSeamRegistered('tenantState')) return null;
  const state = await tenantStateFor(c, null);
  if (state.mode === 'active' || modeAllowsApiRequest(state.mode, c.req.method, c.req.path)) return null;
  return c.json(tenantStateDenialBody({ mode: state.mode, reasonCode: state.reasonCode }), 403);
}

/**
 * The refusal for an `org:*` MCP tool call whose target organization the
 * guard restricts, or `null`. `withTenantState()` only sees the request's
 * site; the tool names its organization in the body (or through the
 * organization key), and that can be another organization than the site's.
 * Called once the caller's role in that organization is verified, so the
 * caller is told the mode. The same method rule as the organization plane.
 */
export async function organizationToolTenantRefusal(c: AppContext, organizationId: string): Promise<Response | null> {
  if (!isPlatformSeamRegistered('tenantState')) return null;
  const state = await organizationTenantState(c, organizationId);
  if (state.mode === 'active' || modeAllowsApiRequest(state.mode, c.req.method, c.req.path)) return null;
  return c.json(tenantStateDenialBody({ mode: state.mode, reasonCode: state.reasonCode }), 403);
}

/**
 * Tenant state check on a public (pre-auth) surface that carries its site in
 * the URL — delivery, beacons, inbound webhooks, the chat agent.
 *
 * A suspended site must not be told apart from one that does not exist, so
 * with a guard registered both are answered here, by the same statement: `404
 * TENANT_NOT_FOUND`. (Left to the routes, an unknown site gets a different
 * body per route, and a suspended one could be recognised by not matching it.)
 * `read_only` serves `read` and `maintain` surfaces and refuses `write` ones
 * with `403 TENANT_READ_ONLY`, without the guard's `reasonCode`: the caller is
 * not authenticated. With no guard registered this is a pass-through and the
 * routes answer as they always have.
 *
 * @param resolveSiteId where the site is on this mount; a path it cannot be
 *   read from, or a malformed id, is the route handler's to reject.
 */
export function withPublicTenantState(
  resolveSiteId: (c: AppContext) => string | null | undefined,
  kind: PublicSurfaceKind | ((c: AppContext) => PublicSurfaceKind),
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
    if (!known) return tenantNotFound(c);
    const { mode } = await tenantStateFor(c, siteId);
    if (modeAllowsPublic(mode, typeof kind === 'function' ? kind(c) : kind)) return next();
    if (mode === 'suspended') return tenantNotFound(c);
    return c.json(tenantStateDenialBody({ mode: 'read_only' }), 403);
  };
}

/** {@link withPublicTenantState} for public delivery: a `read` surface. */
export function withDeliveryTenantState(
  resolveSiteId: (c: AppContext) => string | null | undefined,
): MiddlewareHandler<AppEnv> {
  return withPublicTenantState(resolveSiteId, 'read');
}

/**
 * Whether a public route may serve `siteId`, for a route that only learns the
 * site inside its handler (a share token, a signed video payload). `false`
 * means: answer exactly as if the site — or the token — did not exist. Never
 * rejects; with no guard registered it answers `true` without a lookup.
 */
export async function publicSiteServed(c: AppContext, siteId: string, kind: PublicSurfaceKind): Promise<boolean> {
  if (!isPlatformSeamRegistered('tenantState')) return true;
  return modeAllowsPublic((await tenantStateFor(c, siteId)).mode, kind);
}

/**
 * The refusal for a signed byte upload (`PUT /files/upload/:key`) to a site
 * whose mode refuses writes, or `null`. The path is exempt from `withTenant`,
 * so the site comes from the verified upload token; its holder was a member
 * when it was minted and is told the mode.
 */
export async function signedUploadTenantRefusal(c: AppContext, siteId: string): Promise<Response | null> {
  if (!isPlatformSeamRegistered('tenantState')) return null;
  const state = await tenantStateFor(c, siteId);
  if (state.mode === 'active' || modeAllowsApiRequest(state.mode, c.req.method, c.req.path)) return null;
  return c.json(tenantStateDenialBody({ mode: state.mode, reasonCode: state.reasonCode }), 403);
}

/**
 * The kind of a public surface that both serves and receives — ActivityPub
 * actors and outboxes are read with `GET`, the inbox takes `POST`. Safe
 * methods are `read`; anything else changes the site (`write`).
 */
export function readOrWriteByMethod(c: AppContext): PublicSurfaceKind {
  const method = c.req.method.toUpperCase();
  return method === 'GET' || method === 'HEAD' || method === 'OPTIONS' ? 'read' : 'write';
}

/** The site `withTenant` resolved from the host, for {@link withPublicTenantState}. */
export function hostSiteId(c: AppContext): string | undefined {
  return c.get('siteId') ?? undefined;
}

/** Reads a path parameter, for {@link withPublicTenantState}. */
export function pathParamSiteId(name: string): (c: AppContext) => string | undefined {
  return (c) => c.req.param(name);
}
