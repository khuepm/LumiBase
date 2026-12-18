/**
 * Platform extension points — contracts.
 *
 * An operator can supply their own policy implementations to the CMS without
 * patching route handlers: a deployment entry registers them once, before the
 * first request, and the CMS consults them at fixed points on the request path.
 * This module holds only the shapes both sides agree on. The registry, the
 * built-in defaults and the call sites live in `apps/cms/src/platform/`.
 *
 * Two rules every implementation can rely on:
 *
 *  - Nothing registered means nothing changes. Each seam has a built-in default
 *    that is a no-op; for entitlements that default is "unlimited", for the
 *    tenant state it is "active", for the feature gate it is "no additional
 *    features".
 *  - The CMS never turns an implementation failure into a refusal. A seam that
 *    throws is logged and the request proceeds as if the default had answered.
 *    An implementation that wants to refuse while its own backing store is
 *    unavailable returns that refusal itself. Auth hooks are the exception:
 *    each declares whether its own failure refuses (`./auth-hooks`).
 *
 * Pure types: this package stays free of runtime dependencies, so the runtime
 * handle is a type parameter that the CMS pins to its own `RuntimeContext`.
 */

/** The tenant a seam call is about. */
export interface TenantRef {
  /** `null` on organization-plane routes, which carry no site. */
  siteId: string | null;
  /**
   * Organization that owns the site, resolved by the CMS through a cached
   * lookup. `null` when it could not be determined (unknown site, lookup
   * failure, or a route with neither a site nor an organization principal).
   */
  organizationId: string | null;
}

/** What every seam receives alongside its own arguments. */
export interface SeamContext<TRuntime = unknown> {
  /** Runtime adapters (cache, queue, …). Never a platform binding directly. */
  runtime: TRuntime;
  /** Correlation id of the current request; `null` in cron and queue consumers. */
  requestId: string | null;
}

// ─── Entitlements ─────────────────────────────────────────────────────────────

/** A numeric ceiling, or no ceiling at all. */
export type LimitValue = number | 'unlimited';

/** The limits that apply to one organization at one point in time. */
export interface EntitlementSnapshot {
  organizationId: string | null;
  /**
   * Open, namespaced keys chosen by the implementation, e.g. `sites`,
   * `seats`, `storage.bytes`. A key the implementation does not list is
   * unlimited — read with {@link limitFor} rather than indexing directly.
   */
  limits: Readonly<Record<string, LimitValue>>;
  /** Epoch milliseconds at which the snapshot was produced. */
  resolvedAt: number;
}

/** The surface a request arrived on. */
export type EntitlementSurface = 'rest' | 'graphql' | 'mcp' | 'delivery' | 'agent' | 'system';

export interface AuthorizeRequest {
  tenant: TenantRef;
  /** Open, namespaced key naming what is about to be consumed. */
  dimension: string;
  /** How much is about to be consumed. Defaults to 1. */
  amount?: number;
  surface: EntitlementSurface;
  /**
   * Count dimensions only ({@link COUNT_DIMENSIONS}): what the organization
   * holds right now, counted by the CMS while it holds the lock that
   * serialises this dimension for the organization. A resolver compares
   * `current + amount` with its limit. Absent on request dimensions.
   */
  current?: number;
}

/**
 * Allowed, but close to the limit: the soft-limit signal. The threshold is the
 * resolver's to choose; the CMS only relays the warning (response header
 * {@link ENTITLEMENT_WARNING_HEADER}) and never refuses because of it.
 */
export interface EntitlementWarning {
  code: string;
  dimension: string;
  limit?: number;
  current?: number;
}

export interface EntitlementDenial {
  allowed: false;
  code: 'LIMIT_EXCEEDED';
  dimension: string;
  limit: number;
  /** `false` tells clients and agents not to retry. */
  retryable: boolean;
  /** Optional help link supplied by the implementation; the CMS never invents one. */
  helpUrl?: string;
  /** Count dimensions: what the organization holds, as the resolver saw it. */
  current?: number;
  /** Optional upgrade link supplied by the implementation; the CMS never invents one. */
  upgradeUrl?: string;
}

export type AuthorizeDecision =
  | { allowed: true; warning?: EntitlementWarning }
  | EntitlementDenial;

export interface EntitlementResolver<TRuntime = unknown> {
  /** The limits in force for an organization (`null`: no organization known). */
  resolve(ctx: SeamContext<TRuntime>, organizationId: string | null): Promise<EntitlementSnapshot>;
  /** Whether one concrete action may proceed. */
  authorize(ctx: SeamContext<TRuntime>, req: AuthorizeRequest): Promise<AuthorizeDecision>;
}

/** Dimension names the CMS itself passes to `authorize`. */
export const ENTITLEMENT_DIMENSIONS = {
  /** One request on the authenticated API (REST, GraphQL, MCP). */
  apiRequests: 'api.requests',
  /** One request on the public delivery API. */
  deliveryRequests: 'delivery.requests',
  /**
   * LumiBase Identity: asked once before a site is given its own identity
   * pool (an "auth project"). A limit of 0 refuses; any other value allows.
   * No sign-in path asks, so losing it never signs end users out.
   */
  identityEnabled: 'identity.enabled',
  /** Count: sites in the organization. Asked before a site is created. */
  sites: 'sites',
  /** Count: members of the organization. Asked before a new member is added. */
  seats: 'seats',
  /** Count: hostnames (custom domains and free subdomains) of the organization's sites. */
  hostnames: 'hostnames',
  /**
   * Count, in bytes: stored files of the organization's sites plus uploads in
   * progress. `amount` is the size of the upload being accepted.
   */
  storageBytes: 'storage.bytes',
  /** Count: agent runs of the organization's sites that have not finished. */
  agentRuns: 'agent.runs',
} as const;

/**
 * Dimensions the CMS counts itself and refuses with `403` (request dimensions
 * refuse with `429`). For these, `authorize` receives `current`.
 */
export const COUNT_DIMENSIONS: ReadonlySet<string> = new Set([
  ENTITLEMENT_DIMENSIONS.sites,
  ENTITLEMENT_DIMENSIONS.seats,
  ENTITLEMENT_DIMENSIONS.hostnames,
  ENTITLEMENT_DIMENSIONS.storageBytes,
  ENTITLEMENT_DIMENSIONS.agentRuns,
]);

/**
 * Response header carrying soft-limit warnings, one entry per warning:
 * `<dimension>; code=<code>[; limit=<n>][; current=<n>]`, comma-separated.
 */
export const ENTITLEMENT_WARNING_HEADER = 'X-Lumi-Entitlement-Warning';

const WARNING_TOKEN = /^[A-Za-z0-9_.:-]{1,64}$/;

/**
 * The header value for `warnings`, or `null` when none can be sent. Codes and
 * dimensions outside `[A-Za-z0-9_.:-]{1,64}` are dropped so a resolver cannot
 * inject header syntax.
 */
export function entitlementWarningHeader(warnings: readonly EntitlementWarning[]): string | null {
  const entries = warnings
    .filter((w) => WARNING_TOKEN.test(w.dimension) && WARNING_TOKEN.test(w.code))
    .map((w) => [
      w.dimension,
      `code=${w.code}`,
      ...(Number.isFinite(w.limit) ? [`limit=${w.limit}`] : []),
      ...(Number.isFinite(w.current) ? [`current=${w.current}`] : []),
    ].join('; '));
  return entries.length > 0 ? entries.join(', ') : null;
}

/** The limit for `dimension`; a key the snapshot does not carry is unlimited. */
export function limitFor(snapshot: EntitlementSnapshot, dimension: string): LimitValue {
  return Object.hasOwn(snapshot.limits, dimension) ? snapshot.limits[dimension]! : 'unlimited';
}

/** Error body of a refusal, identical on every surface. */
export interface EntitlementDenialBody {
  errors: [
    {
      code: 'LIMIT_EXCEEDED';
      dimension: string;
      limit: number;
      retryable: boolean;
      helpUrl?: string;
      current?: number;
      upgradeUrl?: string;
    },
  ];
}

export function entitlementDenialBody(denial: EntitlementDenial): EntitlementDenialBody {
  return {
    errors: [
      {
        code: denial.code,
        dimension: denial.dimension,
        limit: denial.limit,
        retryable: denial.retryable,
        ...(denial.helpUrl === undefined ? {} : { helpUrl: denial.helpUrl }),
        ...(typeof denial.current === 'number' && Number.isFinite(denial.current) ? { current: denial.current } : {}),
        ...(denial.upgradeUrl === undefined ? {} : { upgradeUrl: denial.upgradeUrl }),
      },
    ],
  };
}

// ─── Usage ────────────────────────────────────────────────────────────────────

export * from './usage';

// ─── External-action tools ────────────────────────────────────────────────────

export * from './external-actions';

// Governed retrieval and AI provider resolution (ADR-016).
export * from './ai-provider';

// Auth hooks and auth events.
export * from './auth-hooks';

// ─── Database resolver ────────────────────────────────────────────────────────
// The one seam that fails closed instead of falling back: see `./database`.

export * from './database';
// ─── Tenant state ─────────────────────────────────────────────────────────────

export * from './tenant-state';

// ─── Feature gate ─────────────────────────────────────────────────────────────

export * from './features';

// ─── Identity service ─────────────────────────────────────────────────────────
// Inward-facing: a host calls it (`@lumibase/cms/identity`); see `./identity`.

export * from './identity';
