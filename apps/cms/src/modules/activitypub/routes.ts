/**
 * ActivityPub routes (#724, epic #672 N08).
 *
 * Public, on the site's own host (tenant from `Host`, like the OAuth
 * metadata), mounted at the app root:
 *   GET  /.well-known/webfinger?resource=acct:handle@host
 *   GET  /api/ap/actor             the site actor (`Service`) with its public key
 *   GET  /api/ap/outbox[?page=]    published activities, newest first
 *   GET  /api/ap/followers         follower count
 *   GET  /api/ap/objects/:collection/:id   the current `Article`
 *   POST /api/ap/inbox             signed Follow / Undo / Delete (HTTP Signatures)
 * (`/api/ap`, outside the authenticated `/api/v1` chain and outside the
 * Studio admin-path scope.)
 * All answer 404 while the site has not enabled ActivityPub.
 *
 * Staff — `/api/v1/activitypub` (site admin):
 *   GET/PUT /settings (with the follower caps and refusals), GET /followers,
 *   DELETE /followers/:id, POST /sync
 */

import { Hono, type Context } from 'hono';
import { and, eq } from 'drizzle-orm';
import { apFollowers } from '@lumibase/database';
import type { AppEnv } from '../../env';
import { requireSiteAdmin } from '../../middleware/site-admin';
import { MemberError, memberErrorResponse } from '../members/errors';
import { withActivityPubInboxRateLimit } from '../../middleware/activitypub-rate-limit';
import { DEFAULT_FETCH_BUDGETS, handleInbox, readCappedText, type Fetcher } from './federation';
import { AP_CONTENT_TYPE, ActivityPubService, DEFAULT_FOLLOWER_LIMITS, apSettingsSchema, type ApSettingsView } from './service';

type C = Context<AppEnv>;

const MAX_INBOX_BYTES = 256 * 1024;

function envInt(
  c: C,
  name: 'LUMIBASE_AP_FETCH_PER_HOST' | 'LUMIBASE_AP_FETCH_GLOBAL' | 'LUMIBASE_AP_MAX_FOLLOWERS' | 'LUMIBASE_AP_MAX_FOLLOWERS_PER_HOST',
  fallback: number,
): number {
  const raw = c.env?.[name] ?? (typeof process !== 'undefined' ? process.env?.[name] : undefined);
  if (raw === undefined || raw === '') return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/** The deployment's follower caps (environment), which a site's own settings refine. */
const followerLimits = (c: C) => ({
  perSite: envInt(c, 'LUMIBASE_AP_MAX_FOLLOWERS', DEFAULT_FOLLOWER_LIMITS.perSite),
  perHost: envInt(c, 'LUMIBASE_AP_MAX_FOLLOWERS_PER_HOST', DEFAULT_FOLLOWER_LIMITS.perHost),
});

/** Settings for staff, with the deployment caps the site's own values fall back to. */
const staffView = (c: C, view: ApSettingsView) => {
  const caps = followerLimits(c);
  return { ...view, deploymentFollowerCaps: { perSite: caps.perSite, perDomain: caps.perHost } };
};

const tooLarge = (c: C) => c.json({ errors: [{ code: 'TOO_LARGE', message: 'Payload too large.' }] }, 413);

/** Test seam: outbound fetcher for actor lookups (defaults to the SSRF-guarded fetch). */
let inboxFetcher: Fetcher | undefined;
export function setActivityPubFetcherForTests(fetcher: Fetcher | undefined): void {
  inboxFetcher = fetcher;
}

function h(fn: (c: C) => Promise<Response>) {
  return async (c: C) => {
    try {
      return await fn(c);
    } catch (err) {
      return memberErrorResponse(c, err);
    }
  };
}

const service = (c: C) => new ActivityPubService({ db: c.get('db'), siteId: c.get('siteId'), keys: c.get('runtime')?.keys });

const ap = (c: C, body: unknown, status: 200 | 202 = 200) =>
  c.body(JSON.stringify(body), status, { 'content-type': `${AP_CONTENT_TYPE}; charset=utf-8`, 'cache-control': 'public, max-age=60' });

// ── Public ─────────────────────────────────────────────────────────────────

export const webfingerRouter = new Hono<AppEnv>();
webfingerRouter.get(
  '/',
  h(async (c) => {
    const svc = service(c);
    const doc = svc.webfinger(await svc.active(), c.req.query('resource'));
    if (!doc) throw new MemberError('NOT_FOUND', 404, 'Not found.');
    return c.body(JSON.stringify(doc), 200, { 'content-type': 'application/jrd+json; charset=utf-8', 'access-control-allow-origin': '*' });
  }),
);

export const activityPubPublicRouter = new Hono<AppEnv>();

activityPubPublicRouter.get(
  '/actor',
  h(async (c) => {
    const svc = service(c);
    return ap(c, svc.actorDocument(await svc.active()));
  }),
);

activityPubPublicRouter.get(
  '/outbox',
  h(async (c) => {
    const svc = service(c);
    return ap(c, await svc.outboxDocument(await svc.active(), c.req.query('page')));
  }),
);

activityPubPublicRouter.get(
  '/followers',
  h(async (c) => {
    const svc = service(c);
    return ap(c, await svc.followersDocument(await svc.active()));
  }),
);

activityPubPublicRouter.get(
  '/objects/:collection/:id',
  h(async (c) => {
    const svc = service(c);
    await svc.active();
    const doc = await svc.objectDocument(c.req.param('collection')!, c.req.param('id')!);
    if (!doc) throw new MemberError('NOT_FOUND', 404, 'Not found.');
    return ap(c, doc);
  }),
);

activityPubPublicRouter.post(
  '/inbox',
  withActivityPubInboxRateLimit(),
  h(async (c) => {
    const svc = service(c);
    const settings = await svc.active();
    const length = Number(c.req.header('content-length') ?? 0);
    if (length > MAX_INBOX_BYTES) return tooLarge(c);
    // Capped while streaming: a chunked body is never buffered past the limit.
    const body = await readCappedText(c.req.raw.body, MAX_INBOX_BYTES);
    if (body === null) return tooLarge(c);
    const url = new URL(c.req.url);
    const runtime = c.get('runtime');
    const outcome = await handleInbox({
      service: svc,
      baseUrl: settings.baseUrl,
      method: 'POST',
      path: url.pathname + url.search,
      getHeader: (name) => c.req.header(name) ?? null,
      body,
      fetcher: inboxFetcher,
      cache: runtime?.cache,
      rateLimiter: runtime?.rateLimiter,
      budgets: {
        perHost: envInt(c, 'LUMIBASE_AP_FETCH_PER_HOST', DEFAULT_FETCH_BUDGETS.perHost),
        global: envInt(c, 'LUMIBASE_AP_FETCH_GLOBAL', DEFAULT_FETCH_BUDGETS.global),
      },
      clientIp: c.get('ip') ?? null,
      failClosed: (c.env?.LUMIBASE_RATE_LIMIT_FAIL_CLOSED ?? (typeof process !== 'undefined' ? process.env?.LUMIBASE_RATE_LIMIT_FAIL_CLOSED : undefined)) === 'true',
      limits: followerLimits(c),
    });
    if (outcome.status === 202) return c.body(null, 202);
    if (outcome.status === 503 || outcome.status === 429) {
      return c.json({ errors: [{ code: outcome.reason, message: 'Try again later.' }] }, outcome.status, { 'retry-after': String(outcome.retryAfterSeconds) });
    }
    return c.json({ errors: [{ code: outcome.reason, message: 'Request refused.' }] }, outcome.status);
  }),
);

// ── Staff ──────────────────────────────────────────────────────────────────

export const activityPubAdminRouter = new Hono<AppEnv>();
activityPubAdminRouter.use('*', requireSiteAdmin());

activityPubAdminRouter.get(
  '/settings',
  h(async (c) => c.json({ data: staffView(c, await service(c).settings()) })),
);

activityPubAdminRouter.put(
  '/settings',
  h(async (c) => {
    const patch = apSettingsSchema.parse(await c.req.json().catch(() => ({})));
    return c.json({ data: staffView(c, await service(c).updateSettings(patch)) });
  }),
);

activityPubAdminRouter.get(
  '/followers',
  h(async (c) => c.json({ data: await service(c).followers() })),
);

activityPubAdminRouter.delete(
  '/followers/:id',
  h(async (c) => {
    const rows = await c
      .get('db')
      .delete(apFollowers)
      .where(and(eq(apFollowers.siteId, c.get('siteId')), eq(apFollowers.id, c.req.param('id')!)))
      .returning({ id: apFollowers.id });
    if (!rows.length) throw new MemberError('NOT_FOUND', 404, 'Follower not found.');
    return c.json({ data: null });
  }),
);

/** Publish pending changes now instead of waiting for the next tick. */
activityPubAdminRouter.post(
  '/sync',
  h(async (c) => c.json({ data: await service(c).sync() })),
);
