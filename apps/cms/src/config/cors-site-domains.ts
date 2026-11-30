import type { HostSiteLookup } from '../services/domains/host-lookup';

/**
 * Per-site CORS: let a site's own verified domains call the API on another
 * verified domain of the SAME site, without listing every one of them in the
 * deployment-wide `CORS_ALLOWED_ORIGINS`.
 *
 * Example: `https://acme.com` (a page served on the site's custom domain)
 * calling `https://api.acme.com` (another verified domain of the same site).
 *
 * The source of truth is the `site-host:<fqdn>` mapping (`host-cache.ts`),
 * which is written only when a `site_domains` row reaches `active` (a custom
 * domain after its certificate is live, a free subdomain immediately) and is
 * deleted with the domain. So "in the mapping" means "verified and live".
 * Lookups go through the same read-through as `withTenant`
 * (`services/domains/host-lookup.ts`), so an active domain whose cache entry
 * expired still gets its grant.
 *
 * Rules — all must hold, otherwise `undefined` (no CORS grant from here):
 *   - the request `Host` maps to a site (preflights carry no `X-Lumi-Site`,
 *     so the host is the only site signal that is present on every request);
 *   - the `Origin` is exactly `https://<hostname>` — canonical form, `https`,
 *     default port — so no loopback, no plain http, no odd spellings;
 *   - the origin's hostname maps to that same site;
 *   - when the request does carry `X-Lumi-Site`, it names that same site, so
 *     one tenant's domain never gets a credentialed grant for another site.
 *
 * Never a wildcard: the answer is the request origin itself or nothing. It
 * only widens CORS; authentication, the per-key origin allowlist and
 * permissions/RLS still decide what the request may do.
 */
export async function resolveSiteDomainCorsOrigin(
  requestOrigin: string | undefined,
  request: { host: string | undefined; siteHeader: string | undefined },
  lookup: HostSiteLookup | undefined,
): Promise<string | undefined> {
  if (!requestOrigin || !lookup) return undefined;

  let origin: URL;
  try {
    origin = new URL(requestOrigin);
  } catch {
    return undefined;
  }
  if (origin.protocol !== 'https:' || origin.port !== '' || origin.origin !== requestOrigin) {
    return undefined;
  }

  // Same normalisation as `withTenant`: strip the port, lowercase.
  const requestHost = (request.host ?? '').split(':')[0]?.toLowerCase() ?? '';
  if (!requestHost || requestHost === origin.hostname) return undefined;

  const requestSite = await lookup(requestHost);
  if (!requestSite) return undefined;
  if (request.siteHeader && request.siteHeader !== requestSite) return undefined;

  const originSite = await lookup(origin.hostname);
  return originSite === requestSite ? requestOrigin : undefined;
}
