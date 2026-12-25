import type { Context } from 'hono';
import type { AppEnv } from '../env';
import { isFrontendAudience } from './auth/token-audience';
import { principalRefFromAuth, type AuthenticatedPrincipalRef } from './effective-capability-service';
import { approvalDeciderFromAuth } from './governed-capabilities';
import { isAnonymousPrincipal, itemServiceForRequest } from './item-service-factory';
import type { ItemService } from './item-service';

/**
 * Who is using the editorial workflow or content releases. Both change items, so
 * both decide through `items`, an ItemService that enforces this caller's own
 * rights: neither service has an authorization of its own to get wrong, and a
 * new entry point (a route, an agent tool, a worker) has to say who it acts for.
 */
export interface ContentWorkflowCaller {
  /** Enforces the caller's rights. A system service here means "no limit". */
  items: ItemService;
  /** Null for a system flow. */
  principal: AuthenticatedPrincipalRef | null;
  /** A site visitor's session (`frontend` audience), or nobody at all. */
  isEndUser: boolean;
  /** A signed-in person acting as themselves: no key, connector or impersonation. */
  isPerson: boolean;
  email: string | null;
}

export class WorkflowAccessError extends Error {
  readonly code = 'APP_ACCESS_DENIED';
  readonly status = 403;
}

export function workflowCallerForRequest(c: Context<AppEnv>): ContentWorkflowCaller {
  const auth = c.get('auth');
  return {
    items: itemServiceForRequest(c),
    principal: principalRefFromAuth(auth, c.get('siteId')),
    isEndUser: isAnonymousPrincipal(auth) || isFrontendAudience(auth?.raw?.aud),
    isPerson: approvalDeciderFromAuth(auth).kind === 'human',
    email: typeof auth?.email === 'string' ? auth.email : null,
  };
}

/**
 * These are staff surfaces: an end-user session never uses them, whatever its
 * role grants, and neither does a member without Studio access. An API key is
 * not a member and is judged by its own permissions alone.
 */
export async function assertStaffCaller(caller: ContentWorkflowCaller): Promise<void> {
  if (caller.isEndUser) {
    throw new WorkflowAccessError('This session is not allowed to manage content publishing.');
  }
  if (caller.principal?.type !== 'user') return;
  if ((await caller.items.principalAccess()).appAccess === false) {
    throw new WorkflowAccessError('Managing content publishing requires Studio access.');
  }
}

export const callerUserId = (caller: ContentWorkflowCaller): string | null =>
  caller.principal?.type === 'user' ? caller.principal.userId : null;
