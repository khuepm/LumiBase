/**
 * Where a hosted auth page (`auth.hostedPages`) lives for a site, and the link
 * an email carries to it.
 *
 * The origin is the site's own host when it has one, so the person sees the
 * site's address and the page and the API it calls share an origin:
 *
 *   1. the primary active domain (`site_domains.is_primary`);
 *   2. otherwise an active free subdomain (`*.lumibase.dev`);
 *   3. otherwise any other active domain;
 *   4. otherwise the instance's public origin (`LUMIBASE_PUBLIC_URL`).
 *
 * With none of these there is no page to link to and the caller falls back to
 * the `siteUrl` link.
 *
 * The token rides in the fragment (`#token=…`), never the query: a fragment is
 * not sent to the server, so it stays out of access logs, proxies and the
 * `Referer` of anything the page loads. The page script reads it and clears it.
 */
import { and, eq } from 'drizzle-orm';
import { siteDomains, type Database } from '@lumibase/database';
import { isPlatformHost, type PlatformHostEnv } from '../domains/platform-hosts';
import { loadHostedPagesPolicy } from './hosted-pages-settings';

export const HOSTED_AUTH_BASE_PATH = '/api/v1/hosted-auth';

export type HostedAuthPage = 'verify-email' | 'reset-password';

interface DomainCandidate {
  hostname: string;
  kind: string;
  isPrimary: boolean;
}

/** Pick the host a site's pages are served on (rules 1–3 above). */
export function pickHostedAuthHost(domains: readonly DomainCandidate[]): string | null {
  const primary = domains.find((d) => d.isPrimary);
  if (primary) return primary.hostname;
  const subdomain = domains.find((d) => d.kind === 'subdomain');
  if (subdomain) return subdomain.hostname;
  return domains[0]?.hostname ?? null;
}

/** `scheme://host[:port]` of an absolute http(s) URL, or null. */
export function originOf(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    return url.origin;
  } catch {
    return null;
  }
}

/** The link an email carries to a hosted page. */
export function buildHostedAuthUrl(origin: string, page: HostedAuthPage, siteId: string, token: string): string {
  const query = new URLSearchParams({ site: siteId }).toString();
  const fragment = new URLSearchParams({ token }).toString();
  return `${origin}${HOSTED_AUTH_BASE_PATH}/${page}?${query}#${fragment}`;
}

/** Resolve the origin of a site's hosted pages, or null when it has none. */
export async function resolveHostedAuthOrigin(
  db: Database,
  siteId: string,
  env: PlatformHostEnv | undefined,
): Promise<string | null> {
  try {
    const rows = await db
      .select({ hostname: siteDomains.hostname, kind: siteDomains.kind, isPrimary: siteDomains.isPrimary })
      .from(siteDomains)
      .where(and(eq(siteDomains.siteId, siteId), eq(siteDomains.status, 'active')));
    // A row on a platform host (predating the reserved list) never serves a site.
    const host = pickHostedAuthHost(rows.filter((r) => !isPlatformHost(r.hostname, env)));
    if (host) return `https://${host}`;
  } catch {
    // Fall through to the instance origin.
  }
  const proc = typeof process !== 'undefined' ? process.env : undefined;
  return originOf(env?.LUMIBASE_PUBLIC_URL || proc?.LUMIBASE_PUBLIC_URL);
}

/**
 * The hosted-page link for an email, or null when the site has not turned the
 * pages on (`auth.hostedPages`) or has no origin to serve them from. The
 * caller then keeps its `siteUrl` link.
 */
export async function hostedAuthLink(opts: {
  db: Database;
  /**
   * Where `site_domains` lives: the default database (it is control plane,
   * `CONTROL_PLANE_TABLES`). Defaults to `db`, which is the same database
   * unless the deployment routes sites to their own (#1110).
   */
  domainsDb?: Database;
  siteId: string;
  env: PlatformHostEnv | undefined;
  page: HostedAuthPage;
  token: string;
}): Promise<string | null> {
  const policy = await loadHostedPagesPolicy(opts.db, opts.siteId);
  if (!policy.enabled) return null;
  const origin = await resolveHostedAuthOrigin(opts.domainsDb ?? opts.db, opts.siteId, opts.env);
  return origin ? buildHostedAuthUrl(origin, opts.page, opts.siteId, opts.token) : null;
}
