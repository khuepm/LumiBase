import { Hono, type Context } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../env';
import type { Database } from '@lumibase/database';
import { scopedDbFor } from '../middleware/db';
import {
  databaseRoutingEnabled,
  databaseUnavailableResponse,
  isDatabaseUnavailableError,
  prepareSiteDatabase,
  resolvedSiteDatabase,
} from '../middleware/db-routing';
import { publicSiteServed } from '../middleware/tenant-state';
import { ShareService, ShareServiceError, shareTokenSite } from '../services/share-service';
import { formatSafeError } from '@lumibase/contracts/utils';

export const sharePublicRouter = new Hono<AppEnv>();
export const shareAdminRouter = new Hono<AppEnv>();

export const createShareSchema = z.object({
  collection: z.string().min(1),
  itemId: z.string().min(1),
  roleId: z.string().min(1),
  password: z.string().min(1).optional(),
  validFrom: z.string().datetime().nullable().optional(),
  validUntil: z.string().datetime().nullable().optional(),
  maxUses: z.number().int().min(1).nullable().optional(),
});

function headersFromRequest(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

function toError(err: unknown) {
  if (err instanceof ShareServiceError) {
    return { status: err.status, body: { errors: [{ code: err.code, message: err.message }] } };
  }
  console.error('[shares] unexpected error', formatSafeError(err));
  return { status: 500, body: { errors: [{ code: 'INTERNAL', message: 'Unhandled share error.' }] } };
}

const shareNotFound = () => new ShareServiceError('NOT_FOUND', 'Share link not found.', 404);

/**
 * The database a public share read runs on for `siteId` (#1110, B250).
 *
 * Without a database resolver this is `scopedDbFor(c, siteId)` as before.
 * With one, the site's database is resolved first (a failure rejects with
 * `DatabaseUnavailableError`, answered 503, and nothing runs anywhere), and:
 *  - a site-bound token (`tokenSite`) may only ever reach its own site;
 *  - a plain token was found on the default database, so it is honoured only
 *    for a site the resolver also puts there. For a routed site that row is a
 *    stale copy left on the default database, never acted on: not found.
 */
async function shareDbFor(c: Context<AppEnv>, siteId: string, tokenSite: string | null): Promise<Database> {
  if (tokenSite !== null && siteId !== tokenSite) throw shareNotFound();
  await prepareSiteDatabase(c, siteId);
  const db = scopedDbFor(c, siteId);
  if (databaseRoutingEnabled() && tokenSite === null && resolvedSiteDatabase(c, siteId) !== 'default') {
    console.warn('[shares] plain share token for a site routed off the default database; refused', {
      requestId: c.get('requestId'),
    });
    throw shareNotFound();
  }
  return db;
}

sharePublicRouter.get('/:token', async (c) => {
  try {
    const token = c.req.param('token');
    // The token decides the site, so later queries self-scope (B130). With a
    // database resolver, a site-bound token names its site up front: the
    // site's database is chosen before the token lookup, never the default.
    const tokenSite = databaseRoutingEnabled() ? shareTokenSite(token) : null;
    const service = new ShareService({
      db: tokenSite === null ? c.get('db') : await shareDbFor(c, tokenSite, tokenSite),
      cache: c.get('runtime').cache,
      scopedDb: (siteId) => shareDbFor(c, siteId, tokenSite),
      // Tenant state: a suspended site's shares read as unknown tokens.
      siteServed: (siteId) => publicSiteServed(c, siteId, 'read'),
    });
    const result = await service.read({
      token,
      password: c.req.header('x-lumi-share-password') ?? c.req.query('password') ?? null,
      ip: c.get('ip') ?? null,
      headers: headersFromRequest(c.req.raw.headers),
    });
    return c.json({ data: result.item });
  } catch (err) {
    if (isDatabaseUnavailableError(err)) return databaseUnavailableResponse(c);
    const { status, body } = toError(err);
    return c.json(body, status as 400);
  }
});

shareAdminRouter.post('/', async (c) => {
  const parsed = createShareSchema.safeParse(await c.req.json());
  if (!parsed.success) {
    return c.json({ errors: parsed.error.issues.map((i) => ({ code: 'VALIDATION', message: i.message })) }, 400);
  }
  const auth = c.get('auth');
  if (auth?.type === 'api_key' || !auth?.userId) {
    return c.json({ errors: [{ code: 'FORBIDDEN', message: 'Shares can only be managed by user principals.' }] }, 403);
  }

  try {
    const service = new ShareService({
      db: c.get('db'),
      cache: c.get('runtime').cache,
      siteId: c.get('siteId'),
      // With a database resolver the public read must learn the site before
      // its first query, so the token carries it (#1110, B250).
      siteBoundTokens: databaseRoutingEnabled(),
    });
    const row = await service.create({
      collection: parsed.data.collection,
      itemId: parsed.data.itemId,
      roleId: parsed.data.roleId,
      password: parsed.data.password,
      validFrom: parsed.data.validFrom ? new Date(parsed.data.validFrom) : null,
      validUntil: parsed.data.validUntil ? new Date(parsed.data.validUntil) : null,
      maxUses: parsed.data.maxUses ?? null,
      actor: {
        userId: auth.userId,
        email: auth.email ?? null,
        roles: auth.roles ?? [],
        raw: auth.raw ?? {},
        ip: c.get('ip') ?? null,
        headers: headersFromRequest(c.req.raw.headers),
      },
    });
    return c.json({ data: row }, 201);
  } catch (err) {
    const { status, body } = toError(err);
    return c.json(body, status as 400);
  }
});

shareAdminRouter.post('/:id/revoke', async (c) => {
  const auth = c.get('auth');
  if (auth?.type === 'api_key' || !auth?.userId) {
    return c.json({ errors: [{ code: 'FORBIDDEN', message: 'Shares can only be managed by user principals.' }] }, 403);
  }
  try {
    const service = new ShareService({
      db: c.get('db'),
      cache: c.get('runtime').cache,
      siteId: c.get('siteId'),
    });
    const row = await service.revoke(c.req.param('id'), auth.userId);
    return c.json({ data: row });
  } catch (err) {
    const { status, body } = toError(err);
    return c.json(body, status as 400);
  }
});
