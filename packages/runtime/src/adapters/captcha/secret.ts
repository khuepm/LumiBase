/**
 * Captcha secrets are referenced by environment-variable name from a site
 * setting, never stored in the database. A site admin chooses the name, so
 * the name is constrained: only `LUMIBASE_CAPTCHA_SECRET` or
 * `LUMIBASE_CAPTCHA_SECRET_<SUFFIX>` (A–Z, 0–9, `_`). Any other variable could
 * be another secret of the instance (`JWT_SECRET`…), and the value is sent to a
 * third party.
 *
 * Site binding: the operator decides which sites may use which secret.
 *   - A named secret `LUMIBASE_CAPTCHA_SECRET_<NAME>` is usable only by the
 *     sites listed (comma-separated ids) in `LUMIBASE_CAPTCHA_SECRET_<NAME>_SITES`.
 *     Without that list no site may use it.
 *   - The unnamed `LUMIBASE_CAPTCHA_SECRET` is operator-wide (every site) unless
 *     `LUMIBASE_CAPTCHA_SECRET_SITES` lists the sites that may use it.
 * An empty list counts as no list. A name ending in `_SITES` is a list, never
 * a secret.
 */

export const CAPTCHA_SECRET_ENV_PREFIX = 'LUMIBASE_CAPTCHA_SECRET';

const SITES_SUFFIX = '_SITES';
const SECRET_REF = /^LUMIBASE_CAPTCHA_SECRET(?:_[A-Z0-9][A-Z0-9_]{0,47})?$/;

export function isCaptchaSecretRef(ref: string): boolean {
  return SECRET_REF.test(ref) && !ref.endsWith(SITES_SUFFIX);
}

function siteList(env: Record<string, unknown>, ref: string): string[] | null {
  const raw = env[`${ref}${SITES_SUFFIX}`];
  if (typeof raw !== 'string') return null;
  const ids = raw.split(',').map((id) => id.trim()).filter((id) => id.length > 0);
  // An empty value is no list (docker compose passes an unset variable as "").
  return ids.length > 0 ? ids : null;
}

/**
 * May `siteId` use the secret `ref`? Reads only the operator's site lists,
 * never the secret, so callers can check a setting without touching it.
 */
export function isCaptchaSecretBoundToSite(env: Record<string, unknown>, ref: string, siteId: string): boolean {
  if (!isCaptchaSecretRef(ref) || !siteId) return false;
  const sites = siteList(env, ref);
  if (ref === CAPTCHA_SECRET_ENV_PREFIX) return sites === null || sites.includes(siteId);
  return sites !== null && sites.includes(siteId);
}

/** Resolver over Worker bindings or `process.env`. Empty values count as unset. */
export function captchaSecretResolver(env: Record<string, unknown>): (ref: string, siteId: string) => string | undefined {
  return (ref, siteId) => {
    if (!isCaptchaSecretBoundToSite(env, ref, siteId)) return undefined;
    const value = env[ref];
    return typeof value === 'string' && value.length > 0 ? value : undefined;
  };
}
