import type { AppEnv } from '../../env';
import { FormError } from './errors';

/**
 * Optional human check in front of a form submission (#921). One provider per
 * deployment, switched on per form with `requireChallenge`. Plain `fetch`, so
 * it runs the same on Workers and Node. The visitor's IP is not sent.
 */

const PROVIDERS = {
  turnstile: 'https://challenges.cloudflare.com/turnstile/v0/siteverify',
  hcaptcha: 'https://api.hcaptcha.com/siteverify',
} as const;
export type ChallengeProvider = keyof typeof PROVIDERS;

const TIMEOUT_MS = 5_000;
/** The action our own widget names (`packages/sdk/src/form-element.ts`). Turnstile echoes it. */
export const CHALLENGE_ACTION = 'lumibase-form';

export interface ChallengeConfig {
  provider: ChallengeProvider;
  siteKey: string;
  secret: string;
}

export type FormsEnv = Pick<
  AppEnv['Bindings'],
  'LUMIBASE_FORMS_CHALLENGE_PROVIDER' | 'LUMIBASE_FORMS_CHALLENGE_SITE_KEY' | 'LUMIBASE_FORMS_CHALLENGE_SECRET'
>;

/** The configured provider, or `null` when it is missing or incomplete. */
export function challengeConfig(env: Partial<FormsEnv> | undefined): ChallengeConfig | null {
  const provider = env?.LUMIBASE_FORMS_CHALLENGE_PROVIDER;
  const siteKey = env?.LUMIBASE_FORMS_CHALLENGE_SITE_KEY;
  const secret = env?.LUMIBASE_FORMS_CHALLENGE_SECRET;
  if (!provider || !siteKey || !secret || !Object.hasOwn(PROVIDERS, provider)) return null;
  return { provider: provider as ChallengeProvider, siteKey, secret };
}

function hostnameOf(origin: string): string | null {
  try {
    return new URL(origin).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Throws unless the provider confirms the token, for one of the form's own
 * websites and for a form. `allowedOrigins` are the form's origins: when there
 * are any, the token must have been solved on one of their hosts. Fails closed
 * on any outage.
 */
export async function verifyChallenge(
  config: ChallengeConfig | null,
  token: string | undefined,
  fetchImpl: typeof fetch = fetch,
  allowedOrigins: readonly string[] = [],
): Promise<void> {
  if (!config) throw new FormError('CHALLENGE_UNAVAILABLE', 503, 'The human check is not available. Please try again later.');
  const failed = () => new FormError('CHALLENGE_FAILED', 422, 'The human check failed. Please try again.');
  if (!token) throw failed();
  let verdict: { success?: unknown; hostname?: unknown; action?: unknown };
  try {
    const res = await fetchImpl(PROVIDERS[config.provider], {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ secret: config.secret, response: token, sitekey: config.siteKey }).toString(),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`status ${res.status}`);
    verdict = (await res.json()) as typeof verdict;
  } catch {
    throw new FormError('CHALLENGE_UNAVAILABLE', 503, 'The human check is not available. Please try again later.');
  }
  if (verdict.success !== true) throw failed();
  if (allowedOrigins.length > 0) {
    const solvedOn = typeof verdict.hostname === 'string' ? verdict.hostname.toLowerCase() : '';
    if (!solvedOn || !allowedOrigins.some((o) => hostnameOf(o) === solvedOn)) throw failed();
  }
  // hCaptcha has no action, and a page may render the widget itself without one.
  if (verdict.action !== undefined && verdict.action !== null && verdict.action !== '' && verdict.action !== CHALLENGE_ACTION) throw failed();
}
