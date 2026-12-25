import { systemDbFor } from '../middleware/db';
import { isImpersonated } from '../middleware/impersonation-guard';
import type { Context } from 'hono';
import type { AppEnv } from '../env';
import type { MagicContext } from './permission-dsl';
import type { ApprovalDecider } from './external-action-audit';
import {
  EffectiveCapabilityService,
  callerClassFromAuth,
  limitToDataPlane,
  principalRefFromAuth,
  type AuthenticatedPrincipalRef,
  type PrincipalCallerClass,
  type CapabilityDenialCode,
  type EffectiveCapabilityServiceDeps,
} from './effective-capability-service';

/**
 * ONE place every transport resolves agent-tool capabilities (#472).
 *
 * The problem this closes: `withAuth` puts a **role id** in `auth.roles` for a
 * normal user (`role_7fK…`), `[]` for an API key, and the literal string
 * `'admin'` only for a bootstrap or dev principal
 * (`middleware/auth.ts:267-273`, `:384-390`, `:509-515`). Every transport then
 * passed that array straight into `harness.execute(..., auth.roles ?? [])`,
 * where `checkCapabilities` compares it by exact string against requirements
 * like `items:write`. A role id can never match one, so the harness was
 * admin-or-nothing: a site admin holding a real `adminAccess` role — not the
 * bootstrap user — was denied, and an API key was denied everything.
 *
 * Meanwhile REST authorizes through `PermissionService.canAccess()` against the
 * policy DSL. Two transports, two unrelated authorization models. This resolver
 * makes the harness read the same model REST does.
 *
 * What it does NOT do: replace row/field enforcement. Capabilities are the
 * coarse gate; `ItemService` built from `itemServiceForRequest(c)` still applies
 * row rules and field masks. Both layers stay.
 */

export type GovernedCapabilityCode = CapabilityDenialCode | 'PRINCIPAL_UNRESOLVED';

export interface GovernedCapabilityResolution {
  allowed: boolean;
  /** Coarse harness capabilities derived from the live RBAC bundle. */
  capabilities: string[];
  /** Whether this principal may pass a control-plane admin backstop. */
  controlPlaneAdmin: boolean;
  /**
   * What kind of credential the caller presented (#562). Set only here, from
   * trusted auth middleware (request path) and the stored API key row (both
   * paths). Entry points pass it on unchanged; `authorizeDecision` refuses any
   * value other than `standard`.
   */
  callerClass: PrincipalCallerClass;
  /**
   * Principal-bound context for building a request-equivalent `ItemService` off
   * the request path.
   *
   * Capabilities are the coarse gate; row rules and field masks live in
   * `ItemService` and only apply when it is given a `permissionCtx`. A worker
   * that resolved capabilities but built `ItemService` without this would pass
   * the coarse check and then write with system privileges — the gap is silent,
   * because the capability set looks correct. Present only when `allowed`.
   */
  permissionContext?: MagicContext;
  /** Present when `allowed` is false. */
  code?: GovernedCapabilityCode;
  message?: string;
}

const UNRESOLVED: GovernedCapabilityResolution = {
  allowed: false,
  capabilities: [],
  controlPlaneAdmin: false,
  callerClass: 'standard',
  code: 'PRINCIPAL_UNRESOLVED',
  message: 'The request has no principal that capabilities can be resolved for.',
};

function environmentOf(c: Context<AppEnv>): string | undefined {
  const fromBinding = (c.env as { LUMIBASE_ENV?: string } | undefined)?.LUMIBASE_ENV;
  return fromBinding ?? process.env.LUMIBASE_ENV ?? process.env.NODE_ENV;
}

/**
 * Header snapshot for policy guards (`$HEADERS.*` magic vars, IP/time rules).
 * Only what the DSL can read — not the whole request.
 */
function headerSnapshot(c: Context<AppEnv>): Record<string, string> {
  try {
    return Object.fromEntries(
      Object.entries(c.req.header()).map(([key, value]) => [key.toLowerCase(), String(value)]),
    );
  } catch {
    return {};
  }
}

/** Builds the resolver bound to the current request's tenant and runtime. */
export function effectiveCapabilityServiceForRequest(c: Context<AppEnv>): EffectiveCapabilityService {
  const deps: EffectiveCapabilityServiceDeps = {
    db: c.get('db'),
    authorizationDb: c.get('db') ? systemDbFor(c) : undefined,
    siteId: c.get('siteId'),
    headers: headerSnapshot(c),
    ip: c.get('ip') ?? null,
  };
  const cache = c.get('runtime')?.cache;
  if (cache) deps.cache = cache;
  const environment = environmentOf(c);
  if (environment !== undefined) deps.environment = environment;
  return new EffectiveCapabilityService(deps);
}

/**
 * Resolves capabilities for the authenticated principal on this request.
 *
 * Fail-closed: a request whose principal cannot be identified (anonymous, or an
 * incomplete auth shape) resolves to no capabilities rather than falling back to
 * `auth.roles`. Falling back would reintroduce the exact model this replaces.
 */
export async function resolveRequestCapabilities(
  c: Context<AppEnv>,
): Promise<GovernedCapabilityResolution> {
  const auth = c.get('auth');
  // The request knows facts a persisted ref does not (session audience). Both
  // sources must say `standard` for the caller to be `standard` (#562).
  const authClass = callerClassFromAuth(auth);
  const principal = principalRefFromAuth(auth, c.get('siteId'));
  if (!principal) return authClass === 'standard' ? UNRESOLVED : { ...UNRESOLVED, callerClass: authClass };
  const resolution = await resolvePrincipalCapabilities(effectiveCapabilityServiceForRequest(c), principal);
  if (authClass === 'standard') return resolution;
  // A subscriber login never reaches administration over REST, whatever role
  // the account holds. The audience is known only here, not on the stored ref.
  if (authClass === 'frontend_session') {
    return {
      ...resolution,
      callerClass: authClass,
      controlPlaneAdmin: false,
      capabilities: limitToDataPlane(resolution.capabilities),
    };
  }
  return { ...resolution, callerClass: authClass };
}

/**
 * Fail-closed denial used when resolution itself cannot complete.
 *
 * Resolution reads the database. If that read throws, the caller must not get an
 * exception that turns an authorization question into a 500 — and must certainly
 * not fall back to a permissive default. It gets "no capabilities", which the
 * harness then denies.
 */
const RESOLUTION_FAILED: GovernedCapabilityResolution = {
  allowed: false,
  capabilities: [],
  controlPlaneAdmin: false,
  callerClass: 'standard',
  code: 'PRINCIPAL_UNRESOLVED',
  message: 'Capabilities could not be resolved for this principal.',
};

/**
 * Resolves capabilities for a principal reference that was persisted earlier —
 * a queued run, or an approval being resumed.
 *
 * This is why `AuthenticatedPrincipalRef` carries no capabilities: work that was
 * parked or queued re-reads the current grants when it finally acts, so a role
 * change, a revoked API key or a deactivated user takes effect immediately
 * instead of when the snapshot happens to expire.
 */
export async function resolvePrincipalCapabilities(
  service: EffectiveCapabilityService,
  principal: AuthenticatedPrincipalRef,
): Promise<GovernedCapabilityResolution> {
  let resolution;
  try {
    resolution = await service.resolve(principal);
  } catch (error) {
    console.warn('[governed-capabilities] resolution failed; denying', error);
    return RESOLUTION_FAILED;
  }
  if (!resolution.allowed) {
    return {
      allowed: false,
      capabilities: [],
      controlPlaneAdmin: false,
      callerClass: 'standard',
      code: resolution.code,
      message: resolution.message,
    };
  }
  return {
    allowed: true,
    capabilities: resolution.capabilities,
    controlPlaneAdmin: resolution.controlPlaneAdmin,
    callerClass: resolution.callerClass,
    permissionContext: resolution.permissionContext,
  };
}

/**
 * The granted capabilities of a resolution whose caller is `standard`, else
 * null (#743). For entry points that must never act for a browser-held
 * credential (publishable API key, frontend session, organization key)
 * whatever its policies say — deploys, for one. Lives here so the caller class
 * stays read only by the resolvers.
 */
export function standardCallerCapabilities(resolution: GovernedCapabilityResolution): string[] | null {
  if (!resolution.allowed || resolution.callerClass !== 'standard') return null;
  return resolution.capabilities;
}

/**
 * Whether the caller may run a control-plane skill (dangerous, schema-mutating
 * or `delete*`). `adminPrincipal` is the route's own `isAdminPrincipal(auth)`:
 * it matches a role *name*, which says nothing about the session's audience, so
 * a frontend session never qualifies through it.
 */
export function mayActOnControlPlane(resolution: GovernedCapabilityResolution, adminPrincipal: boolean): boolean {
  if (resolution.callerClass === 'frontend_session') return false;
  return resolution.controlPlaneAdmin || adminPrincipal;
}

/** Re-exported so call sites need one import to persist a principal. */
export { callerClassFromAuth, principalRefFromAuth };
export type { AuthenticatedPrincipalRef, PrincipalCallerClass };

/**
 * Wraps the request's principal as approval provenance (#472).
 *
 * Returns null for a request with no identifiable principal, which makes the
 * approval unresolvable and therefore unexecutable — the fail-closed direction.
 * A caller that cannot be identified must not be able to park work that later
 * runs under an admin's rights.
 */
export function approvalRequesterFromAuth(
  auth: Parameters<typeof principalRefFromAuth>[0],
  siteId: string,
): { kind: 'principal'; ref: AuthenticatedPrincipalRef } | null {
  const ref = principalRefFromAuth(auth, siteId);
  return ref ? { kind: 'principal', ref } : null;
}

/**
 * Who is deciding an approval, from trusted auth middleware only.
 *
 * `human` is deliberately narrow: a signed-in staff user and nothing else. An
 * API key is `api_key` whoever holds it; an OAuth access token issued to a
 * connector, a frontend end-user session and an anonymous principal are not
 * human deciders either, because each of them is something an agent can hold
 * or drive. Nor is a session another system asserted for the user
 * (`delegatedBy`) or one acting as somebody else (`act`): the person behind it
 * is not the one it names. A session from a trusted external issuer's JWT is
 * human but marked `viaExternalIssuer`, which `isLocalHumanDecider` refuses.
 * Anything unrecognised resolves to `api_key`, the kind that cannot
 * decide a human-only approval, so the default is refusal.
 */
export function approvalDeciderFromAuth(
  auth: Parameters<typeof principalRefFromAuth>[0],
): ApprovalDecider {
  const human =
    Boolean(auth?.userId) &&
    auth?.type !== 'api_key' &&
    auth?.type !== 'anonymous' &&
    !auth?.apiKeyId &&
    !auth?.apiKey &&
    !auth?.oauth &&
    !auth?.delegatedBy &&
    !isImpersonated(auth) &&
    callerClassFromAuth(auth) === 'standard';
  if (!human) return { kind: 'api_key' };
  return {
    kind: 'human',
    userId: auth!.userId!,
    ...(auth!.externalIssuer ? { viaExternalIssuer: true } : {}),
  };
}

/**
 * A decision names the person who made it (`decided_by` references `users`), so
 * a credential that is nobody, an API key above all, decides nothing.
 */
export function deciderNotAUser(c: Context<AppEnv>): Response {
  return c.json(
    {
      errors: [{
        code: 'HUMAN_APPROVAL_REQUIRED',
        message: 'An approval is decided by a signed-in user. An API key cannot approve or reject one.',
      }],
    },
    403,
  );
}
