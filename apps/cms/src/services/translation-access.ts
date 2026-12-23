/**
 * Who may use translation memory and machine translation (`/api/v1/tm`).
 *
 * Both are editorial tools. Browser credentials — publishable API keys and
 * `frontend` (subscriber) sessions, which anyone can obtain through guest
 * sign-up — are refused: otherwise they spend the site's MT budget and the
 * instance's DeepL key, and write the memory the next translation reuses.
 * Same caller-class rule as the Copilot gate (`copilot-chat-authorization.ts`);
 * the class comes from trusted auth middleware only (`callerClassFromAuth`).
 */
import type { AuthPrincipal } from '../env';
import { callerClassFromAuth } from './effective-capability-service';

/** `null` when the caller may use `/api/v1/tm`, else the refusal message. */
export function translationAccessRefusal(auth: AuthPrincipal | undefined): string | null {
  if (!auth || auth.type === 'anonymous') return 'Translation memory requires an authenticated Studio or server principal.';
  const callerClass = callerClassFromAuth(auth);
  if (callerClass === 'publishable_api_key') return 'Publishable API keys cannot use translation memory or machine translation.';
  if (callerClass === 'frontend_session') return 'Frontend (subscriber) sessions cannot use translation memory or machine translation.';
  if (callerClass !== 'standard' && callerClass !== 'organization_api_key') return 'The caller could not be classified.';
  return null;
}
