import type { CacheProvider } from '../../interfaces/cache';
import type { CaptchaVerifier } from '../../interfaces/captcha';
import { captchaSecretResolver } from './secret';
import { TurnstileCaptchaVerifier, cacheTokenClaim } from './turnstile';

export { CAPTCHA_SECRET_ENV_PREFIX, captchaSecretResolver, isCaptchaSecretBoundToSite, isCaptchaSecretRef } from './secret';
export { TURNSTILE_SITEVERIFY_URL, TurnstileCaptchaVerifier, cacheTokenClaim } from './turnstile';
export type { TurnstileVerifierOptions } from './turnstile';
export { NoopCaptchaVerifier, StaticCaptchaVerifier } from './noop';

/**
 * The verifier both runtime factories wire: Turnstile, secrets from the
 * process env / Worker bindings, single use claimed in the runtime cache.
 * Worker-safe (fetch + Web Crypto only).
 */
export function createCaptchaVerifier(env: Record<string, unknown>, cache: CacheProvider): CaptchaVerifier {
  return new TurnstileCaptchaVerifier({ resolveSecret: captchaSecretResolver(env), claim: cacheTokenClaim(cache) });
}
