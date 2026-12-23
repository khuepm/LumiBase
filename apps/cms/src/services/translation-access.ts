/**
 * Who may use translation memory and machine translation (`/api/v1/tm`).
 *
 * Two questions, both from trusted auth middleware only:
 *
 * 1. Caller class ({@link translationAccessRefusal}). Browser credentials —
 *    publishable API keys and `frontend` (subscriber) sessions, which anyone
 *    can obtain through guest sign-up — are refused before the body is read.
 *    Same caller-class rule as the Copilot gate (`copilot-chat-authorization.ts`);
 *    the class comes from `callerClassFromAuth`.
 *
 * 2. Permission ({@link translationPermissionRefusal}). A class check alone
 *    let a member with no permission, or any secret API key, rewrite or delete
 *    the whole memory and spend the instance's DeepL key. Entries that match
 *    at 75% or more are served verbatim to editors, flows and locale jobs, so
 *    writing the memory is writing future content. Each route now asks the
 *    permission service, like `/pages` (`page-access.ts`); site admins bypass.
 *
 *    `lumibase_translation_memory`  read (list, lookup) · create · update · delete
 *    `lumibase_machine_translation` create (any paid translation)
 *
 *    A paid translation also reads the memory (a hit is returned instead of
 *    calling the provider), so it needs `lumibase_translation_memory::read` too.
 */
import type { Context } from 'hono';
import type { AppEnv, AuthPrincipal } from '../env';
import { isSiteAdmin } from '../middleware/site-admin';
import { MT_PERMISSION_COLLECTION, TM_PERMISSION_COLLECTION, callerClassFromAuth } from './effective-capability-service';
import { permissionServiceForRequest } from './item-service-factory';

export { MT_PERMISSION_COLLECTION, TM_PERMISSION_COLLECTION };

/** `null` when the caller may use `/api/v1/tm`, else the refusal message. */
export function translationAccessRefusal(auth: AuthPrincipal | undefined): string | null {
  if (!auth || auth.type === 'anonymous') return 'Translation memory requires an authenticated Studio or server principal.';
  const callerClass = callerClassFromAuth(auth);
  if (callerClass === 'publishable_api_key') return 'Publishable API keys cannot use translation memory or machine translation.';
  if (callerClass === 'frontend_session') return 'Frontend (subscriber) sessions cannot use translation memory or machine translation.';
  if (callerClass !== 'standard' && callerClass !== 'organization_api_key') return 'The caller could not be classified.';
  return null;
}

export type TranslationAction = 'read' | 'create' | 'update' | 'delete' | 'translate';

const REQUIRED: Record<TranslationAction, ReadonlyArray<readonly [string, 'read' | 'create' | 'update' | 'delete']>> = {
  read: [[TM_PERMISSION_COLLECTION, 'read']],
  create: [[TM_PERMISSION_COLLECTION, 'create']],
  update: [[TM_PERMISSION_COLLECTION, 'update']],
  delete: [[TM_PERMISSION_COLLECTION, 'delete']],
  translate: [[MT_PERMISSION_COLLECTION, 'create'], [TM_PERMISSION_COLLECTION, 'read']],
};

/** `null` when the request's principal holds every grant `action` needs, else the refusal message. */
export async function translationPermissionRefusal(c: Context<AppEnv>, action: TranslationAction): Promise<string | null> {
  if (await isSiteAdmin(c)) return null;
  const permissions = permissionServiceForRequest(c);
  for (const [collection, verb] of REQUIRED[action]) {
    if (!(await permissions.canAccess(collection, verb))) return `Action "${collection}:${verb}" is not allowed.`;
  }
  return null;
}
