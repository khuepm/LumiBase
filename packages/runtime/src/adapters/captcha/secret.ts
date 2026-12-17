/**
 * Captcha secrets are referenced by environment-variable name from a site
 * setting, never stored in the database. A site admin chooses the name, so
 * the name is constrained: only `LUMIBASE_CAPTCHA_SECRET` or
 * `LUMIBASE_CAPTCHA_SECRET_<SUFFIX>` (A–Z, 0–9, `_`). Any other variable could
 * be another secret of the instance (`JWT_SECRET`…), and the value is sent to a
 * third party.
 */

export const CAPTCHA_SECRET_ENV_PREFIX = 'LUMIBASE_CAPTCHA_SECRET';

const SECRET_REF = /^LUMIBASE_CAPTCHA_SECRET(?:_[A-Z0-9][A-Z0-9_]{0,47})?$/;

export function isCaptchaSecretRef(ref: string): boolean {
  return SECRET_REF.test(ref);
}

/** Resolver over Worker bindings or `process.env`. Empty values count as unset. */
export function captchaSecretResolver(env: Record<string, unknown>): (ref: string) => string | undefined {
  return (ref) => {
    if (!isCaptchaSecretRef(ref)) return undefined;
    const value = env[ref];
    return typeof value === 'string' && value.length > 0 ? value : undefined;
  };
}
