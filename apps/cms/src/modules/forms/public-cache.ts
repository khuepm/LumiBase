import { purgeEdgeByTag, recordEdgeUrl, type RuntimeContext } from '@lumibase/runtime';

/**
 * Edge cache of the public form schema (#925). An answer may be shared only
 * when the URL itself names the site (`?site=`): a cache keyed by URL would
 * otherwise hand one tenant's form to another that has the same key. Every
 * change to a form purges the site's forms; the short TTL covers copies a
 * purge cannot reach, such as a browser's.
 */

const EDGE_TTL_S = 300;
export const PUBLIC_FORM_CACHE_CONTROL = `public, max-age=30, s-maxage=${EDGE_TTL_S}`;

type CacheRuntime = Pick<RuntimeContext, 'cache' | 'edgeCache'> | undefined;

export const formsCacheTag = (siteId: string): string => `forms:${siteId}`;

/** The one cacheable spelling of this request's URL, or null when it names no site. */
export function publicFormCacheUrl(rawUrl: string, siteId: string): string | null {
  const url = new URL(rawUrl);
  if (url.searchParams.get('site') !== siteId) return null;
  return `${url.origin}${url.pathname}?site=${encodeURIComponent(siteId)}`;
}

export async function readCachedForm(runtime: CacheRuntime, url: string): Promise<Response | null> {
  return (await runtime?.edgeCache?.match(new Request(url)).catch(() => null)) ?? null;
}

export async function storeCachedForm(runtime: CacheRuntime, siteId: string, url: string, response: Response): Promise<void> {
  // Without the tag index a purge could not find the copy again.
  if (!runtime?.edgeCache || !runtime.cache) return;
  try {
    await recordEdgeUrl(runtime.cache, [formsCacheTag(siteId)], url, { ttl: EDGE_TTL_S });
    await runtime.edgeCache.put(new Request(url), response);
  } catch {
    // The next request builds the answer again.
  }
}

export async function purgeCachedForms(runtime: CacheRuntime, siteId: string): Promise<void> {
  await purgeEdgeByTag(runtime?.cache, runtime?.edgeCache, formsCacheTag(siteId));
}
