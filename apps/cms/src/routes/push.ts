/**
 * Web Push subscription management (push-noti feature).
 *
 *   GET    /api/v1/push/vapid-public-key  — the application server public key
 *                                           the browser needs to subscribe.
 *   POST   /api/v1/push/subscriptions     — upsert the caller's PushSubscription.
 *   DELETE /api/v1/push/subscriptions     — remove a subscription by endpoint.
 *
 * Studio access only (`STUDIO_ACCESS_PATH_PREFIXES`): the notifications are for
 * staff. Sending a test needs a site admin.
 *
 * Mounted under the authenticated + tenant-scoped `/api/v1` sub-app, so
 * `c.get('siteId')` and `c.get('auth')` are always populated. Subscriptions are
 * per (site, endpoint); a re-subscribe from the same browser upserts in place.
 */

import { pushSubscriptions, type Database } from '@lumibase/database';
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../env';
import { systemDbFor } from '../middleware/db';
import { requireSiteAdmin } from '../middleware/site-admin';
import { PUSH_FANOUT_MAX, emitAgentNotification, staffSubscriptions } from '../modules/notifications/agent-notifications';
import { PUSH_ENDPOINT_MAX_LENGTH, pushEndpointProblem } from '../modules/notifications/web-push';

export const pushRouter = new Hono<AppEnv>();

function vapidPublicKey(c: { env?: Record<string, unknown> }): string | undefined {
  return (
    (c.env?.VAPID_PUBLIC_KEY as string | undefined) ||
    (typeof process !== 'undefined' ? process.env.VAPID_PUBLIC_KEY : undefined)
  );
}

function realtimeAvailable(c: { env?: Record<string, unknown> }): boolean {
  return Boolean(c.env?.SITE_ROOM);
}

async function siteSubscriptionCount(
  db: AppEnv['Variables']['db'],
  siteId: string,
): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(pushSubscriptions)
    .where(eq(pushSubscriptions.siteId, siteId));
  return row?.n ?? 0;
}

pushRouter.get('/vapid-public-key', async (c) => {
  const publicKey = vapidPublicKey(c as never);
  if (!publicKey) {
    return c.json(
      { errors: [{ code: 'PUSH_NOT_CONFIGURED', message: 'VAPID keys not configured' }] },
      404,
    );
  }
  return c.json({ data: { publicKey } });
});

/**
 * Per-tenant push status — drives the Studio Settings → Notifications "check"
 * panel. Everything reported is scoped to the active site: the VAPID key is a
 * deployment-wide shared resource (same for every tenant), but the
 * subscription count and realtime availability describe this tenant only.
 */
pushRouter.get('/status', async (c) => {
  const siteId = c.get('siteId');
  const db = c.get('db');
  return c.json({
    data: {
      vapidConfigured: Boolean(vapidPublicKey(c as never)),
      realtimeAvailable: realtimeAvailable(c as never),
      subscriptions: await siteSubscriptionCount(db, siteId),
    },
  });
});

/**
 * Verify delivery for the current tenant: fan a one-off `test` notification out
 * over both transports (in-app SiteRoom + Web Push to this site's enrolled
 * browsers). The operator sees it land; the response reports what was attempted.
 * Strictly site-scoped — never touches another tenant's subscriptions.
 */
pushRouter.post('/test', requireSiteAdmin(), async (c) => {
  const siteId = c.get('siteId');
  const db = c.get('db');
  const envBag = (c.env ?? {}) as unknown as Record<string, unknown>;
  const doNamespace = envBag['SITE_ROOM'] as DurableObjectNamespace | undefined;
  const env = {
    ...(typeof process !== 'undefined' ? process.env : {}),
    ...(envBag as Record<string, string | undefined>),
  };

  const subscriptions = await siteSubscriptionCount(db, siteId);

  await emitAgentNotification(
    { db, authorizationDb: systemDbFor(c), siteId, doNamespace, env },
    {
      kind: 'test',
      severity: 'info',
      title: 'Test notification',
      body: 'Push notifications are working for this site.',
      deepLink: '/settings/notifications',
      entityId: `test-${siteId}`,
    },
  );

  return c.json({
    data: {
      dispatched: true,
      vapidConfigured: Boolean(vapidPublicKey(c as never)),
      realtimeAvailable: realtimeAvailable(c as never),
      subscriptions,
    },
  });
});

/**
 * Browsers one person may have enrolled on one site. A browser that subscribes
 * again gets a new endpoint and the old row is only removed once its push
 * service says it is gone, so the oldest rows make room for a new one.
 */
export const PUSH_SUBSCRIPTIONS_PER_USER = 10;
/**
 * Subscriptions one site may hold. Every notification is sent to all of them,
 * so this is also the most requests one notification makes.
 */
export const PUSH_SUBSCRIPTIONS_PER_SITE = PUSH_FANOUT_MAX;
/** How many of a full site's oldest subscriptions are checked for an owner who gets no notifications. */
const PUSH_EVICTION_WINDOW = 50;

/**
 * Make room on a full site: of its oldest subscriptions, remove those nothing is
 * sent to, because they have no user or their user may not use Studio.
 */
async function removeUnusedSubscriptions(db: Database, authorizationDb: Database, siteId: string): Promise<void> {
  const oldest = await db
    .select({ id: pushSubscriptions.id, userId: pushSubscriptions.userId })
    .from(pushSubscriptions)
    .where(eq(pushSubscriptions.siteId, siteId))
    .orderBy(asc(pushSubscriptions.updatedAt), asc(pushSubscriptions.id))
    .limit(PUSH_EVICTION_WINDOW);
  const used = new Set((await staffSubscriptions({ db, authorizationDb, siteId }, oldest)).map((row) => row.id));
  const unused = oldest.filter((row) => !used.has(row.id)).map((row) => row.id);
  if (unused.length === 0) return;
  await db.delete(pushSubscriptions).where(and(eq(pushSubscriptions.siteId, siteId), inArray(pushSubscriptions.id, unused)));
}

const subscriptionSchema = z.object({
  endpoint: z.string().url().max(PUSH_ENDPOINT_MAX_LENGTH),
  // A P-256 point is 87 characters of base64url and the auth secret 22.
  keys: z.object({
    p256dh: z.string().min(1).max(256),
    auth: z.string().min(1).max(256),
  }),
});

pushRouter.post('/subscriptions', async (c) => {
  const siteId = c.get('siteId');
  const db = c.get('db');
  const auth = c.get('auth');
  const parsed = subscriptionSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json(
      { errors: [{ code: 'VALIDATION', message: 'Invalid subscription payload' }] },
      400,
    );
  }
  const { endpoint, keys } = parsed.data;
  // The server will POST to this URL: only a public https address is stored.
  const problem = pushEndpointProblem(endpoint);
  if (problem) {
    return c.json({ errors: [{ code: 'PUSH_ENDPOINT_NOT_ALLOWED', message: problem }] }, 400);
  }
  const userId = auth?.userId ?? null;
  const userAgent = c.req.header('user-agent')?.slice(0, 512) ?? null;

  // Upsert on (site_id, endpoint): a browser re-subscribing rotates its keys.
  const [existing] = await db
    .select({ id: pushSubscriptions.id })
    .from(pushSubscriptions)
    .where(and(eq(pushSubscriptions.siteId, siteId), eq(pushSubscriptions.endpoint, endpoint)));

  if (existing) {
    const [row] = await db
      .update(pushSubscriptions)
      .set({ p256dh: keys.p256dh, auth: keys.auth, userId, userAgent, updatedAt: new Date() })
      .where(and(eq(pushSubscriptions.siteId, siteId), eq(pushSubscriptions.id, existing.id)))
      .returning({ id: pushSubscriptions.id });
    return c.json({ data: { id: row!.id } });
  }

  // A new row. This person's oldest ones make room first; then the site's limit
  // decides. One subscribe at a time per site: without the lock, requests sent
  // together would all read the same count and pass both limits.
  //
  // A full site is tidied before the lock, not under it: that looks people up on
  // the system connection, which may be this same pool. Requests waiting for the
  // lock hold the pool's connections, so whoever has the lock must not need
  // another one.
  if ((await siteSubscriptionCount(db, siteId)) >= PUSH_SUBSCRIPTIONS_PER_SITE) {
    await removeUnusedSubscriptions(db, systemDbFor(c), siteId);
  }
  const id = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`push-subscriptions:${siteId}`}, 0))`);
    // The same browser may have subscribed while this request waited.
    const [raced] = await tx
      .select({ id: pushSubscriptions.id })
      .from(pushSubscriptions)
      .where(and(eq(pushSubscriptions.siteId, siteId), eq(pushSubscriptions.endpoint, endpoint)));
    if (raced) return raced.id;
    const mine = await tx
      .select({ id: pushSubscriptions.id })
      .from(pushSubscriptions)
      .where(
        and(eq(pushSubscriptions.siteId, siteId), userId === null ? isNull(pushSubscriptions.userId) : eq(pushSubscriptions.userId, userId)),
      )
      .orderBy(asc(pushSubscriptions.updatedAt), asc(pushSubscriptions.id));
    const replaced = mine.slice(0, Math.max(0, mine.length - PUSH_SUBSCRIPTIONS_PER_USER + 1)).map((row) => row.id);
    if (replaced.length > 0) {
      await tx.delete(pushSubscriptions).where(and(eq(pushSubscriptions.siteId, siteId), inArray(pushSubscriptions.id, replaced)));
    }
    if ((await siteSubscriptionCount(tx as unknown as Database, siteId)) >= PUSH_SUBSCRIPTIONS_PER_SITE) return null;
    const [row] = await tx
      .insert(pushSubscriptions)
      .values({ siteId, userId, endpoint, p256dh: keys.p256dh, auth: keys.auth, userAgent })
      .returning({ id: pushSubscriptions.id });
    return row!.id;
  });
  if (id === null) {
    return c.json(
      {
        errors: [
          {
            code: 'PUSH_SUBSCRIPTION_LIMIT',
            message: `This site already has ${PUSH_SUBSCRIPTIONS_PER_SITE} push subscriptions. Turn notifications off in a browser that no longer needs them, then try again.`,
          },
        ],
      },
      409,
    );
  }
  return c.json({ data: { id } }, 201);
});

const unsubscribeSchema = z.object({ endpoint: z.string().url().max(PUSH_ENDPOINT_MAX_LENGTH) });

pushRouter.delete('/subscriptions', async (c) => {
  const siteId = c.get('siteId');
  const db = c.get('db');
  const parsed = unsubscribeSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ errors: [{ code: 'VALIDATION', message: 'Invalid payload' }] }, 400);
  }
  await db
    .delete(pushSubscriptions)
    .where(
      and(
        eq(pushSubscriptions.siteId, siteId),
        eq(pushSubscriptions.endpoint, parsed.data.endpoint),
      ),
    );
  return c.json({ data: null });
});
