import { Hono } from 'hono';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  cdcChangeEvents,
  cdcSubscriptions,
  settings,
  sites,
  webhooks,
  type Database,
} from '@lumibase/database';
import { decodeCdcCursor, encodeCdcCursor, type CdcEventEnvelope } from '@lumibase/contracts/schemas';
import type { CacheProvider } from '@lumibase/runtime';
import type { AppEnv } from '../../../../env';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../../../__tests__/helpers/db-harness';
import {
  CdcDispatcher,
  DrizzleDeliveryLog,
  DrizzleSubscriptionDispatchStore,
  runCdcDispatchSweep,
  type DispatchableSubscription,
  type DispatcherDeps,
  type EnvelopeSender,
} from '../dispatcher';
import {
  CursorExpiredError,
  DrizzleCdcEventStore,
  FeedReader,
  resetWatermarkCache,
  WATERMARK_MAX_HOLD_S,
} from '../feed-reader';
import { OutboxWriter, type OutboxMutationInput } from '../outbox-writer';
import { DrizzleRetentionStore, pruneChangeFeed, readRetentionDays } from '../retention';
import { createCdcFeedRouter } from '../routes';
import { SubscriptionNotFoundError, SubscriptionService } from '../subscription-service';

/**
 * Change Feed delivery cases to run after the CDC tickets are merged. They use
 * the production Drizzle stores on Postgres, because each case depends on
 * something the in-memory stores do not have: a transaction clock, a
 * collation, a session time zone, or two runs over one row.
 *
 * "Req" is `.kiro/specs/cdc-extension-integration/requirements.md`.
 * Skips without DATABASE_URL.
 */

const A = 'site_feed_cases_a';
const B = 'site_feed_cases_b';
const C = 'site_feed_cases_c';
const ALL = [A, B, C];
const DAY = 86_400_000;
const OK = { ok: true, httpStatus: 200, errorMessage: null };
const FAILED = { ok: false, httpStatus: 500, errorMessage: 'HTTP 500' };
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Map-backed cache: enough of CacheProvider for the feed flag and the lane lock. */
function memoryCache(beforeSet?: (key: string) => Promise<void>) {
  const values = new Map<string, string>();
  const provider = {
    get: async (key: string) => values.get(key) ?? null,
    set: async (key: string, value: string) => {
      await beforeSet?.(key);
      values.set(key, value);
    },
    delete: async (key: string) => void values.delete(key),
  } as unknown as CacheProvider;
  return { provider, values };
}

describe.skipIf(!hasDbIntegrationUrl)('Change Feed delivery cases', () => {
  let db: Database;

  beforeAll(async () => {
    db = await connectDbIntegration('feed-delivery-cases');
  });

  afterAll(async () => {
    if (!db) return;
    await db.delete(sites).where(inArray(sites.id, ALL)).catch(() => undefined);
  });

  beforeEach(async () => {
    resetWatermarkCache();
    await db.delete(sites).where(inArray(sites.id, ALL));
    for (const id of ALL) {
      await db.insert(sites).values({
        organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`,
        id,
        name: id,
      });
      await db.insert(settings).values({
        siteId: id,
        key: 'cdc_feed',
        value: { enabled: true, retentionDays: 7 },
        scope: 'site',
      });
    }
  });

  /** One stored event, `ageMs` old on the app clock. */
  async function addEvent(id: string, ageMs: number, siteId = A, collection = 'posts') {
    const occurredAt = new Date(Date.now() - ageMs);
    await db.insert(cdcChangeEvents).values({
      id,
      siteId,
      collection,
      itemId: `item_${id}`,
      operation: 'create',
      actorType: 'system',
      source: 'system',
      occurredAt,
    });
    return { occurredAtMs: occurredAt.getTime(), eventId: id };
  }

  async function addWebhookSubscription(
    siteId = A,
    values: Partial<typeof cdcSubscriptions.$inferInsert> = {},
  ): Promise<string> {
    const [hook] = await db
      .insert(webhooks)
      .values({ siteId, name: `hook-${values.name ?? 'main'}`, url: 'https://example.com/hook', secret: 'test-secret' } as never)
      .returning({ id: webhooks.id });
    const [row] = await db
      .insert(cdcSubscriptions)
      .values({ siteId, name: 'main', kind: 'webhook', webhookId: hook!.id, ...values })
      .returning({ id: cdcSubscriptions.id });
    return row!.id;
  }

  const subscription = async (id: string) =>
    (await db.select().from(cdcSubscriptions).where(eq(cdcSubscriptions.id, id)))[0]!;

  function service(siteId = A, cache?: CacheProvider) {
    return new SubscriptionService({
      db,
      siteId,
      cache,
      eventStore: new DrizzleCdcEventStore(db),
      retentionDays: 7,
    });
  }

  const reader = (on = db, siteId = A) =>
    new FeedReader({ store: new DrizzleCdcEventStore(on), siteId, retentionDays: 7 });

  function dispatcher(
    deliver: (sub: DispatchableSubscription, events: CdcEventEnvelope[]) => ReturnType<EnvelopeSender['deliver']>,
    overrides: Partial<DispatcherDeps> = {},
  ) {
    return new CdcDispatcher({
      eventStore: new DrizzleCdcEventStore(db),
      subscriptions: new DrizzleSubscriptionDispatchStore(db),
      deliveryLog: new DrizzleDeliveryLog(db),
      senders: { webhook: { deliver } },
      sleep: async () => undefined,
      notifyDead: () => undefined,
      ...overrides,
    });
  }

  /** The production sweep, retention included, with a recording webhook sender. */
  async function sweep(delivered: string[] = []) {
    await runCdcDispatchSweep({
      scope: { include: ALL },
      subscriptions: new DrizzleSubscriptionDispatchStore(db),
      buildDispatcher: () =>
        dispatcher(async (_sub, events) => {
          delivered.push(...events.map((event) => event.id));
          return OK;
        }),
      prune: async (siteId) => {
        await pruneChangeFeed(
          {
            store: new DrizzleRetentionStore(db),
            retentionDays: await readRetentionDays(db, siteId),
            notifyStale: () => undefined,
          },
          siteId,
        );
      },
    });
    return delivered;
  }

  function writer(on: Database, siteId = A, cache?: CacheProvider) {
    return new OutboxWriter({
      db: on,
      siteId,
      cache,
      getSensitiveFields: async () => new Set<string>(),
      auditWarn: () => undefined,
    });
  }
  const mutation = (
    itemId: string,
    operation: OutboxMutationInput['operation'] = 'create',
  ): OutboxMutationInput => ({ collection: 'posts', itemId, operation, payload: { title: itemId } });
  const SYSTEM = { type: 'system' as const };

  // ── Retention ────────────────────────────────────────────────────────

  it('TC01 a subscription that has received everything stays active on a quiet site (Req 6.3)', async () => {
    const last = await addEvent('evt_last', 8 * DAY);
    const id = await addWebhookSubscription(A, {
      cursorOccurredAt: new Date(last.occurredAtMs),
      cursorId: last.eventId,
    });

    await sweep();
    expect((await subscription(id)).status).toBe('active');

    // The next change is delivered without anyone pressing Replay.
    await addEvent('evt_new', 10_000);
    expect(await sweep()).toEqual(['evt_new']);
  });

  it('TC02 a pull consumer gets 410 only when it missed something, not after a quiet week (Req 2.5)', async () => {
    const missed = await addEvent('evt_1', 9 * DAY);
    const last = await addEvent('evt_2', 8 * DAY);
    await addWebhookSubscription(); // the sweep prunes this site
    await sweep();

    // Read up to evt_1 and never saw evt_2, which is gone now.
    await expect(reader().read(missed, {}, 100)).rejects.toBeInstanceOf(CursorExpiredError);
    // Read everything there was.
    await expect(reader().read(last, {}, 100)).resolves.toMatchObject({ events: [], hasMore: false });
  });

  it('TC03 retention runs for a site whose consumers only pull (Req 6.1)', async () => {
    await addEvent('evt_old', 8 * DAY);
    await addEvent('evt_recent', 60_000);
    await db.insert(cdcSubscriptions).values({ siteId: A, name: 'warehouse', kind: 'pull' });

    await sweep();

    const left = await db.select({ id: cdcChangeEvents.id }).from(cdcChangeEvents).where(eq(cdcChangeEvents.siteId, A));
    expect(left.map((row) => row.id)).toEqual(['evt_recent']);
  });

  // ── Ordering and loss ────────────────────────────────────────────────

  it('TC04 an event written by a transaction longer than the safety lag is still delivered (Req 2.2)', async () => {
    let cursor = null as ReturnType<typeof decodeCdcCursor>;
    const seen: string[] = [];
    const poll = async () => {
      const page = await reader().read(cursor, {}, 100);
      seen.push(...page.events.map((event) => event.itemId));
      if (page.nextCursor) cursor = decodeCdcCursor(page.nextCursor);
    };

    await db.transaction(async (tx) => {
      await writer(tx as unknown as Database).write(mutation('from_long_tx'), SYSTEM, 'api');
      await wait(50);
      await writer(db).write(mutation('from_other_request'), SYSTEM, 'api');
      await wait(2_400); // longer than SAFETY_LAG_MS
      await poll();
    });
    await wait(2_400);
    await poll();

    expect([...seen].sort()).toEqual(['from_long_tx', 'from_other_request']);
  });

  it('TC36 an open transaction is waited for even when a transaction that began earlier has committed (Req 2.2)', async () => {
    let cursor = null as ReturnType<typeof decodeCdcCursor>;
    const seen: string[] = [];
    const poll = async () => {
      const page = await reader().read(cursor, {}, 100);
      seen.push(...page.events.map((event) => event.itemId));
      if (page.nextCursor) cursor = decodeCdcCursor(page.nextCursor);
    };
    const inTx = (tx: unknown) => writer(tx as Database);

    let writeLate!: () => void;
    const lateMayWrite = new Promise<void>((resolve) => (writeLate = resolve));
    let started!: () => void;
    const first = new Promise<void>((resolve) => (started = resolve));
    // Takes its transaction id first, writes its event second, commits first.
    const earlier = db.transaction(async (tx) => {
      await tx.update(sites).set({ name: 'touched' }).where(eq(sites.id, B));
      started();
      await lateMayWrite;
      await inTx(tx).write(mutation('began_first'), SYSTEM, 'api');
    });
    await first;
    await db.transaction(async (tx) => {
      await inTx(tx).write(mutation('still_open'), SYSTEM, 'api');
      await wait(20);
      writeLate();
      await earlier;
      await wait(2_400);
      await poll();
    });
    await wait(2_400);
    await poll();
    expect(seen).toEqual(['still_open', 'began_first']);
  });

  it('TC37 an open transaction of one site does not hold back the feed of another site (Req 5.4, 7.2)', async () => {
    await db.transaction(async (tx) => {
      await writer(tx as unknown as Database, A).write(mutation('open_in_a'), SYSTEM, 'api');
      await wait(50);
      await writer(db, B).write(mutation('committed_in_b'), SYSTEM, 'api');
      await wait(2_400); // longer than SAFETY_LAG_MS

      const inB = await reader(db, B).read(null, {}, 100);
      expect(inB.events.map((event) => event.itemId)).toEqual(['committed_in_b']);
      // Site A still waits for its own transaction.
      await writer(db, A).write(mutation('later_in_a'), SYSTEM, 'api');
      await wait(2_400);
      resetWatermarkCache();
      expect((await reader(db, A).read(null, {}, 100)).events).toEqual([]);
    });
  });

  it('TC38 a transaction left open holds its site back for a bounded time only (Req 2.2)', async () => {
    await addEvent('evt_committed', 10_000);
    const read = async () => {
      resetWatermarkCache();
      return (await reader().read(null, {}, 100)).events.map((event) => event.id);
    };
    // The lock a writer of site A holds for an event it wrote `ageS` ago.
    const holdWriterLock = (tx: { execute: Database['execute'] }, ageS: number) =>
      tx.execute(sql`
        SELECT pg_advisory_xact_lock_shared(
          hashtext(${`lumibase.cdc.feed:${A}`}::text),
          (floor(extract(epoch FROM clock_timestamp())) - 1767225600 - ${ageS}::int)::int
        )
      `);

    await db.transaction(async (tx) => {
      await holdWriterLock(tx, 30);
      expect(await read()).toEqual([]);
    });
    await db.transaction(async (tx) => {
      await holdWriterLock(tx, WATERMARK_MAX_HOLD_S + 5);
      expect(await read()).toEqual(['evt_committed']);
    });
  });

  it('TC39 events of a transaction that outlived the hold limit are still delivered, in the order written (Req 2.2)', async () => {
    let cursor = null as ReturnType<typeof decodeCdcCursor>;
    const seen: string[] = [];
    const poll = async () => {
      resetWatermarkCache();
      const page = await reader().read(cursor, {}, 100);
      seen.push(...page.events.map((event) => event.itemId));
      if (page.nextCursor) cursor = decodeCdcCursor(page.nextCursor);
    };
    await writer(db).write(mutation('read_meanwhile'), SYSTEM, 'api');
    await wait(1_100); // into a later second than the one the transaction locks

    await db.transaction(async (tx) => {
      const outbox = writer(tx as unknown as Database);
      for (const itemId of ['slow_1', 'slow_2', 'slow_3']) await outbox.write(mutation(itemId), SYSTEM, 'api');
      // Stands in for the minute this transaction would stay open: its events
      // and its first-stamp marker are moved 90 seconds into the past.
      await tx.execute(sql`
        UPDATE lumibase_cdc_change_events SET occurred_at = occurred_at - interval '90 seconds'
        WHERE site_id = ${A} AND item_id LIKE 'slow_%'
      `);
      await tx.execute(sql`
        SELECT set_config(
          'lumibase.cdc_feed_first',
          (current_setting('lumibase.cdc_feed_first')::bigint - 90000)::text,
          true
        )
      `);
      await wait(2_400);
      await poll(); // the consumer reads on, past where these events were stamped
      expect(seen).toEqual(['read_meanwhile']);
    });
    await wait(2_400);
    await poll();
    expect(seen).toEqual(['read_meanwhile', 'slow_1', 'slow_2', 'slow_3']);
  });

  it('TC40 a long transaction takes one feed lock per site, not one per second (Req 2.2)', async () => {
    await db.transaction(async (tx) => {
      const outbox = writer(tx as unknown as Database);
      await outbox.write(mutation('first'), SYSTEM, 'api');
      await wait(1_100);
      await outbox.write(mutation('second'), SYSTEM, 'api');
      await wait(1_100);
      await outbox.write(mutation('third'), SYSTEM, 'api');
      const locks = (await tx.execute(sql`
        SELECT count(*)::int AS n FROM pg_locks
        WHERE locktype = 'advisory' AND objsubid = 2 AND pid = pg_backend_pid()
      `)) as unknown as Array<{ n: number }>;
      expect(locks[0]!.n).toBe(1);
    });
  });

  it('TC41 readers of one site share one watermark lookup per second (Req 2.2)', async () => {
    await addEvent('evt_1', 10_000);
    let lookups = 0;
    const counting = new Proxy(db, {
      get(target, key) {
        const value = Reflect.get(target, key) as unknown;
        if (key !== 'execute' || typeof value !== 'function') {
          return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
        }
        return (...args: unknown[]) => {
          lookups += 1;
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    }) as Database;

    const pages = await Promise.all(Array.from({ length: 20 }, () => reader(counting).read(null, {}, 100)));
    await reader(counting).read(null, {}, 100);
    expect(pages.every((page) => page.events.length === 1)).toBe(true);
    expect(lookups).toBe(1);

    await reader(counting, B).read(null, {}, 100); // another site has its own
    expect(lookups).toBe(2);
    await wait(1_100);
    await reader(counting).read(null, {}, 100);
    expect(lookups).toBe(3);
  });

  it('TC05 events of one item written in one transaction keep their order (Req 1.6, ordering)', async () => {
    const itemIds = Array.from({ length: 20 }, (_, n) => `item_${n}`);
    await db.transaction(async (tx) => {
      const outbox = writer(tx as unknown as Database);
      for (const itemId of itemIds) {
        await outbox.write(mutation(itemId, 'create'), SYSTEM, 'api');
        await outbox.write(mutation(itemId, 'update'), SYSTEM, 'api');
      }
    });

    const rows = await new DrizzleCdcEventStore(db).listAfter(A, null, {}, 100, new Date(Date.now() + 60_000));
    const reversed = itemIds.filter(
      (itemId) => rows.filter((row) => row.itemId === itemId).map((row) => row.operation).join() !== 'create,update',
    );
    expect(reversed).toEqual([]);
  });

  it('TC06 a consumer can acknowledge events of one millisecond in the order the feed returned them (Req 3.3)', async () => {
    const at = new Date(Date.now() - 60_000);
    for (const id of ['aEvent', 'BEvent', 'cEvent', 'DEvent']) {
      await db.insert(cdcChangeEvents).values({
        id, siteId: A, collection: 'posts', itemId: id, operation: 'create', actorType: 'system', source: 'system', occurredAt: at,
      });
    }
    const [sub] = await db.insert(cdcSubscriptions).values({ siteId: A, name: 'pull', kind: 'pull' }).returning();

    const page = await reader().read(null, {}, 100);
    expect(page.events).toHaveLength(4);
    for (const event of page.events) {
      await service().ack(sub!.id, encodeCdcCursor({ occurredAtMs: event.occurredAt.getTime(), eventId: event.id }));
    }
    expect((await subscription(sub!.id)).cursorId).toBe(page.events.at(-1)!.id);
  });

  it('TC07 a change is visible within seconds when the database time zone is not UTC (Req 2.1)', async () => {
    const [current] = await db.execute<{ name: string }>(sql`SELECT current_database() AS name`);
    const database = sql.identifier(current!.name);
    // Applies to new sessions only, so `db` keeps the zone it has.
    await db.execute(sql`ALTER DATABASE ${database} SET timezone TO 'Asia/Ho_Chi_Minh'`);
    const local = await connectDbIntegration('feed-delivery-cases-local-time');
    try {
      await writer(local).write(mutation('local_time'), SYSTEM, 'api');
      await wait(2_300);
      const page = await reader(local).read(null, {}, 100);
      expect(page.events.map((event) => event.itemId)).toEqual(['local_time']);
      expect(Math.abs(Date.now() - page.events[0]!.occurredAt.getTime())).toBeLessThan(60_000);
    } finally {
      await db.execute(sql`ALTER DATABASE ${database} RESET timezone`);
      await (local as unknown as { $client: { end: () => Promise<void> } }).$client.end();
    }
  });

  // ── Checkpoint ───────────────────────────────────────────────────────

  it('TC08 a replay requested during a delivery is not undone when that delivery finishes (Req 6.2)', async () => {
    await addEvent('evt_1', 60_000);
    const second = await addEvent('evt_2', 50_000);
    await addEvent('evt_3', 40_000);
    const id = await addWebhookSubscription(A, {
      cursorOccurredAt: new Date(second.occurredAtMs),
      cursorId: second.eventId,
    });

    let replayed = false;
    await dispatcher(async () => {
      if (!replayed) {
        replayed = true;
        await service().replay(id, { occurredAfter: new Date(Date.now() - 120_000).toISOString() }, { type: 'user' });
      }
      return OK;
    }).dispatchSubscriptionById(A, id);

    const after: string[] = [];
    await dispatcher(async (_sub, events) => {
      after.push(...events.map((event) => event.id));
      return OK;
    }).dispatchSubscriptionById(A, id);
    expect(after).toEqual(['evt_1', 'evt_2', 'evt_3']);
  });

  it('TC09 a delivery that outlives its lane lock does not move the checkpoint back (Req 4.4)', async () => {
    await addEvent('evt_1', 60_000);
    await addEvent('evt_2', 50_000);
    const id = await addWebhookSubscription();
    const cache = memoryCache();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let started!: () => void;
    const inFlight = new Promise<void>((resolve) => (started = resolve));

    // The slow run delivers the first event only, then is stopped by a failure.
    let calls = 0;
    const slow = dispatcher(
      async () => {
        calls += 1;
        if (calls > 1) return FAILED;
        started();
        await held;
        return OK;
      },
      { cache: cache.provider, batchSize: 1, maxAttempts: 1 },
    ).dispatchSubscriptionById(A, id);
    await inFlight;
    cache.values.clear(); // the 60s lock expired; retries alone can take 7.5 minutes
    await dispatcher(async () => OK, { cache: cache.provider, batchSize: 1 }).dispatchSubscriptionById(A, id);
    expect((await subscription(id)).cursorId).toBe('evt_2');

    release();
    await slow;
    expect((await subscription(id)).cursorId).toBe('evt_2');
  });

  it('TC10 pausing a subscription stops the run that is delivering its backlog (Req 3, state machine)', async () => {
    for (let n = 1; n <= 4; n++) await addEvent(`evt_${n}`, 100_000 - n * 1_000);
    const id = await addWebhookSubscription();
    const delivered: string[] = [];
    await dispatcher(
      async (_sub, events) => {
        delivered.push(...events.map((event) => event.id));
        if (delivered.length === 1) await service().patch(id, { status: 'paused' });
        return OK;
      },
      { batchSize: 1 },
    ).dispatchSubscriptionById(A, id);
    expect(delivered).toEqual(['evt_1']);
  });

  it('TC11 a new subscription starts at the head of the feed, not with the retained history (design 3.2)', async () => {
    await addEvent('evt_history', 60_000);
    const [hook] = await db
      .insert(webhooks)
      .values({ siteId: A, name: 'hook', url: 'https://example.com/hook', secret: 'test-secret' } as never)
      .returning({ id: webhooks.id });
    await service().create({
      name: 'new', kind: 'webhook', webhook_id: hook!.id, collections: [], operations: [], payload_mode: 'reference',
    });
    expect(await sweep()).toEqual([]);
  });

  // ── Capture ──────────────────────────────────────────────────────────

  it('TC12 an outbox failure inside a transaction does not take the content write down (Req 1.3)', async () => {
    await db.transaction(async (tx) => {
      const result = await writer(tx as unknown as Database).write(
        mutation('item_1'),
        { type: null as never }, // violates NOT NULL, as any failed insert would
        'api',
      );
      expect(result.failed).toBe(true);
      await tx.update(sites).set({ name: 'saved' }).where(eq(sites.id, A));
    });
    const [site] = await db.select({ name: sites.name }).from(sites).where(eq(sites.id, A));
    expect(site!.name).toBe('saved');
  });

  it('TC13 the first change after a subscription is created is captured, even if a write was checking the flag (Req 1.5)', async () => {
    await db.delete(settings).where(and(eq(settings.siteId, A), eq(settings.key, 'cdc_feed')));
    let createSubscription: (() => Promise<unknown>) | null = null;
    const cache = memoryCache(async (key) => {
      if (!key.endsWith(':enabled') || !createSubscription) return;
      const create = createSubscription;
      createSubscription = null;
      await create();
    });
    createSubscription = () =>
      service(A, cache.provider).create({
        name: 'pull', kind: 'pull', collections: [], operations: [], payload_mode: 'reference',
      });

    // Reads "no subscription", then stores that answer after the create.
    await writer(db, A, cache.provider).write(mutation('before'), SYSTEM, 'api');
    const result = await writer(db, A, cache.provider).write(mutation('after'), SYSTEM, 'api');
    expect(result.written).toBe(true);
  });

  // ── Isolation ────────────────────────────────────────────────────────

  it('TC14 a consumer that is down does not hold up the other sites (Req 5.4)', async () => {
    for (const siteId of ALL) {
      await addEvent(`evt_${siteId}`, 60_000, siteId);
      await addWebhookSubscription(siteId);
    }
    const store = new DrizzleSubscriptionDispatchStore(db);
    const order = (await store.listActiveSiteIds()).filter((siteId) => ALL.includes(siteId));
    const down = order[0]!;
    const delivered: string[] = [];
    let release!: () => void;
    const backoff = new Promise<void>((resolve) => (release = resolve));

    const running = runCdcDispatchSweep({
      scope: { include: ALL },
      subscriptions: store,
      buildDispatcher: () =>
        dispatcher(
          async (sub) => {
            if (sub.siteId === down) return FAILED;
            delivered.push(sub.siteId);
            return OK;
          },
          { sleep: () => backoff }, // 30s, 60s, 120s, 240s in production
        ),
    });
    await wait(1_000);
    const duringBackoff = [...delivered].sort();
    release();
    await running;
    expect(duringBackoff).toEqual(ALL.filter((siteId) => siteId !== down).sort());
  });

  it('TC15 two sites with the same names never see or move each other’s feed (Req 7.2)', async () => {
    await addEvent('evt_a', 60_000, A);
    const inB = await addEvent('evt_b', 60_000, B);
    const subA = await addWebhookSubscription(A);
    await addWebhookSubscription(B);

    const seen: string[] = [];
    await runCdcDispatchSweep({
      scope: { include: [A, B] },
      subscriptions: new DrizzleSubscriptionDispatchStore(db),
      buildDispatcher: () =>
        dispatcher(async (sub, events) => {
          seen.push(...events.map((event) => `${sub.siteId}:${event.siteId}:${event.id}`));
          return OK;
        }),
    });
    expect(seen.sort()).toEqual([`${A}:${A}:evt_a`, `${B}:${B}:evt_b`]);

    const foreign = service(B);
    await expect(foreign.get(subA)).rejects.toBeInstanceOf(SubscriptionNotFoundError);
    await expect(foreign.ack(subA, encodeCdcCursor(inB))).rejects.toBeInstanceOf(SubscriptionNotFoundError);
    await expect(foreign.replay(subA, { cursor: encodeCdcCursor(inB) }, { type: 'user' })).rejects.toBeInstanceOf(SubscriptionNotFoundError);
    await expect(foreign.remove(subA)).rejects.toBeInstanceOf(SubscriptionNotFoundError);
    await expect(foreign.listDeliveries(subA)).rejects.toBeInstanceOf(SubscriptionNotFoundError);
    expect((await subscription(subA)).cursorId).toBe('evt_a');
  });

  it('TC16 a failed batch is redelivered whole, with the same event ids, and is logged (Req 4.4, 4.6)', async () => {
    for (let n = 1; n <= 3; n++) await addEvent(`evt_${n}`, 100_000 - n * 1_000);
    const id = await addWebhookSubscription();
    const attempts: string[] = [];
    const flaky = dispatcher(async (_sub, events) => {
      attempts.push(events.map((event) => event.id).join());
      return attempts.length === 2 ? FAILED : OK;
    }, { batchSize: 2 });
    await flaky.dispatchSubscriptionById(A, id);
    expect(attempts).toEqual(['evt_1,evt_2', 'evt_3', 'evt_3']);
    const log = await service().listDeliveries(id);
    expect(log.data.map((row) => row.status).sort()).toEqual(['failed', 'success', 'success']);
    expect((await subscription(id)).consecutiveFailures).toBe(0);
  });

  it('TC17 "dispatch now" does not report success for a lane it cannot deliver (Req 4.7)', async () => {
    await addEvent('evt_1', 60_000);
    const [sub] = await db
      .insert(cdcSubscriptions)
      .values({ siteId: A, name: 'ext:sink', kind: 'extension', extensionName: 'sink' })
      .returning();
    const app = new Hono<AppEnv>();
    app.use('*', async (c, next) => {
      c.set('siteId', A);
      c.set('db', db);
      c.set('runtime', {} as never);
      await next();
    });
    app.route('/cdc', createCdcFeedRouter(() => ({ authorizeSiteAdmin: async () => null })));
    const response = await app.request(`/cdc/subscriptions/${sub!.id}/dispatch`, { method: 'POST' });
    const body = (await response.json()) as { data?: { dispatched?: boolean } };

    const delivered = (await subscription(sub!.id)).cursorId === 'evt_1';
    expect(body.data?.dispatched ?? false).toBe(delivered);
  });

  it('TC31 only a pull consumer can move its checkpoint by acknowledging (Req 3.3)', async () => {
    const only = await addEvent('evt_1', 60_000);
    const id = await addWebhookSubscription();
    // Accepting this would skip evt_1 for the webhook without delivering it.
    await expect(service().ack(id, encodeCdcCursor(only))).rejects.toBeInstanceOf(Error);
    expect((await subscription(id)).cursorId).toBeNull();
    expect(await sweep()).toEqual(['evt_1']);
  });
});
