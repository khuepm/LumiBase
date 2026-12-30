/**
 * Change Feed dispatcher — the outbox relay (Req 4.1, 4.4, 4.5, 4.7).
 *
 * One subscription is one strictly-sequential lane: batches of up to
 * `batchSize` events are read after the checkpoint (with the same 2s safety
 * lag as the pull API), delivered through the kind's sender, and the cursor
 * advances ONLY on success — a failed batch never skips events (P6). A batch
 * retries with exponential backoff (30s·2^n, `MAX_DELIVERY_ATTEMPTS` total);
 * exhausting retries bumps `consecutive_failures`, and at
 * `DEAD_FAILURE_THRESHOLD` the subscription flips to `dead` with exactly one
 * notification (P7 / design §3.2).
 *
 * Correctness never depends on the queue: the queue trigger is a latency
 * optimization, the 30s sweep is the backstop, and `POST .../dispatch` is
 * the no-queue fallback (Req 4.7). Everything DB-shaped sits behind small
 * ports so P6/P7 run in-memory.
 */

import { and, eq, exists, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import {
  cdcChangeEvents,
  cdcDeliveries,
  cdcSubscriptions,
  sites,
  webhooks,
  type Database,
} from '@lumibase/database';
import {
  CDC_FEED_SCHEMA_VERSION,
  cdcEventType,
  encodeCdcCursor,
  type CdcActorType,
  type CdcCursor,
  type CdcEventEnvelope,
  type CdcOperation,
  type CdcResource,
  type CdcSource,
} from '@lumibase/contracts/schemas';
import type { CacheProvider, QueueProvider } from '@lumibase/runtime';
import {
  eventKeyset,
  SAFETY_LAG_MS,
  type CdcEventStore,
  type StoredChangeEvent,
} from './feed-reader';
import { compareKeyset } from './subscription-state';
import { WebhookSender, type WebhookSendOutcome } from './webhook-sender';
import type { SiteWorkGate } from '../../../platform/tenant-state';
import { isEnvironmentSite } from '../../../services/environments/isolation';
import { forEachSiteDatabase, jobDbFor } from '../../../platform/database';
import { inSiteScope, type SiteScope } from '../../../platform/site-scope';

export const CDC_DISPATCH_QUEUE = 'cdc-dispatch';
export const DISPATCH_BATCH_SIZE = 100;
export const MAX_DELIVERY_ATTEMPTS = 5;
export const RETRY_BASE_DELAY_MS = 30_000;
export const DEAD_FAILURE_THRESHOLD = 10;
export const SWEEP_INTERVAL_MS = 30_000;
/** Sites one sweep serves side by side. */
export const SWEEP_CONCURRENCY = 20;
/**
 * Lanes of one site that run at once in this process, whichever sweep, queue
 * job or overlapping pass started them. Each lane holds a batch of up to
 * `DISPATCH_BATCH_SIZE` events with their snapshots for as long as it retries
 * (minutes), so without the limit every 30s sweep would add lanes on top of
 * the ones still backing off. The limit is per process: a second instance has
 * its own.
 */
export const SITE_LANE_CONCURRENCY = 5;
/**
 * Of those, the lanes that may belong to subscriptions that are failing. The
 * other slots stay free for healthy consumers (Req 5.4).
 */
export const SITE_FAILING_LANE_CONCURRENCY = 2;
/**
 * A slot is a lease. A lane renews it before every delivery attempt; the
 * longest it then goes without renewing is one backoff sleep (240s) plus one
 * delivery. A lane that never comes back, because the runtime ended the
 * invocation it ran in (Cloudflare Workers) while the isolate lived on, loses
 * its slot when the lease runs out instead of holding it for good.
 */
export const SITE_LANE_LEASE_MS = 6 * 60_000;
/**
 * TTL of the cross-process lane lock, refreshed with the lease before every
 * attempt. It has to outlast the longest backoff sleep (240s); it used to be
 * 60s and was never refreshed, so a second lane took over a batch that was
 * still being retried. A lane that dies leaves its lock for this long.
 */
const LANE_LOCK_TTL_S = SITE_LANE_LEASE_MS / 1_000;
/** How long a subscription that just failed is treated as failing by this process. */
const SUSPECT_MS = 10 * 60_000;
/** How long the turn of a failing lane is remembered once there are many of them. */
const FAILING_TURN_MEMORY_MS = 60 * 60_000;

interface LaneLease {
  siteId: string;
  subscriptionId: string;
  failing: boolean;
  expiresAtMs: number;
}

/** One lane's slot. */
export interface LanePermit {
  /**
   * Extends the lease; call before each delivery attempt. False when the
   * lease ran out and the slot was given away: the lane has to stop.
   */
  renew(): boolean;
  /**
   * The lane's consumer just failed: move the slot to the failing kind.
   * False when the site has no failing slot free, or the lease ran out; the
   * lane then has to stop and leave the retries to a later pass.
   */
  markFailing(): boolean;
  release(): void;
}

/** Lanes running per site, shared by every dispatcher of this process. */
export class SiteLaneLimiter {
  private readonly leases = new Set<LaneLease>();
  private readonly suspects = new Map<string, number>();
  /** When each failing lane last got a slot; entries expire with the suspects. */
  private readonly failingTurns = new Map<string, number>();

  constructor(
    private readonly limit = SITE_LANE_CONCURRENCY,
    private readonly failingLimit = SITE_FAILING_LANE_CONCURRENCY,
    private readonly leaseMs = SITE_LANE_LEASE_MS,
    private readonly now: () => number = Date.now,
  ) {}

  private count(siteId: string, subscriptionId?: string): { total: number; failing: number; sameLane: boolean } {
    const nowMs = this.now();
    let total = 0;
    let failing = 0;
    let sameLane = false;
    for (const lease of this.leases) {
      if (lease.expiresAtMs <= nowMs) {
        this.leases.delete(lease);
      } else if (lease.siteId === siteId) {
        total += 1;
        if (lease.failing) failing += 1;
        if (lease.subscriptionId === subscriptionId) sameLane = true;
      }
    }
    return { total, failing, sameLane };
  }

  private live(lease: LaneLease): boolean {
    return this.leases.has(lease) && lease.expiresAtMs > this.now();
  }

  /** Whether this process saw the subscription fail recently. */
  isSuspect(siteId: string, subscriptionId: string): boolean {
    const key = `${siteId}:${subscriptionId}`;
    const until = this.suspects.get(key);
    if (until === undefined) return false;
    if (until > this.now()) return true;
    this.suspects.delete(key);
    return false;
  }

  /** When the subscription last held a failing slot in this process; 0 when it did not. */
  lastFailingTurn(siteId: string, subscriptionId: string): number {
    return this.failingTurns.get(`${siteId}:${subscriptionId}`) ?? 0;
  }

  private noteFailingTurn(siteId: string, subscriptionId: string): void {
    if (this.failingTurns.size >= 10_000) {
      const oldest = this.now() - FAILING_TURN_MEMORY_MS;
      for (const [key, at] of this.failingTurns) if (at <= oldest) this.failingTurns.delete(key);
      if (this.failingTurns.size >= 10_000) this.failingTurns.clear();
    }
    this.failingTurns.set(`${siteId}:${subscriptionId}`, this.now());
  }

  /**
   * Takes a slot for the lane, or returns null when its site has none free or
   * the subscription already has a lane in this process.
   */
  tryAcquire(siteId: string, subscriptionId: string, failing: boolean): LanePermit | null {
    const used = this.count(siteId, subscriptionId);
    if (used.sameLane) return null;
    if (used.total >= this.limit) return null;
    if (failing && used.failing >= this.failingLimit) return null;
    const lease: LaneLease = { siteId, subscriptionId, failing, expiresAtMs: this.now() + this.leaseMs };
    this.leases.add(lease);
    if (failing) this.noteFailingTurn(siteId, subscriptionId);
    return {
      renew: () => {
        // An expired lease was given away; taking it back could exceed the limit.
        if (!this.live(lease)) return false;
        lease.expiresAtMs = this.now() + this.leaseMs;
        return true;
      },
      markFailing: () => {
        const nowMs = this.now();
        if (this.suspects.size >= 10_000) {
          for (const [key, until] of this.suspects) if (until <= nowMs) this.suspects.delete(key);
        }
        this.suspects.set(`${siteId}:${subscriptionId}`, nowMs + SUSPECT_MS);
        if (!this.live(lease)) return false;
        if (lease.failing) return true;
        if (this.count(siteId).failing >= this.failingLimit) return false;
        lease.failing = true;
        this.noteFailingTurn(siteId, subscriptionId);
        return true;
      },
      release: () => {
        this.leases.delete(lease);
      },
    };
  }

  running(siteId: string): number {
    return this.count(siteId).total;
  }
}

const processLaneLimiter = new SiteLaneLimiter();

/** Delay before retry attempt `attempt` (attempt 2 → 30s, 3 → 60s, …). Pure — P7. */
export function retryDelayMs(attempt: number, baseMs = RETRY_BASE_DELAY_MS): number {
  return baseMs * 2 ** (attempt - 2);
}

export interface DispatchableSubscription {
  id: string;
  siteId: string;
  name: string;
  kind: 'webhook' | 'extension';
  collections: string[];
  operations: CdcOperation[];
  payloadMode: 'reference' | 'snapshot';
  cursor: CdcCursor | null;
  consecutiveFailures: number;
  webhookId: string | null;
  extensionName: string | null;
}

/** Mutation port over the subscription rows the dispatcher touches. */
export interface SubscriptionDispatchStore {
  listDispatchable(siteId: string): Promise<DispatchableSubscription[]>;
  getDispatchable(siteId: string, id: string): Promise<DispatchableSubscription | null>;
  /**
   * Success path: checkpoint forward, failures reset (Req 4.4). Moves it only
   * from `from`, the cursor this lane read after: a replay or another lane may
   * have moved it during the delivery, and their value stands. Returns whether
   * the lane may go on (checkpoint moved and subscription still active).
   */
  advanceCursor(siteId: string, id: string, keyset: CdcCursor, from: CdcCursor | null): Promise<boolean>;
  /** Failure path: returns the NEW consecutive-failure count. */
  recordFailure(siteId: string, id: string): Promise<number>;
  markDead(siteId: string, id: string): Promise<void>;
  /** Sites with at least one active webhook/extension subscription (sweep). */
  listActiveSiteIds(): Promise<string[]>;
  /** Sites with stored events or delivery logs, whatever consumes them (retention). */
  listStoredSiteIds(): Promise<string[]>;
}

export interface DeliveryLogEntry {
  siteId: string;
  subscriptionId: string;
  eventIdFrom: string;
  eventIdTo: string;
  eventCount: number;
  attempt: number;
  status: 'success' | 'failed';
  httpStatus: number | null;
  errorMessage: string | null;
  durationMs: number;
}

export interface DeliveryLogStore {
  record(entry: DeliveryLogEntry): Promise<void>;
}

/** A kind-specific transport (webhook now; extension lands in Phase E). */
export interface EnvelopeSender {
  deliver(
    subscription: DispatchableSubscription,
    envelopes: CdcEventEnvelope[],
  ): Promise<WebhookSendOutcome>;
}

export interface DeadSubscriptionNotice {
  siteId: string;
  subscriptionId: string;
  name: string;
  consecutiveFailures: number;
}

export interface DispatcherDeps {
  eventStore: CdcEventStore;
  subscriptions: SubscriptionDispatchStore;
  deliveryLog: DeliveryLogStore;
  senders: Partial<Record<'webhook' | 'extension', EnvelopeSender>>;
  /** Exactly-once-per-transition dead alert (Req 8.2). Default: stderr JSON. */
  notifyDead?: (notice: DeadSubscriptionNotice) => Promise<void> | void;
  /** Best-effort per-subscription lock (overlap is harmless, just wasteful). */
  cache?: CacheProvider;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  batchSize?: number;
  /** Per-site lane slots; default: one limiter for the whole process. */
  laneLimiter?: SiteLaneLimiter;
  maxAttempts?: number;
  retryBaseMs?: number;
  safetyLagMs?: number;
}

export function buildEnvelope(
  event: StoredChangeEvent,
  payloadMode: 'reference' | 'snapshot',
): CdcEventEnvelope {
  return {
    id: event.id,
    type: cdcEventType((event.resource as CdcResource | undefined) ?? 'item', event.operation, event.collection),
    schemaVersion: event.schemaVersion ?? CDC_FEED_SCHEMA_VERSION,
    siteId: event.siteId,
    collection: event.collection,
    itemId: event.itemId,
    operation: event.operation,
    occurredAt: event.occurredAt.toISOString(),
    actor: {
      type: event.actorType as CdcActorType,
      ...(event.actorId ? { id: event.actorId } : {}),
    },
    source: event.source as CdcSource,
    ...(event.changedFields?.length ? { changedFields: event.changedFields } : {}),
    ...(payloadMode === 'snapshot' && event.payload ? { data: event.payload } : {}),
    cursor: encodeCdcCursor(eventKeyset(event)),
  };
}

export class CdcDispatcher {
  constructor(private readonly deps: DispatcherDeps) {}

  private now(): Date {
    return (this.deps.now ?? (() => new Date()))();
  }

  private async sleep(ms: number): Promise<void> {
    await (this.deps.sleep ?? ((m: number) => new Promise((r) => setTimeout(r, m))))(ms);
  }

  async dispatchSite(siteId: string): Promise<void> {
    const subs = await this.deps.subscriptions.listDispatchable(siteId);
    // A few lanes side by side: a consumer that is down backs off for minutes
    // and must not hold up the others (Req 5.4). Healthy lanes go first. A lane
    // that finds no free slot for its site is left for a later pass.
    const limiter = this.deps.laneLimiter ?? processLaneLimiter;
    const failing = (sub: DispatchableSubscription) =>
      sub.consecutiveFailures > 0 || limiter.isSuspect(siteId, sub.id);
    // Failing lanes take turns, the one that waited longest first. In a fixed
    // order the same two consumers that stay down would take both failing slots
    // pass after pass, and one that has recovered would wait until they are dead.
    const turn = (sub: DispatchableSubscription) => (failing(sub) ? limiter.lastFailingTurn(siteId, sub.id) : 0);
    const queue = [...subs].sort((a, b) => Number(failing(a)) - Number(failing(b)) || turn(a) - turn(b));
    const next = (): { sub: DispatchableSubscription; permit: LanePermit } | null => {
      for (let sub = queue.shift(); sub !== undefined; sub = queue.shift()) {
        const permit = limiter.tryAcquire(siteId, sub.id, failing(sub));
        if (permit) return { sub, permit };
      }
      return null;
    };
    await Promise.all(
      Array.from({ length: Math.min(SITE_LANE_CONCURRENCY, queue.length) }, async () => {
        for (let lane = next(); lane !== null; lane = next()) {
          try {
            await this.dispatchSubscription(lane.sub, lane.permit);
          } finally {
            lane.permit.release();
          }
        }
      }),
    );
  }

  /** On demand, for one subscription: outside the per-site lane limit. */
  async dispatchSubscriptionById(siteId: string, id: string): Promise<boolean> {
    const sub = await this.deps.subscriptions.getDispatchable(siteId, id);
    if (!sub || !this.deps.senders[sub.kind]) return false;
    await this.dispatchSubscription(sub);
    return true;
  }

  /** One sequential lane; never throws — failures land in the delivery log. */
  async dispatchSubscription(sub: DispatchableSubscription, permit?: LanePermit): Promise<void> {
    const sender = this.deps.senders[sub.kind];
    if (!sender) return;
    const lockToken = await this.acquireLock(sub);
    if (lockToken === null) return;
    // Before every attempt: the lane goes on only while it still holds its
    // slot and its lock.
    const keepAlive = async () => (permit ? permit.renew() : true) && (await this.refreshLock(sub, lockToken));
    try {
      let cursor = sub.cursor;
      // Bounded loop: a lane drains at most 1000 batches per run.
      for (let round = 0; round < 1000; round++) {
        const notAfter = new Date(
          this.now().getTime() - (this.deps.safetyLagMs ?? SAFETY_LAG_MS),
        );
        const events = await this.deps.eventStore.listAfter(
          sub.siteId,
          cursor,
          { collections: sub.collections, operations: sub.operations },
          this.deps.batchSize ?? DISPATCH_BATCH_SIZE,
          notAfter,
        );
        if (events.length === 0) return;

        const envelopes = events.map((e) => buildEnvelope(e, sub.payloadMode));
        const delivered = await this.deliverWithRetry(sender, sub, events, envelopes, permit, keepAlive);
        // No failing slot was free: stop without counting a failure. The
        // batch is retried, with its backoff, by a later pass.
        if (delivered === 'yielded') return;
        if (!delivered) {
          const failures = await this.deps.subscriptions.recordFailure(sub.siteId, sub.id);
          if (failures >= DEAD_FAILURE_THRESHOLD) {
            await this.deps.subscriptions.markDead(sub.siteId, sub.id);
            const notify =
              this.deps.notifyDead ??
              ((notice: DeadSubscriptionNotice) => {
                // eslint-disable-next-line no-console
                console.error(JSON.stringify({ event: 'cdc_subscription_dead', ...notice }));
              });
            await notify({
              siteId: sub.siteId,
              subscriptionId: sub.id,
              name: sub.name,
              consecutiveFailures: failures,
            });
          }
          return; // never advance past a failed batch (P6)
        }

        const last = events[events.length - 1]!;
        const keyset = eventKeyset(last);
        if (!(await this.deps.subscriptions.advanceCursor(sub.siteId, sub.id, keyset, cursor))) return;
        cursor = keyset;
      }
    } finally {
      await this.releaseLock(sub, lockToken);
    }
  }

  private async deliverWithRetry(
    sender: EnvelopeSender,
    sub: DispatchableSubscription,
    events: StoredChangeEvent[],
    envelopes: CdcEventEnvelope[],
    permit?: LanePermit,
    keepAlive?: () => Promise<boolean>,
  ): Promise<boolean | 'yielded'> {
    const maxAttempts = this.deps.maxAttempts ?? MAX_DELIVERY_ATTEMPTS;
    const first = events[0]!;
    const last = events[events.length - 1]!;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (attempt > 1) {
        await this.sleep(retryDelayMs(attempt, this.deps.retryBaseMs ?? RETRY_BASE_DELAY_MS));
      }
      if (keepAlive && !(await keepAlive())) return 'yielded';
      const started = this.now().getTime();
      let outcome: WebhookSendOutcome;
      try {
        outcome = await sender.deliver(sub, envelopes);
      } catch (err) {
        outcome = {
          ok: false,
          httpStatus: null,
          errorMessage: err instanceof Error ? err.message : String(err),
        };
      }
      await this.deps.deliveryLog.record({
        siteId: sub.siteId,
        subscriptionId: sub.id,
        eventIdFrom: first.id,
        eventIdTo: last.id,
        eventCount: events.length,
        attempt,
        status: outcome.ok ? 'success' : 'failed',
        httpStatus: outcome.httpStatus,
        errorMessage: outcome.errorMessage,
        durationMs: Math.max(0, this.now().getTime() - started),
      });
      if (outcome.ok) return true;
      if (permit && !permit.markFailing()) return 'yielded';
    }
    return false;
  }

  private lockKey(sub: DispatchableSubscription): string {
    return `cdc:dispatch:${sub.siteId}:${sub.id}`; // tenant-prefixed (DoD §2b)
  }

  /**
   * Best-effort lock of one lane across processes (get-then-set, not atomic).
   * The value names its holder, so a lane refreshes and deletes only its own
   * lock. Returns the holder token, '' when there is no cache to lock in, or
   * null when another lane holds the subscription.
   */
  private async acquireLock(sub: DispatchableSubscription): Promise<string | null> {
    if (!this.deps.cache) return '';
    try {
      const key = this.lockKey(sub);
      if ((await this.deps.cache.get(key)) != null) return null;
      const token = `lane:${crypto.randomUUID()}`;
      await this.deps.cache.set(key, token, { ttl: LANE_LOCK_TTL_S });
      return token;
    } catch {
      return ''; // lock is an optimization, never a correctness gate
    }
  }

  /** Extends the lane's lock; false when another lane holds it by now. */
  private async refreshLock(sub: DispatchableSubscription, token: string): Promise<boolean> {
    if (!this.deps.cache || token === '') return true;
    try {
      const key = this.lockKey(sub);
      const holder = await this.deps.cache.get(key);
      if (holder != null && holder !== token) return false;
      await this.deps.cache.set(key, token, { ttl: LANE_LOCK_TTL_S });
      return true;
    } catch {
      return true;
    }
  }

  private async releaseLock(sub: DispatchableSubscription, token: string): Promise<void> {
    if (!this.deps.cache || token === '') return;
    try {
      const key = this.lockKey(sub);
      if ((await this.deps.cache.get(key)) === token) await this.deps.cache.delete(key);
    } catch {
      /* TTL expires it */
    }
  }
}

// ── In-memory ports (repo `InMemory*` convention — P6/P7 tests) ──────────

export class InMemorySubscriptionDispatchStore implements SubscriptionDispatchStore {
  dead: string[] = [];
  constructor(public subs: DispatchableSubscription[]) {}

  async listDispatchable(siteId: string): Promise<DispatchableSubscription[]> {
    return this.subs.filter((s) => s.siteId === siteId);
  }
  async getDispatchable(siteId: string, id: string) {
    return this.subs.find((s) => s.siteId === siteId && s.id === id) ?? null;
  }
  async advanceCursor(
    siteId: string,
    id: string,
    keyset: CdcCursor,
    from: CdcCursor | null,
  ): Promise<boolean> {
    const sub = this.subs.find((s) => s.siteId === siteId && s.id === id);
    if (!sub) return false;
    const unmoved =
      sub.cursor === null || from === null
        ? sub.cursor === from
        : compareKeyset(sub.cursor, from) === 0;
    if (!unmoved) return false;
    sub.cursor = keyset;
    sub.consecutiveFailures = 0;
    return true;
  }
  async recordFailure(siteId: string, id: string): Promise<number> {
    const sub = this.subs.find((s) => s.siteId === siteId && s.id === id);
    if (!sub) return 0;
    sub.consecutiveFailures += 1;
    return sub.consecutiveFailures;
  }
  async markDead(siteId: string, id: string): Promise<void> {
    this.dead.push(id);
    this.subs = this.subs.filter((s) => !(s.siteId === siteId && s.id === id));
  }
  async listActiveSiteIds(): Promise<string[]> {
    return [...new Set(this.subs.map((s) => s.siteId))];
  }
  async listStoredSiteIds(): Promise<string[]> {
    return this.listActiveSiteIds();
  }
}

export class InMemoryDeliveryLog implements DeliveryLogStore {
  entries: DeliveryLogEntry[] = [];
  async record(entry: DeliveryLogEntry): Promise<void> {
    this.entries.push(entry);
  }
}

// ── Drizzle ports (production) ────────────────────────────────────────────

export class DrizzleSubscriptionDispatchStore implements SubscriptionDispatchStore {
  constructor(private readonly db: Database) {}

  private toDispatchable(
    row: typeof cdcSubscriptions.$inferSelect,
  ): DispatchableSubscription {
    return {
      id: row.id,
      siteId: row.siteId,
      name: row.name,
      kind: row.kind as 'webhook' | 'extension',
      collections: (row.collections as string[]) ?? [],
      operations: (row.operations as CdcOperation[]) ?? [],
      payloadMode: row.payloadMode as 'reference' | 'snapshot',
      cursor:
        row.cursorOccurredAt && row.cursorId
          ? { occurredAtMs: row.cursorOccurredAt.getTime(), eventId: row.cursorId }
          : null,
      consecutiveFailures: row.consecutiveFailures,
      webhookId: row.webhookId,
      extensionName: row.extensionName,
    };
  }

  async listDispatchable(siteId: string): Promise<DispatchableSubscription[]> {
    const rows = await this.db
      .select()
      .from(cdcSubscriptions)
      .where(
        and(
          eq(cdcSubscriptions.siteId, siteId),
          eq(cdcSubscriptions.status, 'active'),
          inArray(cdcSubscriptions.kind, ['webhook', 'extension']),
        ),
      );
    return rows.map((r) => this.toDispatchable(r));
  }

  async getDispatchable(siteId: string, id: string) {
    const [row] = await this.db
      .select()
      .from(cdcSubscriptions)
      .where(
        and(
          eq(cdcSubscriptions.siteId, siteId),
          eq(cdcSubscriptions.id, id),
          eq(cdcSubscriptions.status, 'active'),
          inArray(cdcSubscriptions.kind, ['webhook', 'extension']),
        ),
      )
      .limit(1);
    return row ? this.toDispatchable(row) : null;
  }

  async advanceCursor(
    siteId: string,
    id: string,
    keyset: CdcCursor,
    from: CdcCursor | null,
  ): Promise<boolean> {
    const [row] = await this.db
      .update(cdcSubscriptions)
      .set({
        cursorOccurredAt: new Date(keyset.occurredAtMs),
        cursorId: keyset.eventId,
        consecutiveFailures: 0,
        lastDeliveredAt: new Date(),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(cdcSubscriptions.siteId, siteId),
          eq(cdcSubscriptions.id, id),
          from
            ? and(
                eq(cdcSubscriptions.cursorOccurredAt, new Date(from.occurredAtMs)),
                eq(cdcSubscriptions.cursorId, from.eventId),
              )
            : or(isNull(cdcSubscriptions.cursorOccurredAt), isNull(cdcSubscriptions.cursorId)),
        ),
      )
      .returning({ status: cdcSubscriptions.status });
    return row?.status === 'active';
  }

  async recordFailure(siteId: string, id: string): Promise<number> {
    const [row] = await this.db
      .update(cdcSubscriptions)
      .set({
        consecutiveFailures: sql`${cdcSubscriptions.consecutiveFailures} + 1`,
        updatedAt: new Date(),
      })
      .where(and(eq(cdcSubscriptions.siteId, siteId), eq(cdcSubscriptions.id, id)))
      .returning({ n: cdcSubscriptions.consecutiveFailures });
    return row?.n ?? 0;
  }

  async markDead(siteId: string, id: string): Promise<void> {
    await this.db
      .update(cdcSubscriptions)
      .set({ status: 'dead', updatedAt: new Date() })
      .where(and(eq(cdcSubscriptions.siteId, siteId), eq(cdcSubscriptions.id, id)));
  }

  async listStoredSiteIds(): Promise<string[]> {
    // One index probe per site instead of a scan of the outbox.
    const rows = await this.db
      .select({ id: sites.id })
      .from(sites)
      .where(
        or(
          exists(this.db.select({ one: sql`1` }).from(cdcChangeEvents).where(eq(cdcChangeEvents.siteId, sites.id))),
          exists(this.db.select({ one: sql`1` }).from(cdcDeliveries).where(eq(cdcDeliveries.siteId, sites.id))),
        ),
      );
    return rows.map((r) => r.id);
  }

  async listActiveSiteIds(): Promise<string[]> {
    const rows = await this.db
      .selectDistinct({ siteId: cdcSubscriptions.siteId })
      .from(cdcSubscriptions)
      .where(
        and(
          eq(cdcSubscriptions.status, 'active'),
          ne(cdcSubscriptions.kind, 'pull'),
        ),
      );
    return rows.map((r) => r.siteId);
  }
}

export class DrizzleDeliveryLog implements DeliveryLogStore {
  constructor(private readonly db: Database) {}
  async record(entry: DeliveryLogEntry): Promise<void> {
    await this.db.insert(cdcDeliveries).values({
      ...entry,
      // Sender outcomes never include response bodies or headers, so there is
      // no secret to mask — just bound the size (Req 7.5).
      errorMessage: entry.errorMessage ? entry.errorMessage.slice(0, 500) : null,
    });
  }
}

/** Resolve a webhook subscription's target (url/secret/headers) per site. */
export async function loadWebhookTarget(
  db: Database,
  siteId: string,
  webhookId: string,
): Promise<{ url: string; secret: string; headers: Record<string, string> } | null> {
  const [row] = await db
    .select({ url: webhooks.url, secret: webhooks.secret, headers: webhooks.headers })
    .from(webhooks)
    .where(and(eq(webhooks.siteId, siteId), eq(webhooks.id, webhookId)))
    .limit(1);
  if (!row?.secret) return null; // unsigned delivery is never allowed (Req 4.2)
  return {
    url: row.url,
    secret: row.secret,
    headers: (row.headers as Record<string, string>) ?? {},
  };
}

/**
 * Production webhook transport: resolves the subscription's webhook target
 * (url/secret/headers) per delivery, refusing unsigned targets (Req 4.2).
 */
export function createWebhookEnvelopeSender(db: Database): EnvelopeSender {
  const sender = new WebhookSender();
  return {
    async deliver(sub, envelopes) {
      if (!sub.webhookId) {
        return { ok: false, httpStatus: null, errorMessage: 'Subscription has no webhook' };
      }
      // Content Environments (#853): an environment never delivers webhooks
      // (fork copies them without a secret; this is the second line).
      if (await isEnvironmentSite(db, sub.siteId)) {
        return { ok: false, httpStatus: null, errorMessage: 'Environment sites do not deliver webhooks' };
      }
      const target = await loadWebhookTarget(db, sub.siteId, sub.webhookId);
      if (!target) {
        return { ok: false, httpStatus: null, errorMessage: 'Webhook missing or has no secret' };
      }
      return sender.deliver(target, envelopes, { id: sub.id, name: sub.name });
    },
  };
}

// ── Worker registration (Docker/Node long-lived runtime — Req 4.7) ────────

export interface CdcDispatchWorkerDeps {
  queue: QueueProvider;
  buildDispatcher: () => CdcDispatcher;
  subscriptions: SubscriptionDispatchStore;
  /** Retention prune, run per site on each sweep tick (Req 6.1). */
  prune?: (siteId: string) => Promise<void>;
  sweepIntervalMs?: number;
  /** Tenant state gate (`platform/tenant-state.ts`); ungated when absent. */
  tenantGate?: SiteWorkGate;
  /**
   * The default system db the ports above run on (#1110). With
   * `forDatabase`, a job runs on its site's own database and the sweep runs
   * once per database; without both, everything runs on the ports as built.
   */
  db?: Database;
  /** The same sweep ports, built over another (routed) database. */
  forDatabase?: (db: Database) => CdcSweepDeps;
}

/** The ports one sweep pass needs. */
export type CdcSweepDeps = Pick<CdcDispatchWorkerDeps, 'buildDispatcher' | 'subscriptions' | 'prune'>;

/**
 * One correctness-backstop pass: dispatch every site with an active
 * subscription, then prune every site that stores feed data, pull-only sites
 * included (Req 6.1). Sites run side by side, so one site whose consumer is
 * down or whose pass fails does not hold up the others. Never throws. Docker runs it every 30s from
 * {@link registerCdcDispatchWorker}; Cloudflare Workers runs it from the
 * Cron Trigger (B131). Lanes take a best-effort cache lock and delivery is
 * at-least-once, so overlapping passes are safe.
 */
export async function runCdcDispatchSweep(
  deps: CdcSweepDeps & {
    /** Sites this pass may touch (#1110); `undefined` = every site, as before. */
    scope?: SiteScope;
    /** Tenant state gate (`platform/tenant-state.ts`); ungated when absent. */
    tenantGate?: SiteWorkGate;
  },
): Promise<void> {
  try {
    const active = new Set(await deps.subscriptions.listActiveSiteIds());
    const stored = deps.prune ? await deps.subscriptions.listStoredSiteIds() : [];
    const queue = [...new Set([...active, ...stored])].filter((siteId) => inSiteScope(siteId, deps.scope));
    const dispatcher = deps.buildDispatcher();
    const runSite = async (siteId: string) => {
      try {
        if (deps.tenantGate && !(await deps.tenantGate.allows(siteId, 'maintain'))) return;
        if (active.has(siteId)) await dispatcher.dispatchSite(siteId);
        await deps.prune?.(siteId);
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error(`[cdc-dispatch] sweep failed for site ${siteId}:`, err instanceof Error ? err.message : err);
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(SWEEP_CONCURRENCY, queue.length) }, async () => {
        for (let siteId = queue.shift(); siteId !== undefined; siteId = queue.shift()) await runSite(siteId);
      }),
    );
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('[cdc-dispatch] sweep failed:', err instanceof Error ? err.message : err);
  }
}

/**
 * Consumes `cdc-dispatch` jobs (latency path) and runs the 30s sweep
 * (correctness backstop) — the `content-indexing` worker pattern. Returns a
 * stop handle for graceful shutdown/tests.
 */
export function registerCdcDispatchWorker(deps: CdcDispatchWorkerDeps): () => void {
  const { db: defaultDb, forDatabase } = deps;
  const routed = defaultDb !== undefined && forDatabase !== undefined;

  deps.queue.process<{ siteId: string }>(CDC_DISPATCH_QUEUE, async (job) => {
    const siteId = (job.data as { siteId?: string })?.siteId;
    if (!siteId) return;
    // Not logged as a dropped job: the sweep below delivers the same events.
    if (deps.tenantGate && !(await deps.tenantGate.allows(siteId, 'maintain'))) return;
    if (!routed) {
      await deps.buildDispatcher().dispatchSite(siteId);
      return;
    }
    // The site's own database, or a rejection the queue retries (#1110).
    const db = await jobDbFor(defaultDb, siteId);
    const ports = db === defaultDb ? deps : forDatabase(db);
    await ports.buildDispatcher().dispatchSite(siteId);
  });

  const sweep = routed
    ? async () => {
        try {
          await forEachSiteDatabase(
            defaultDb,
            (pass) =>
              runCdcDispatchSweep({
                ...(pass.isDefault ? deps : forDatabase(pass.db)),
                scope: pass.scope,
                tenantGate: deps.tenantGate,
              }),
            { tag: 'cdc-dispatch' },
          );
        } catch (err) {
          // eslint-disable-next-line no-console
          console.error('[cdc-dispatch] sweep failed:', err instanceof Error ? err.message : err);
        }
      }
    : () => runCdcDispatchSweep(deps);
  const interval = setInterval(sweep, deps.sweepIntervalMs ?? SWEEP_INTERVAL_MS);
  // Don't hold the process open just for the sweep.
  (interval as unknown as { unref?: () => void }).unref?.();

  return () => clearInterval(interval);
}
