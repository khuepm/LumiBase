/**
 * Cloudflare Web Analytics beacon for the public LumiBase sites (#1045).
 *
 * Pasted into `apps/docs` (Vite) and `apps/landing` (Next static export) at
 * build time. The Studio deliberately gets none: it is the product, and a
 * self-hosted Studio must not report to the LumiBase Cloudflare account.
 *
 * The beacon is cookieless, so unlike GA it is not consent-gated. The token is
 * public (it ships in the page), but it lands inside an HTML attribute, so it is
 * validated first: anything other than 32 lowercase hex characters means "off".
 */
export const CF_BEACON_SRC = 'https://static.cloudflareinsights.com/beacon.min.js';

const TOKEN_PATTERN = /^[a-f0-9]{32}$/;

export function isValidCfBeaconToken(value: string): boolean {
  return TOKEN_PATTERN.test(value);
}

/** The token when `raw` is a valid one, otherwise `null` (beacon off). */
export function resolveCfBeaconToken(raw: string | undefined | null): string | null {
  const trimmed = raw?.trim() ?? '';
  return isValidCfBeaconToken(trimmed) ? trimmed : null;
}

/** Value of the `data-cf-beacon` attribute. Throws on an invalid token. */
export function cfBeaconConfig(token: string): string {
  if (!isValidCfBeaconToken(token)) {
    throw new Error('Cloudflare Web Analytics token must be 32 lowercase hex characters.');
  }
  return JSON.stringify({ token });
}

/** The `<script>` tag for an HTML template. Throws on an invalid token. */
export function cfBeaconTag(token: string): string {
  return `<script defer src="${CF_BEACON_SRC}" data-cf-beacon='${cfBeaconConfig(token)}'></script>`;
}

/** `html` with the beacon before `</body>`, or unchanged without a valid token. */
export function injectCfBeacon(html: string, raw: string | undefined | null): string {
  const token = resolveCfBeaconToken(raw);
  return token ? html.replace('</body>', `  ${cfBeaconTag(token)}\n  </body>`) : html;
}
