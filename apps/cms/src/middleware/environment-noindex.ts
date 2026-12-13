import type { Context, MiddlewareHandler } from 'hono';
import type { AppEnv } from '../env';
import { isEnvironmentSite } from '../services/environments/isolation';
import { scopedDbFor } from './db';
import { isDatabaseUnavailableError, prepareSiteDatabase } from './db-routing';

/**
 * Content Environments (#853 task 5.3, Req 4.4): every public delivery
 * response of an environment's child site carries `X-Robots-Tag: noindex`, so
 * a staging copy reachable at its own site id never lands in a search index.
 *
 * Runs after the handler and only reads the child's own marker setting (on the
 * connection scoped to the path's site). Never fails the response: a lookup
 * error marks it `noindex` too (fail closed — `isEnvironmentSite`).
 *
 * Only responses that serve content (2xx, 304) are looked at: an error or a
 * redirect is never indexed, and the site id comes from the public path, so a
 * 404 for a caller-chosen unknown site must not cost a settings query (the
 * delivery handler already answered it from its negative site cache).
 */
export function withEnvironmentNoindex(siteIdOf: (c: Context<AppEnv>) => string | null): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    await next();
    const status = c.res.status;
    if (!((status >= 200 && status < 300) || status === 304)) return;
    const siteId = siteIdOf(c);
    if (!siteId) return;
    let db;
    try {
      await prepareSiteDatabase(c, siteId);
      db = scopedDbFor(c, siteId);
    } catch (err) {
      // A cached response can be served while the site's database cannot be resolved (#1110).
      if (isDatabaseUnavailableError(err)) c.header('X-Robots-Tag', 'noindex, nofollow');
      return;
    }
    if (await isEnvironmentSite(db, siteId)) c.header('X-Robots-Tag', 'noindex, nofollow');
  };
}
