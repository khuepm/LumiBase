/**
 * Delivery HTTP-cache helpers (high-load-cache-readiness Req 1; design §3,
 * §15.4).
 *
 * The Delivery API is the hottest read path under load. These helpers let the
 * route emit correct HTTP caching metadata so any standard CDN / proxy /
 * browser can absorb repeat reads without origin work:
 *
 *  - {@link resolveDeliveryCachePolicy} — classifies a request as publicly
 *    cacheable (published content, no credentials) vs private (`no-store`).
 *  - {@link weakEtag} — deterministic weak ETag from cheap fingerprint inputs.
 *  - {@link etagMatches} — RFC 9110 §8.8.3 weak comparison for
 *    `If-None-Match`, so revalidation requests can be answered with 304.
 */

import { deliverTag, itemsTag } from './content-invalidation';

const DEFAULT_SMAXAGE_SECONDS = 60;
const DEFAULT_SWR_SECONDS = 300;

/** Application-cache TTL for deliver page payloads (design §3.1). */
export const DELIVER_APP_CACHE_TTL_SECONDS = 300;

export interface DeliverAppCacheEntry {
  body: unknown;
  etag: string;
}

export interface DeliveryCacheEnv {
  /** Shared-cache lifetime in seconds. `0` disables public caching entirely. */
  LUMIBASE_DELIVER_SMAXAGE?: string;
  /** stale-while-revalidate window in seconds. */
  LUMIBASE_DELIVER_SWR?: string;
}

export interface DeliveryCachePolicy {
  /** True when the response may be stored by shared intermediary caches. */
  cacheable: boolean;
  /** Value for the `Cache-Control` response header. */
  cacheControl: string;
}

/**
 * Decide the cache posture for a delivery request. Requests carrying
 * credentials must never produce a shared-cacheable response (Req 1.4): the
 * payload could differ per principal once preview/draft delivery lands.
 */
export function resolveDeliveryCachePolicy(options: {
  hasCredentials: boolean;
  env?: DeliveryCacheEnv;
}): DeliveryCachePolicy {
  if (options.hasCredentials) {
    return { cacheable: false, cacheControl: 'private, no-store' };
  }
  const sMaxAge = parseSeconds(
    options.env?.LUMIBASE_DELIVER_SMAXAGE ?? processEnv('LUMIBASE_DELIVER_SMAXAGE'),
    DEFAULT_SMAXAGE_SECONDS,
  );
  if (sMaxAge === 0) {
    return { cacheable: false, cacheControl: 'private, no-store' };
  }
  const swr = parseSeconds(
    options.env?.LUMIBASE_DELIVER_SWR ?? processEnv('LUMIBASE_DELIVER_SWR'),
    DEFAULT_SWR_SECONDS,
  );
  return {
    cacheable: true,
    cacheControl: `public, s-maxage=${sMaxAge}, stale-while-revalidate=${swr}`,
  };
}

/**
 * `Vary` for every publicly cacheable delivery response (#390).
 *
 * `middleware/tenant.ts` resolves the active site from three inputs: the
 * `X-Lumi-Site` header, the `Host` header (custom domains and free
 * subdomains), and `?site=` in dev. The query string is part of the cache key
 * already; the two headers are not unless declared here.
 *
 * Today both public delivery routes carry `site_id` in the path, so tenant
 * identity is in the URL and no shared cache can mix two sites on these
 * routes. This header is therefore hardening, not a fix for a live leak: it
 * states the dependency in the response instead of relying on every CDN in
 * front of us to key on `Host` by convention — and it keeps holding if a
 * future public route drops the site from its path.
 */
export const PUBLIC_DELIVERY_VARY = 'X-Lumi-Site, Host';

/**
 * Weak ETag over an ordered list of fingerprint inputs. Weak (`W/`) because
 * the tag asserts semantic equivalence of the payload, not byte identity —
 * the JSON body is never buffered to compute it.
 */
export async function weakEtag(
  parts: ReadonlyArray<string | number | boolean | Date | null | undefined>,
): Promise<string> {
  const input = parts
    .map((part) => (part instanceof Date ? part.toISOString() : String(part ?? '')))
    .join('|');
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
  return `W/"${hex.slice(0, 32)}"`;
}

/** RFC 9110 §8.8.3 weak comparison against an `If-None-Match` header value. */
export function etagMatches(ifNoneMatch: string | null | undefined, etag: string): boolean {
  if (!ifNoneMatch) return false;
  const target = opaqueTag(etag);
  return ifNoneMatch
    .split(',')
    .map((candidate) => candidate.trim())
    .some((candidate) => candidate === '*' || opaqueTag(candidate) === target);
}

/** Weak comparison ignores the `W/` prefix on both sides. */
function opaqueTag(tag: string): string {
  return tag.startsWith('W/') ? tag.slice(2) : tag;
}

function processEnv(key: string): string | undefined {
  return typeof process !== 'undefined' ? process.env?.[key] : undefined;
}

function parseSeconds(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return fallback;
  return Math.floor(value);
}

/** Application-cache key for a deliver page variant (design §3.1). */
export function deliverAppCacheKey(siteId: string, slug: string, variantHash: string): string {
  return `deliver:${siteId}:${slug}:${variantHash}`;
}

/**
 * Stable hash of locale / query params that affect the delivery payload for
 * cacheable (public) traffic. Returns a fixed sentinel when no variants apply.
 */
export async function deliveryVariantHash(
  params: Readonly<Record<string, string | undefined>>,
): Promise<string> {
  const parts: string[] = [];
  if (params.locale) parts.push(`locale=${params.locale}`);
  if (params.lang) parts.push(`lang=${params.lang}`);
  if (params.provenance === 'true') parts.push('provenance=true');
  // Resolved audience (#762): one cached copy per audience, never per raw attribute.
  if (params.audience) parts.push(`audience=${params.audience}`);
  // Assigned experiment arms (#763): one copy per arm combination, never per visitor.
  if (params.experiments) parts.push(`experiments=${params.experiments}`);
  if (parts.length === 0) return '0';
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(parts.join('&')));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('').slice(0, 16);
}

/** Build tag list for a deliver page app-cache entry (design §3.1). */
export function deliverAppCacheTags(
  siteId: string,
  collectionNames: ReadonlyArray<string>,
): string[] {
  return [deliverTag(siteId), ...collectionNames.map((c) => itemsTag(siteId, c))];
}

/**
 * Query parameters that change the `/deliver/page` payload (or, for
 * `preview`, which traffic class it belongs to). Everything else in the query
 * string is noise to the edge (#622 B2).
 */
const DELIVER_EDGE_KEY_PARAMS = ['locale', 'lang', 'provenance', 'preview'] as const;

/**
 * Canonical URL used as the edge-cache key **and** the tag→URL purge index
 * entry for a `/deliver/page` request (#622 B2).
 *
 * The raw request URL would let `?r=1..N` mint a new edge entry per request
 * and, worse, push the real page URLs out of the bounded purge index
 * (`EDGE_URL_INDEX_LIMIT`), so a URL purge would miss them. Keeping only the
 * parameters that vary the payload, in a fixed order and normalised, gives one
 * key per real variant.
 */
export function canonicalDeliverEdgeUrl(rawUrl: string, resolvedLocale?: string): string {
  const url = new URL(rawUrl);
  const q = url.searchParams;
  const normalised: Record<(typeof DELIVER_EDGE_KEY_PARAMS)[number], string | null> = {
    // The resolved language chain when the handler has one (#1164 LM6): the
    // key then also covers `fallback`, and spellings of one language share it.
    locale: resolvedLocale ?? (q.get('locale') || null),
    lang: q.get('lang') || null,
    // Mirrors the handler: only the literal 'true' turns these on.
    provenance: q.get('provenance') === 'true' ? 'true' : null,
    preview: q.get('preview') === 'true' || q.get('draft') === 'true' ? 'true' : null,
  };
  const kept = new URLSearchParams();
  for (const key of DELIVER_EDGE_KEY_PARAMS) {
    const value = normalised[key];
    if (value !== null) kept.set(key, value);
  }
  url.search = kept.toString();
  url.hash = '';
  return url.toString();
}
