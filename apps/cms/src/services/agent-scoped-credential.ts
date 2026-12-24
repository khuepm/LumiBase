import type { Context } from 'hono';
import type { AppEnv, AuthPrincipal } from '../env';
import { isReleaseFlagEnabled } from '../modules/release-flags/middleware';
import type { RunAccess } from './agent-run-read-service';
import { isPublishablePrefix } from './api-key-publishable';
import { resolveRequestCapabilities } from './governed-capabilities';

/**
 * Agent-scoped API keys (#1116): a site API key whose row carries an
 * `agent_scope`. It is the only site key that reaches `/api/v1/agent`, and
 * there only the routes listed here, limited to the goals it submitted.
 *
 * Off by default (`agent-runs.scoped-credentials`). While the flag is off such
 * a key is refused exactly like any other site key.
 */

export const AGENT_SCOPED_CREDENTIALS_FLAG = 'agent-runs.scoped-credentials';

/** Same shape as the `api_keys_agent_scope_shape` check of migration 0096. */
export const AGENT_SCOPE_PATTERN = /^[a-z][a-z0-9_-]{2,47}$/;

/**
 * The agent name a scoped key's runs carry. Autonomy grants and the kill switch
 * are looked up by that name; role names cannot contain `:`, so a key can never
 * run under the level a role has earned.
 */
export const agentNameForScope = (scope: string): string => `ext:${scope}`;

export interface AgentScopedRoute {
  readonly method: 'GET' | 'POST';
  /** Matched against the raw request path, anchored at both ends. */
  readonly pattern: RegExp;
  readonly op: string;
}

/** Everything an agent-scoped key may call under `/api/v1/agent`. Anything absent is refused. */
export const AGENT_SCOPED_ROUTES: readonly AgentScopedRoute[] = [
  { method: 'POST', pattern: /^\/api\/v1\/agent\/goals$/, op: 'goal.submit' },
  { method: 'GET', pattern: /^\/api\/v1\/agent\/goals$/, op: 'goal.list' },
  { method: 'GET', pattern: /^\/api\/v1\/agent\/goals\/[A-Za-z0-9_-]{1,64}$/, op: 'goal.read' },
  { method: 'GET', pattern: /^\/api\/v1\/agent\/runs$/, op: 'run.list' },
  { method: 'GET', pattern: /^\/api\/v1\/agent\/runs\/[A-Za-z0-9_-]{1,64}$/, op: 'run.read' },
  { method: 'GET', pattern: /^\/api\/v1\/agent\/runs\/[A-Za-z0-9_-]{1,64}\/result$/, op: 'run.result' },
  { method: 'POST', pattern: /^\/api\/v1\/agent\/runs\/[A-Za-z0-9_-]{1,64}\/cancel$/, op: 'run.cancel' },
];

/**
 * The other routes of `routes/agent.ts`, each reviewed and closed to
 * agent-scoped keys. Nothing reads this list to decide a request: a route is
 * refused by being absent above. A test requires every route to be in exactly
 * one of the two lists, so adding one means deciding which.
 */
export const AGENT_SCOPE_DENIED_ROUTES: readonly string[] = [
  'GET /roles',
  'POST /roles',
  'PATCH /roles/:name',
  'DELETE /roles/:name',
  'POST /goals/:id/decompose',
  'POST /goals/:id/settle',
  'GET /autonomy',
  'GET /autonomy/promotions',
  'POST /autonomy/promotions/check',
  'POST /autonomy/promotions/:id/decide',
  'GET /constitution',
  'POST /constitution',
  'POST /constitution/compile',
  'POST /constitution/:id/dry-run',
  'POST /constitution/:id/activate',
  'GET /kill-switch',
  'POST /kill-switch',
  'POST /kill-switch/lift',
  'GET /staged',
  'POST /staged/:id/veto',
  'POST /runs/:id/retry',
  'GET /receipts',
  'GET /receipts/export',
  'GET /receipts/alerts',
  'PUT /receipts/alerts',
  'GET /tools',
  'GET /tool-secrets',
  'PUT /tool-secrets/:name',
  'DELETE /tool-secrets/:name',
  'GET /approvals',
  'GET /questions',
  'GET /questions/:id',
  'POST /questions/:id/answer',
  'POST /approvals/:id/agent-decide',
  'POST /approvals/:id/decide',
  'POST /approvals/:id/reopen',
  'GET /artifacts',
  'POST /artifacts',
  'POST /artifacts/:id/evaluate',
  'POST /artifacts/:id/publish',
  'POST /artifacts/:id/rollback',
  'GET /memory',
  'POST /memory',
  'POST /generate-app',
];

export function matchAgentScopedRoute(
  method: string,
  path: string,
  routes: readonly AgentScopedRoute[] = AGENT_SCOPED_ROUTES,
): AgentScopedRoute | null {
  return routes.find((route) => route.method === method && route.pattern.test(path)) ?? null;
}

/**
 * The agent scope of the request's credential, or null. Read from the key row
 * `withAuth` loaded, never from a header or the key's `metadata`, which its
 * creator fills in freely.
 */
export function agentScopeOf(auth: AuthPrincipal | undefined): string | null {
  if (auth?.type !== 'api_key' || !auth.apiKeyId || auth.userId) return null;
  const key = auth.apiKey;
  if (key?.scope !== 'site' || typeof key.prefix !== 'string' || isPublishablePrefix(key.prefix)) return null;
  const scope = key.agentScope;
  return typeof scope === 'string' && AGENT_SCOPE_PATTERN.test(scope) ? scope : null;
}

/**
 * The one admission decision for agent-scoped keys. Fails closed: no compiled
 * access, an administrator grant or a flag that cannot be read all refuse.
 * The flag comes last, so other requests never cost an evaluation.
 */
async function admittedScope(c: Context<AppEnv>, options: { requireRoute: boolean }): Promise<string | null> {
  const scope = agentScopeOf(c.get('auth'));
  if (!scope) return null;
  if (options.requireRoute && !matchAgentScopedRoute(c.req.method, c.req.path)) return null;
  const access = c.get('access');
  if (!access || access.admin) return null;
  try {
    return (await isReleaseFlagEnabled(c, AGENT_SCOPED_CREDENTIALS_FLAG)) ? scope : null;
  } catch {
    return null;
  }
}

/** Whether both outer guards and the agent router let this request through as an agent-scoped key. */
export async function admitsAgentScopedRequest(c: Context<AppEnv>): Promise<boolean> {
  return (await admittedScope(c, { requireRoute: true })) !== null;
}

async function resolveRunAccess(c: Context<AppEnv>, options: { requireRoute: boolean }): Promise<RunAccess | null> {
  const auth = c.get('auth');
  // A key with an agent scope is never an administrator here, whatever else it carries.
  if (auth?.apiKey?.agentScope != null) {
    const scope = await admittedScope(c, options);
    return scope ? { kind: 'agent', scope, apiKeyId: auth.apiKeyId! } : null;
  }
  return (await resolveRequestCapabilities(c)).controlPlaneAdmin ? { kind: 'admin' } : null;
}

/** Whose goals and runs this `/api/v1/agent` request may touch; null means none. */
export const runAccessFor = (c: Context<AppEnv>) => resolveRunAccess(c, { requireRoute: true });

/** {@link runAccessFor} for a transport whose path is not an agent route (MCP). */
export const runAccessForTransport = (c: Context<AppEnv>) => resolveRunAccess(c, { requireRoute: false });
