/**
 * Agent notification broadcaster (push-noti feature).
 *
 * A single fan-out point for the operational events a human operator wants to
 * hear about the moment they happen: HITL approvals, L3 veto windows, agent
 * incidents, and goal/run status changes. It pushes through two transports:
 *
 *   1. In-app realtime — the per-site `SiteRoom` Durable Object broadcasts a
 *      `notification` frame to every connected Studio session. Cloudflare-only;
 *      a no-op (graceful) when the DO namespace isn't bound (Docker / tests /
 *      background contexts without a request env).
 *   2. Web Push — encrypted delivery to every stored `push_subscriptions` row
 *      for the site, so an operator is reached even with the tab closed.
 *      Active only when VAPID keys are configured.
 *
 * Both transports are best-effort and fully isolated: a failure in either (or
 * the absence of either) never propagates to the caller. Producers call
 * {@link emitAgentNotification} after their DB write commits; the existing
 * 60s Mission-Control inbox poll remains the fallback when neither transport
 * is available, so no event is ever lost — only its latency changes.
 */

import { pushSubscriptions, type Database } from '@lumibase/database';
import { and, desc, eq, inArray, isNotNull } from 'drizzle-orm';
import { readVapidKeys, sendWebPush, type VapidKeys } from './web-push';
import { EffectiveCapabilityService } from '../../services/effective-capability-service';
import { itemServiceForPrincipal } from '../../services/item-service-factory';
import { environmentNotificationsAllowed } from '../../services/environments/isolation';

/** The operational event classes that produce a notification. */
export type AgentNotificationKind = 'approval' | 'veto' | 'question' | 'incident' | 'goal' | 'run' | 'test';

export type AgentNotificationSeverity = 'info' | 'warning' | 'critical';

/**
 * Wire shape delivered to clients (in-app frame `notification` field, and the
 * Web Push JSON body). Kept flat and JSON-serialisable so the service worker
 * and the Studio panel can consume it without translation.
 */
export interface AgentNotification {
  /** Stable id for client-side dedupe across the two transports. */
  id: string;
  kind: AgentNotificationKind;
  severity: AgentNotificationSeverity;
  title: string;
  body: string;
  /** Admin-relative deep link, e.g. `/mission-control/inbox?entry=approval:<id>`. */
  deepLink?: string;
  /** Source entity id (approval/incident/goal/run id) for client dedupe. */
  entityId: string;
  /** ISO-8601 UTC timestamp of when the event was emitted. */
  ts: string;
}

/** What a producer supplies; `id`/`ts` are filled in by the broadcaster. */
export type AgentNotificationInput = Omit<AgentNotification, 'id' | 'ts'>;

export interface EmitNotificationDeps {
  db: Database;
  /**
   * The system connection, for who may use Studio. Under RLS enforcement a
   * site-scoped `db` does not see organization memberships, so an administrator
   * who has the site through the organization would look like an outsider.
   * Leave out when `db` is the system connection itself.
   */
  authorizationDb?: Database;
  siteId: string;
  /** SiteRoom DO namespace (Cloudflare only). Omit to skip in-app delivery. */
  doNamespace?: DurableObjectNamespace;
  /** Pre-resolved VAPID keys; when omitted they are read from {@link env}. */
  vapid?: VapidKeys | null;
  /** Loose env bag used to resolve VAPID keys when {@link vapid} is absent. */
  env?: Record<string, string | undefined>;
}

/** A bound notifier callback threaded into services that only hold `db`+`siteId`. */
export type AgentNotifier = (input: AgentNotificationInput) => void;

function randomId(): string {
  // crypto.randomUUID is available on Workers and Node 18+.
  try {
    return crypto.randomUUID();
  } catch {
    return `n_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  }
}

/**
 * Fan a single notification out to in-app + Web Push transports. Fire-and-
 * forget friendly: callers may `void emitAgentNotification(...)`. Resolves once
 * both transports have settled; never rejects.
 */
export async function emitAgentNotification(
  deps: EmitNotificationDeps,
  input: AgentNotificationInput,
): Promise<void> {
  const notification: AgentNotification = {
    ...input,
    id: randomId(),
    ts: new Date().toISOString(),
  };

  await Promise.allSettled([
    publishInApp(deps, notification),
    publishWebPush(deps, notification),
  ]);
}

async function publishInApp(deps: EmitNotificationDeps, notification: AgentNotification): Promise<void> {
  if (!deps.doNamespace) return;
  try {
    const id = deps.doNamespace.idFromName(deps.siteId);
    const stub = deps.doNamespace.get(id);
    await stub.fetch(
      new Request('https://internal/publish-notification', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'notification', notification }),
      }),
    );
  } catch (err) {
    console.error('[agent-notifications] in-app publish failed', {
      siteId: deps.siteId,
      kind: notification.kind,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * The subscriptions of people who may use Studio on this site now. Access can
 * end after a browser subscribed, so it is asked at every send.
 */
export async function staffSubscriptions<T extends { userId: string | null }>(
  deps: Pick<EmitNotificationDeps, 'db' | 'authorizationDb' | 'siteId'>,
  subs: T[],
  /** Epoch ms after which nobody else is looked up. Who was not looked up gets nothing. */
  until = Number.POSITIVE_INFINITY,
): Promise<T[]> {
  const people = [...new Set(subs.flatMap(({ userId }) => (userId ? [userId] : [])))];
  const capabilities = new EffectiveCapabilityService({ db: deps.db, authorizationDb: deps.authorizationDb, siteId: deps.siteId });
  const staff = new Set<string>();
  for (const [index, userId] of people.entries()) {
    if (Date.now() > until) {
      console.warn('[agent-notifications] staff lookup stopped at its time limit', { siteId: deps.siteId, checked: index, of: people.length });
      break;
    }
    const grant = await capabilities.resolve({ type: 'user', userId, siteId: deps.siteId });
    if (!grant.allowed) continue;
    const access = await itemServiceForPrincipal({ db: deps.db, siteId: deps.siteId, userId }, grant.permissionContext).principalAccess();
    if (access.unlimited || access.appAccess) staff.add(userId);
  }
  return subs.filter(({ userId }) => userId !== null && staff.has(userId));
}

/** Most subscriptions one notification is sent to; the subscribe route holds a site to the same number. */
export const PUSH_FANOUT_MAX = 500;
/** Push requests in flight at once for one notification. */
export const PUSH_SEND_CONCURRENCY = 8;
/** Longest one notification spends on Web Push before it leaves the rest unsent. */
const PUSH_FANOUT_BUDGET_MS = 25_000;

/**
 * Everyone's newest subscription first, then everyone's second, and so on.
 * Endpoints that never answer cost their timeout each; in this order one
 * person's slow endpoints cannot use the time before the others had a turn.
 */
export function roundRobinByUser<T extends { userId: string | null }>(newestFirst: T[]): T[] {
  const turn = new Map<string | null, number>();
  return newestFirst
    .map((sub, index) => {
      const n = turn.get(sub.userId) ?? 0;
      turn.set(sub.userId, n + 1);
      return { sub, n, index };
    })
    .sort((a, b) => a.n - b.n || a.index - b.index)
    .map(({ sub }) => sub);
}

async function publishWebPush(deps: EmitNotificationDeps, notification: AgentNotification): Promise<void> {
  const vapid = deps.vapid ?? readVapidKeys(deps.env ?? {});
  if (!vapid) return;
  // Content Environments (#853, Req 4.3): an environment sends no push until
  // its admin turns `environments.sideEffects.notifications` on.
  if (!(await environmentNotificationsAllowed(deps.db, deps.siteId))) return;

  // The clock covers the lookup of who is staff as well as the sends.
  const started = Date.now();
  let subs: Array<{ id: string; userId: string | null; endpoint: string; p256dh: string; auth: string }>;
  try {
    subs = await deps.db
      .select({
        id: pushSubscriptions.id,
        userId: pushSubscriptions.userId,
        endpoint: pushSubscriptions.endpoint,
        p256dh: pushSubscriptions.p256dh,
        auth: pushSubscriptions.auth,
      })
      .from(pushSubscriptions)
      .where(and(eq(pushSubscriptions.siteId, deps.siteId), isNotNull(pushSubscriptions.userId)))
      // The route stores no more than this per site; the newest win if older rows exceed it.
      .orderBy(desc(pushSubscriptions.updatedAt))
      .limit(PUSH_FANOUT_MAX);
    subs = roundRobinByUser(await staffSubscriptions(deps, subs, started + PUSH_FANOUT_BUDGET_MS / 2));
  } catch (err) {
    console.error('[agent-notifications] subscription lookup failed', {
      siteId: deps.siteId,
      err: err instanceof Error ? err.message : String(err),
    });
    return;
  }
  if (subs.length === 0) return;

  const payloadJson = JSON.stringify(notification);
  const expiredIds: string[] = [];

  // A few at a time, and for a bounded time in all: one notification must not
  // open a connection per subscriber at once, nor hold its caller for as long
  // as the slowest push services take one after another.
  let next = 0;
  const worker = async () => {
    while (next < subs.length && Date.now() - started < PUSH_FANOUT_BUDGET_MS) {
      const sub = subs[next++]!;
      const result = await sendWebPush(sub, payloadJson, vapid);
      if (result.expired) expiredIds.push(sub.id);
    }
  };
  await Promise.allSettled(Array.from({ length: Math.min(PUSH_SEND_CONCURRENCY, subs.length) }, worker));
  if (next < subs.length) {
    console.warn('[agent-notifications] web push stopped at its time limit', { siteId: deps.siteId, sent: next, of: subs.length });
  }

  // Prune subscriptions the push service reported as gone (404/410), and rows
  // whose endpoint the server will not send to.
  if (expiredIds.length > 0) {
    await deps.db
      .delete(pushSubscriptions)
      .where(and(eq(pushSubscriptions.siteId, deps.siteId), inArray(pushSubscriptions.id, expiredIds)))
      .catch(() => undefined);
  }
}
