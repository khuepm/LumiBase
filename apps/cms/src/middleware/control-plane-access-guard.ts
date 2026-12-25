import { approvalDeciderFromAuth } from '../services/governed-capabilities';
import { resolveSiteAdminAccess } from '../services/site-admin-access';
import { admitsAgentScopedRequest } from '../services/agent-scoped-credential';
import type { MiddlewareHandler } from 'hono';
import type { AppEnv, AuthPrincipal } from '../env';
import { isFrontendAudience } from '../services/auth/token-audience';
import type { PermissionBundle } from '../services/permission-service';
import { auditSecurityGuardDenied } from './security-audit';

// /api/v1/orgs uses its own organization guard; NEVER add it to this site list.
export const CONTROL_PLANE_PATHS = [
  '/api/v1/access',
  '/api/v1/api-keys',
  '/api/v1/admin',
  '/api/v1/agent',
  // Jev metadata automation (J11, #518): templates, live/shadow action history,
  // revert and shadow metrics. Admin-only; the router also gates each route.
  '/api/v1/ai/automation',
  '/api/v1/cdc',
  '/api/v1/domains',
  // Content Environments (#853): fork a site, promote schema/content back.
  '/api/v1/environments',
  '/api/v1/flows',
  // Git integration: manage repo connections, OAuth, and GitOps sync (creates
  // agent goals) — admin-only. The PUBLIC webhook + OAuth-callback routes are
  // mounted on the top-level app BEFORE the `api` sub-app, so they never reach
  // this guard; only the authenticated management surface is gated here.
  '/api/v1/integrations/git',
  // Locale generator (#714): spends MT budget and queues content changes.
  '/api/v1/locale-generation',
  '/api/v1/materialize',
  // Live OpenAPI switch (#745). `/api/v1/openapi.json` is not under this
  // prefix, so the document itself is governed by its own config gate.
  '/api/v1/openapi',
  '/api/v1/permissions',
  '/api/v1/policies',
  '/api/v1/roles',
  '/api/v1/settings',
  // Site doctor: the health of the site and its deployment; the router also requires a site admin.
  '/api/v1/site-doctor',
  // Feature catalog: switches and config of every feature; the router also requires a site admin.
  '/api/v1/system/feature-catalog',
  // In-app upgrade (#898); the router also requires the bootstrap admin.
  '/api/v1/system/upgrade',
  '/api/v1/teams',
  '/api/v1/users',
  '/api/v1/utils/cache',
] as const;

/**
 * Guard system administration and access-management routes. Generated feature
 * code can add new app surfaces later, but control-plane APIs remain behind an
 * admin principal even if a route forgets to perform its own role check.
 */
export const withControlPlaneAccessGuard = (): MiddlewareHandler<AppEnv> => async (c, next) => {
  if (!isControlPlanePath(c.req.path)) return next();

  const auth = c.get('auth');
  if (isAdminPrincipal(auth)) return next();
  if (hasSiteAdminAccess(auth, c.get('access'))) return next();
  if ((auth?.apiKey?.scope === 'organization' || auth?.userId) && (await resolveSiteAdminAccess(c)).allowed) return next();
  if (await admitsAgentScopedRequest(c)) return next();
  if (auth && isSelfIntrospection(c.req.method, c.req.path)) return next();
  // A person acting for themselves: no API key, OAuth client, frontend session
  // or impersonation, any of which an agent could be holding.
  if (approvalDeciderFromAuth(auth).kind === 'human' && isRequesterQuestionRoute(c.req.method, c.req.path)) return next();

  await auditSecurityGuardDenied(c, 'control_plane_access_denied', {
    path: c.req.path,
    method: c.req.method,
    reason: 'non_admin_control_plane_route',
    roles: auth?.roles ?? [],
    principalType: auth?.type ?? 'user',
  });

  return c.json(
    {
      errors: [
        {
          code: 'CONTROL_PLANE_FORBIDDEN',
          message: 'System administration endpoints require an admin principal.',
        },
      ],
    },
    403,
  );
};

/**
 * `prefixes` exists only so tripwire tests can run this exact matcher against
 * a scratch list (decision-governance.wiring.test.ts); the guard always uses
 * the default.
 */
export function isControlPlanePath(path: string, prefixes: readonly string[] = CONTROL_PLANE_PATHS): boolean {
  return prefixes.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
}

/**
 * `GET /permissions/me` returns the caller's OWN compiled permission bundle —
 * reading it grants nothing. It sits under the control-plane `/permissions`
 * prefix only by URL, and Studio needs it for every signed-in user to decide
 * what to render. Behind the admin backstop every non-bootstrap user got 403,
 * and Studio showed "You do not have read permission" on collections their
 * role could read (RC.3 acceptance, B100). Everything else under
 * `/permissions` (e.g. `POST /check`) stays admin-only.
 */
export function isSelfIntrospection(method: string, path: string): boolean {
  return method === 'GET' && (path === '/api/v1/permissions/me' || path === '/api/v1/permissions/me/');
}

/**
 * The two routes on which the person who started a run reads and answers a
 * question it asked them (B207). Being let through grants nothing: both handlers
 * check that the caller is that person (`questionAnswerer` in `routes/agent.ts`).
 */
export function isRequesterQuestionRoute(method: string, path: string): boolean {
  return (
    (method === 'GET' && /^\/api\/v1\/agent\/questions\/[^/]+\/?$/.test(path)) ||
    (method === 'POST' && /^\/api\/v1\/agent\/questions\/[^/]+\/answer\/?$/.test(path))
  );
}

/**
 * A signed-in USER whose role grants admin access in the active site.
 *
 * `isAdminPrincipal` matches role *names*, but an invited user carries its
 * role *id* (`roles: ['<nanoid>']`), so a user holding the Administrator role
 * was refused by every control-plane route while the inner `requireSiteAdmin`
 * — which reads the same permission bundle — would have admitted it (B101).
 * The bundle is the one `withSiteMembership` resolved for this site before the
 * guard runs; nothing is resolved here.
 *
 * Deliberately narrow: API keys, anonymous principals and `frontend`-audience
 * (subscriber) sessions never qualify, whatever their role says. Widening
 * control-plane access for API keys is a separate decision (#472).
 */
export function hasSiteAdminAccess(
  auth: AuthPrincipal | undefined,
  access: PermissionBundle | undefined,
): boolean {
  if (!auth?.userId || auth.apiKeyId || auth.type === 'anonymous') return false;
  if (isFrontendAudience(auth.raw?.aud)) return false;
  return access?.admin === true;
}

export function isAdminPrincipal(auth: AuthPrincipal | undefined): boolean {
  if (!auth) return false;
  if (auth.raw?.dev === true && auth.roles?.includes('admin')) return true;
  return auth.roles?.some((role) => role === 'admin' || role === 'administrator') ?? false;
}
