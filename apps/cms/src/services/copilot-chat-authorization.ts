/**
 * Who may spend a Copilot model call (`POST /ai/chat`).
 *
 * Every chat turn sends the whole tool catalogue to the configured LLM provider,
 * so the turn costs money before any tool runs. The harness checks capabilities
 * only when it executes a tool call, which is after the provider was paid. This
 * gate runs first, before the body is read, before anything is stored and
 * before the provider is called, on the request path and again when the async
 * worker picks a queued turn up.
 *
 * Rule:
 * 1. Caller class, like `authorizeDecision` (#562): publishable API keys and
 *    `frontend`-audience sessions are refused whatever their role grants.
 *    Those credentials live in browsers and apps. Unknown classes are refused.
 * 2. The principal must resolve (`allowed`): a member of the site, an active
 *    user, a live key of this site.
 * 3. It must hold at least one capability. A role with no permission at all
 *    can use no Copilot tool, so a model call buys it nothing. Any permission
 *    (reading one collection is enough) keeps the Copilot available, which is
 *    how Studio editors use it today; what each tool may do is still decided
 *    per tool by the harness.
 */
import type { PrincipalCallerClass } from './effective-capability-service';

export type CopilotChatRefusalReason =
  | 'publishable_api_key'
  | 'frontend_session'
  | 'unclassified_caller'
  | 'principal_denied'
  | 'no_capability';

export interface CopilotChatGrant {
  allowed: boolean;
  capabilities: readonly string[];
  callerClass: PrincipalCallerClass;
}

export interface CopilotChatRefusal {
  code: 'FORBIDDEN';
  reason: CopilotChatRefusalReason;
  message: string;
}

export const PUBLISHABLE_KEY_CHAT_MESSAGE =
  'Publishable API keys cannot use the AI Copilot. Call this endpoint from Studio or a server with a secret API key.';
export const FRONTEND_SESSION_CHAT_MESSAGE = 'Frontend (subscriber) sessions cannot use the AI Copilot.';
export const NO_CAPABILITY_CHAT_MESSAGE = 'Your role on this site grants no permission the AI Copilot could use.';

function refusal(reason: CopilotChatRefusalReason, message: string): CopilotChatRefusal {
  return { code: 'FORBIDDEN', reason, message };
}

/** `null` when the caller may spend a Copilot model call, else why not. */
export function copilotChatRefusal(grant: CopilotChatGrant): CopilotChatRefusal | null {
  if (grant.callerClass === 'publishable_api_key') return refusal('publishable_api_key', PUBLISHABLE_KEY_CHAT_MESSAGE);
  if (grant.callerClass === 'frontend_session') return refusal('frontend_session', FRONTEND_SESSION_CHAT_MESSAGE);
  if (grant.callerClass !== 'standard' && grant.callerClass !== 'organization_api_key') {
    return refusal('unclassified_caller', 'The caller could not be classified.');
  }
  if (!grant.allowed) return refusal('principal_denied', 'The AI Copilot is not available to this principal on this site.');
  if (grant.capabilities.length === 0) return refusal('no_capability', NO_CAPABILITY_CHAT_MESSAGE);
  return null;
}
