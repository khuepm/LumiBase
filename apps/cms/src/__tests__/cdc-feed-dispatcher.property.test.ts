import { describe, it, expect } from 'vitest';
import * as fc from 'fast-check';
import {
  CdcDispatcher,
  InMemoryDeliveryLog,
  InMemorySubscriptionDispatchStore,
  retryDelayMs,
  DEAD_FAILURE_THRESHOLD,
  MAX_DELIVERY_ATTEMPTS,
  RETRY_BASE_DELAY_MS,
  SITE_FAILING_LANE_CONCURRENCY,
  SITE_LANE_CONCURRENCY,
  SITE_LANE_LEASE_MS,
  SiteLaneLimiter,
  type DispatchableSubscription,
  type DeadSubscriptionNotice,
  type EnvelopeSender,
} from '../modules/cdc/change-feed/dispatcher';
import {
  InMemoryCdcEventStore,
  type StoredChangeEvent,
} from '../modules/cdc/change-feed/feed-reader';
import {
  signCdcWebhookBody,
  verifyCdcWebhookSignature,
  mergeWebhookHeaders,
  SIGNATURE_HEADER,
} from '../modules/cdc/change-feed/webhook-sender';

/**
 * Feature: cdc-extension-integration, Property 5: HMAC verify round-trip
 *
 * For any secret/body/timestamp, the produced signature SHALL verify with
 * that secret and SHALL fail with any other secret or a tampered body
 * (Req 4.2).
 *
 * Feature: cdc-extension-integration, Property 6: Cursor advance có điều kiện
 *
 * For any delivery outcome sequence, the checkpoint SHALL advance exactly
 * past successfully delivered batches and never past a failed one — no event
 * is ever skipped (Req 4.4).
 *
 * Feature: cdc-extension-integration, Property 7: Retry/backoff đúng lịch
 *
 * A failing batch SHALL be attempted exactly MAX_DELIVERY_ATTEMPTS times with
 * 30s·2^n spacing, and DEAD_FAILURE_THRESHOLD exhausted batches SHALL flip
 * the subscription to dead with exactly one notification (Req 4.5).
 */

const NOW_MS = 1_900_000_000_000;

let seq = 0;
function makeEvent(occurredAtMs: number): StoredChangeEvent {
  seq += 1;
  return {
    id: `evt_${String(seq).padStart(6, '0')}`,
    siteId: 'site_A',
    collection: 'posts',
    itemId: `itm_${seq}`,
    operation: 'update',
    payload: { title: 't' },
    changedFields: ['title'],
    schemaVersion: 1,
    actorType: 'user',
    actorId: 'u1',
    source: 'api',
    occurredAt: new Date(occurredAtMs),
  };
}

function makeSub(overrides: Partial<DispatchableSubscription> = {}): DispatchableSubscription {
  return {
    id: 'sub1',
    siteId: 'site_A',
    name: 'hook',
    kind: 'webhook',
    collections: [],
    operations: [],
    payloadMode: 'reference',
    cursor: null,
    consecutiveFailures: 0,
    webhookId: 'wh1',
    extensionName: null,
    ...overrides,
  };
}

function harness(opts: {
  events: StoredChangeEvent[];
  outcomes: boolean[]; // per ATTEMPT: shift()ed; empty → success
  sub?: Partial<DispatchableSubscription>;
  batchSize?: number;
}) {
  const eventStore = new InMemoryCdcEventStore([...opts.events]);
  const subs = new InMemorySubscriptionDispatchStore([makeSub(opts.sub)]);
  const log = new InMemoryDeliveryLog();
  const notices: DeadSubscriptionNotice[] = [];
  const attempts: boolean[] = [];
  const sender: EnvelopeSender = {
    deliver: async () => {
      const ok = opts.outcomes.length > 0 ? opts.outcomes.shift()! : true;
      attempts.push(ok);
      return { ok, httpStatus: ok ? 200 : 500, errorMessage: ok ? null : 'boom' };
    },
  };
  const sleeps: number[] = [];
  const dispatcher = new CdcDispatcher({
    eventStore,
    subscriptions: subs,
    deliveryLog: log,
    senders: { webhook: sender },
    notifyDead: (n) => {
      notices.push(n);
    },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    now: () => new Date(NOW_MS),
    batchSize: opts.batchSize ?? 2,
  });
  return { dispatcher, subs, log, notices, sleeps, attempts };
}

// ── Property 5 ──────────────────────────────────────────────────────────

describe('Feature: cdc-extension-integration, Property 5: HMAC verify round-trip', () => {
  const secretArb = fc.string({ minLength: 1, maxLength: 64 });
  const bodyArb = fc.string({ maxLength: 200 });
  const tsArb = fc.integer({ min: 0, max: 4_102_444_800 });

  it('a signature verifies with its secret and body', async () => {
    await fc.assert(
      fc.asyncProperty(secretArb, bodyArb, tsArb, async (secret, body, ts) => {
        const header = await signCdcWebhookBody(secret, ts, body);
        expect(
          await verifyCdcWebhookSignature(secret, header, body, { toleranceSeconds: 0 }),
        ).toBe(true);
      }),
      { numRuns: 60 },
    );
  });

  it('verification fails with a different secret or tampered body', async () => {
    await fc.assert(
      fc.asyncProperty(secretArb, secretArb, bodyArb, tsArb, async (s1, s2, body, ts) => {
        fc.pre(s1 !== s2);
        const header = await signCdcWebhookBody(s1, ts, body);
        expect(
          await verifyCdcWebhookSignature(s2, header, body, { toleranceSeconds: 0 }),
        ).toBe(false);
        expect(
          await verifyCdcWebhookSignature(s1, header, body + 'x', { toleranceSeconds: 0 }),
        ).toBe(false);
      }),
      { numRuns: 60 },
    );
  });

  it('rejects malformed headers and stale timestamps', async () => {
    expect(await verifyCdcWebhookSignature('s', 'garbage', 'b')).toBe(false);
    const header = await signCdcWebhookBody('s', 1_000, 'b');
    expect(
      await verifyCdcWebhookSignature('s', header, 'b', {
        nowSeconds: 1_000 + 301,
        toleranceSeconds: 300,
      }),
    ).toBe(false);
  });

  it('configured headers can never override the signature header (Req 4.2)', () => {
    const merged = mergeWebhookHeaders(
      { 'X-LumiBase-Signature': 'forged', 'x-lumibase-signature': 'forged2', A: 'b' },
      't=1,v1=real',
    );
    expect(merged[SIGNATURE_HEADER]).toBe('t=1,v1=real');
    expect(merged.A).toBe('b');
  });
});

// ── Property 6 ──────────────────────────────────────────────────────────

describe('Feature: cdc-extension-integration, Property 6: Cursor advance có điều kiện', () => {
  it('the cursor lands exactly after the last successful batch, never past a failure', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: 10 }), // số batch thành công trước khi fail
        fc.integer({ min: 1, max: 4 }), // batch size
        async (okBatches, batchSize) => {
          seq = 0;
          const total = (okBatches + 1) * batchSize; // đủ event cho okBatches + 1 batch fail
          const events = Array.from({ length: total }, (_, i) =>
            makeEvent(NOW_MS - 60_000 + i * 10),
          );
          // outcomes: mỗi batch ok 1 attempt; batch cuối fail cả MAX attempts
          const outcomes = [
            ...Array.from({ length: okBatches }, () => true),
            ...Array.from({ length: MAX_DELIVERY_ATTEMPTS }, () => false),
          ];
          const h = harness({ events, outcomes, batchSize });
          await h.dispatcher.dispatchSubscription(makeSub());

          const sub = h.subs.subs[0]!;
          if (okBatches === 0) {
            expect(sub.cursor).toBeNull(); // chưa từng advance
          } else {
            const lastDelivered = events[okBatches * batchSize - 1]!;
            expect(sub.cursor).toEqual({
              occurredAtMs: lastDelivered.occurredAt.getTime(),
              eventId: lastDelivered.id,
            });
          }
          // batch fail không advance → không event nào bị skip
          expect(sub.consecutiveFailures).toBe(1);
        },
      ),
      { numRuns: 60 },
    );
  });

  it('a fully-successful lane drains every batch and resets failures', async () => {
    seq = 0;
    const events = Array.from({ length: 7 }, (_, i) => makeEvent(NOW_MS - 60_000 + i * 10));
    const h = harness({ events, outcomes: [], sub: { consecutiveFailures: 3 }, batchSize: 3 });
    await h.dispatcher.dispatchSubscription(makeSub({ consecutiveFailures: 3 }));
    const sub = h.subs.subs[0]!;
    expect(sub.cursor?.eventId).toBe(events[events.length - 1]!.id);
    expect(sub.consecutiveFailures).toBe(0);
    // 3 batches (3+3+1), mỗi batch 1 attempt success
    expect(h.log.entries.filter((e) => e.status === 'success')).toHaveLength(3);
  });
});

// ── Property 7 ──────────────────────────────────────────────────────────

describe('Feature: cdc-extension-integration, Property 7: Retry/backoff đúng lịch', () => {
  it('retryDelayMs follows 30s·2^n', () => {
    expect(retryDelayMs(2)).toBe(RETRY_BASE_DELAY_MS);
    expect(retryDelayMs(3)).toBe(RETRY_BASE_DELAY_MS * 2);
    expect(retryDelayMs(4)).toBe(RETRY_BASE_DELAY_MS * 4);
    expect(retryDelayMs(5)).toBe(RETRY_BASE_DELAY_MS * 8);
  });

  it('a failing batch is attempted exactly MAX times with the exact backoff spacing', async () => {
    seq = 0;
    const events = [makeEvent(NOW_MS - 60_000)];
    const h = harness({
      events,
      outcomes: Array.from({ length: MAX_DELIVERY_ATTEMPTS }, () => false),
      batchSize: 5,
    });
    await h.dispatcher.dispatchSubscription(makeSub());
    expect(h.attempts).toHaveLength(MAX_DELIVERY_ATTEMPTS);
    expect(h.sleeps).toEqual([
      RETRY_BASE_DELAY_MS,
      RETRY_BASE_DELAY_MS * 2,
      RETRY_BASE_DELAY_MS * 4,
      RETRY_BASE_DELAY_MS * 8,
    ]);
    // delivery log ghi đủ attempt 1..5, tất cả failed
    expect(h.log.entries.map((e) => e.attempt)).toEqual([1, 2, 3, 4, 5]);
    expect(h.log.entries.every((e) => e.status === 'failed')).toBe(true);
  });

  it('DEAD_FAILURE_THRESHOLD exhausted batches flip to dead with exactly one notice', async () => {
    seq = 0;
    const events = [makeEvent(NOW_MS - 60_000)];
    const eventStore = new InMemoryCdcEventStore(events);
    const subs = new InMemorySubscriptionDispatchStore([
      makeSub({ consecutiveFailures: DEAD_FAILURE_THRESHOLD - 1 }),
    ]);
    const log = new InMemoryDeliveryLog();
    const notices: DeadSubscriptionNotice[] = [];
    const dispatcher = new CdcDispatcher({
      eventStore,
      subscriptions: subs,
      deliveryLog: log,
      senders: {
        webhook: {
          deliver: async () => ({ ok: false, httpStatus: 503, errorMessage: 'down' }),
        },
      },
      notifyDead: (n) => {
        notices.push(n);
      },
      sleep: async () => {},
      now: () => new Date(NOW_MS),
    });
    await dispatcher.dispatchSubscription(subs.subs[0]!);
    expect(notices).toHaveLength(1);
    expect(notices[0]!.consecutiveFailures).toBe(DEAD_FAILURE_THRESHOLD);
    expect(subs.dead).toEqual(['sub1']);
  });
});

// ── Lanes per site ──────────────────────────────────────────────────────

describe('Change Feed dispatcher: lanes of one site', () => {
  /** Deliveries block until `open()`; `running` is what is in flight. */
  function siteHarness(subs: DispatchableSubscription[]) {
    const running = new Set<string>();
    const started: string[] = [];
    let peak = 0;
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const sender: EnvelopeSender = {
      deliver: async (sub) => {
        started.push(sub.id);
        running.add(sub.id);
        peak = Math.max(peak, running.size);
        await gate;
        running.delete(sub.id);
        return { ok: true, httpStatus: 200, errorMessage: null };
      },
    };
    const store = new InMemorySubscriptionDispatchStore(subs);
    const limiter = new SiteLaneLimiter();
    const dispatcher = () =>
      new CdcDispatcher({
        eventStore: new InMemoryCdcEventStore([
          makeEvent(NOW_MS - 60_000),
          { ...makeEvent(NOW_MS - 60_000), siteId: 'site_B' },
        ]),
        subscriptions: store,
        deliveryLog: new InMemoryDeliveryLog(),
        senders: { webhook: sender },
        laneLimiter: limiter,
        sleep: async () => undefined,
        now: () => new Date(NOW_MS),
      });
    const settle = () => new Promise((resolve) => setTimeout(resolve, 10));
    return { dispatcher, store, limiter, running, started, peak: () => peak, open, settle };
  }

  it('overlapping passes over one site never run more lanes than the limit, and every lane is served in the end', async () => {
    const subs = Array.from({ length: 50 }, (_, n) => makeSub({ id: `sub_${n}` }));
    const h = siteHarness(subs);

    // A sweep, the next sweep and a queue job, each with its own dispatcher.
    const passes = [h.dispatcher().dispatchSite('site_A'), h.dispatcher().dispatchSite('site_A')];
    await h.settle();
    passes.push(h.dispatcher().dispatchSite('site_A'));
    await h.settle();
    expect(h.running.size).toBe(SITE_LANE_CONCURRENCY);
    expect(h.limiter.running('site_A')).toBe(SITE_LANE_CONCURRENCY);

    h.open();
    await Promise.all(passes);
    expect(h.peak()).toBe(SITE_LANE_CONCURRENCY);
    expect(h.limiter.running('site_A')).toBe(0);
    // What found no free slot is served by a later pass.
    for (let pass = 0; pass < 20 && h.store.subs.some((sub) => sub.cursor === null); pass++) {
      await h.dispatcher().dispatchSite('site_A');
    }
    expect(h.store.subs.every((sub) => sub.cursor !== null)).toBe(true);
    expect(h.peak()).toBe(SITE_LANE_CONCURRENCY);
  });

  it('lanes that failed last time cannot take the slots of healthy ones', async () => {
    const failing = Array.from({ length: 10 }, (_, n) => makeSub({ id: `failing_${n}`, consecutiveFailures: 3 }));
    const h = siteHarness(failing);

    const stuck = h.dispatcher().dispatchSite('site_A');
    await h.settle();
    expect(h.running.size).toBe(SITE_FAILING_LANE_CONCURRENCY);

    // A healthy subscription appears while those lanes are still backing off.
    h.store.subs.push(makeSub({ id: 'healthy' }));
    const next = h.dispatcher().dispatchSite('site_A');
    await h.settle();
    expect(h.running.has('healthy')).toBe(true);
    expect(h.running.size).toBe(SITE_FAILING_LANE_CONCURRENCY + 1);

    h.open();
    await Promise.all([stuck, next]);
  });

  it('a consumer that starts failing gives its slot up when the failing slots are taken', async () => {
    // Five consumers that looked healthy and are all down.
    const subs = Array.from({ length: 5 }, (_, n) => makeSub({ id: `down_${n}` }));
    const store = new InMemorySubscriptionDispatchStore([...subs, makeSub({ id: 'up' })]);
    const limiter = new SiteLaneLimiter();
    const sleeping = new Set<string>();
    let wake!: () => void;
    const backoff = new Promise<void>((resolve) => (wake = resolve));
    const delivered: string[] = [];
    let current = '';
    const dispatcher = new CdcDispatcher({
      eventStore: new InMemoryCdcEventStore([makeEvent(NOW_MS - 60_000)]),
      subscriptions: store,
      deliveryLog: new InMemoryDeliveryLog(),
      senders: {
        webhook: {
          deliver: async (sub) => {
            current = sub.id;
            if (sub.id.startsWith('down_')) return { ok: false, httpStatus: 500, errorMessage: 'boom' };
            delivered.push(sub.id);
            return { ok: true, httpStatus: 200, errorMessage: null };
          },
        },
      },
      laneLimiter: limiter,
      sleep: async () => {
        sleeping.add(current);
        await backoff;
      },
      now: () => new Date(NOW_MS),
    });

    const pass = dispatcher.dispatchSite('site_A');
    await new Promise((resolve) => setTimeout(resolve, 20));
    // Two keep retrying in the failing slots; the other three stopped, and
    // the healthy consumer was served meanwhile.
    expect(limiter.running('site_A')).toBe(SITE_FAILING_LANE_CONCURRENCY);
    expect(delivered).toEqual(['up']);
    // Stopping early is not a counted failure and moves no checkpoint.
    expect(store.subs.filter((sub) => sub.id.startsWith('down_')).every((sub) => sub.cursor === null && sub.consecutiveFailures === 0)).toBe(true);
    // This process now treats all five as failing.
    expect(subs.every((sub) => limiter.isSuspect('site_A', sub.id))).toBe(true);
    wake();
    await pass;
  });

  it('failing lanes take turns, so one that has recovered does not wait for the ones that stay down', async () => {
    const down = ['down_1', 'down_2'];
    const store = new InMemorySubscriptionDispatchStore(
      [...down, 'recovered'].map((id) => makeSub({ id, consecutiveFailures: 1 })),
    );
    let nowMs = NOW_MS;
    const limiter = new SiteLaneLimiter(SITE_LANE_CONCURRENCY, SITE_FAILING_LANE_CONCURRENCY, SITE_LANE_LEASE_MS, () => nowMs);
    const delivered: string[] = [];
    const pass = () =>
      new CdcDispatcher({
        eventStore: new InMemoryCdcEventStore([makeEvent(NOW_MS - 60_000)]),
        subscriptions: store,
        deliveryLog: new InMemoryDeliveryLog(),
        senders: {
          webhook: {
            deliver: async (sub) => {
              // Asynchronous, so both failing slots are taken before either is given back.
              await new Promise((resolve) => setTimeout(resolve, 1));
              if (down.includes(sub.id)) return { ok: false, httpStatus: 500, errorMessage: 'boom' };
              delivered.push(sub.id);
              return { ok: true, httpStatus: 200, errorMessage: null };
            },
          },
        },
        laneLimiter: limiter,
        sleep: async () => undefined,
        now: () => new Date(NOW_MS),
      }).dispatchSite('site_A');

    await pass();
    expect(delivered).toEqual([]); // both failing slots went to the ones that are down
    nowMs += 30_000;
    await pass();
    expect(delivered).toEqual(['recovered']);
  });

  it('a slot whose lane never came back is free again when its lease runs out', () => {
    let nowMs = 0;
    const limiter = new SiteLaneLimiter(SITE_LANE_CONCURRENCY, SITE_FAILING_LANE_CONCURRENCY, SITE_LANE_LEASE_MS, () => nowMs);
    const lost = Array.from({ length: SITE_LANE_CONCURRENCY }, (_, n) => limiter.tryAcquire('site_A', `sub_${n}`, false)!);
    expect(limiter.tryAcquire('site_A', 'next', false)).toBeNull();

    // One lane is alive and renews; the others were cut off by the runtime.
    nowMs = SITE_LANE_LEASE_MS - 1;
    lost[0]!.renew();
    nowMs = SITE_LANE_LEASE_MS;
    expect(limiter.running('site_A')).toBe(1);
    expect(limiter.tryAcquire('site_A', 'next', false)).not.toBeNull();

    // A lane that wakes up after its lease ran out does not take the slot back.
    lost[1]!.renew();
    lost[1]!.release();
    expect(limiter.running('site_A')).toBe(2);
  });

  it('one subscription never has two lanes in a process, and does not take a second failing slot', () => {
    const limiter = new SiteLaneLimiter();
    const first = limiter.tryAcquire('site_A', 'sub_1', true)!;
    expect(limiter.tryAcquire('site_A', 'sub_1', true)).toBeNull();
    expect(limiter.tryAcquire('site_A', 'sub_2', true)).not.toBeNull(); // the other failing slot stays usable
    first.release();
    expect(limiter.tryAcquire('site_A', 'sub_1', true)).not.toBeNull();
  });

  it('a lane whose lease ran out stops at its next attempt', async () => {
    let nowMs = NOW_MS;
    const limiter = new SiteLaneLimiter(SITE_LANE_CONCURRENCY, SITE_FAILING_LANE_CONCURRENCY, SITE_LANE_LEASE_MS, () => nowMs);
    const store = new InMemorySubscriptionDispatchStore([makeSub()]);
    let attempts = 0;
    const dispatcher = new CdcDispatcher({
      eventStore: new InMemoryCdcEventStore([makeEvent(NOW_MS - 60_000)]),
      subscriptions: store,
      deliveryLog: new InMemoryDeliveryLog(),
      senders: {
        webhook: {
          deliver: async () => {
            attempts += 1;
            return { ok: false, httpStatus: 500, errorMessage: 'boom' };
          },
        },
      },
      laneLimiter: limiter,
      // The lane stalls for longer than its lease during the first backoff.
      sleep: async () => {
        nowMs += SITE_LANE_LEASE_MS + 1;
      },
      now: () => new Date(NOW_MS),
    });

    await dispatcher.dispatchSite('site_A');

    expect(attempts).toBe(1);
    expect(store.subs[0]!.consecutiveFailures).toBe(0);
    expect(store.subs[0]!.cursor).toBeNull();
  });

  it('across processes a lane keeps its lock through the backoff and only ever deletes its own', async () => {
    const values = new Map<string, { value: string; ttl: number | undefined }>();
    const cache = {
      get: async (key: string) => values.get(key)?.value ?? null,
      set: async (key: string, value: string, opts?: { ttl?: number }) => void values.set(key, { value, ttl: opts?.ttl }),
      delete: async (key: string) => void values.delete(key),
    } as unknown as NonNullable<ConstructorParameters<typeof CdcDispatcher>[0]['cache']>;
    const key = 'cdc:dispatch:site_A:sub1';
    const posts: string[] = [];
    let wake!: () => void;
    const backoff = new Promise<void>((resolve) => (wake = resolve));
    // Two processes: each has its own limiter, they share the cache.
    const processDispatcher = (name: string, sleep: () => Promise<void>) =>
      new CdcDispatcher({
        eventStore: new InMemoryCdcEventStore([makeEvent(NOW_MS - 60_000)]),
        subscriptions: new InMemorySubscriptionDispatchStore([makeSub()]),
        deliveryLog: new InMemoryDeliveryLog(),
        senders: {
          webhook: {
            deliver: async () => {
              posts.push(name);
              return { ok: false, httpStatus: 500, errorMessage: 'boom' };
            },
          },
        },
        cache,
        laneLimiter: new SiteLaneLimiter(),
        sleep,
        maxAttempts: 2,
        now: () => new Date(NOW_MS),
      });

    const first = processDispatcher('first', () => backoff).dispatchSite('site_A');
    await new Promise((resolve) => setTimeout(resolve, 10));
    const held = values.get(key)!;
    expect(held.ttl).toBeGreaterThanOrEqual(240); // outlasts the longest backoff sleep

    // The next sweep of another process, while the first is still backing off.
    await processDispatcher('second', async () => undefined).dispatchSite('site_A');
    expect(posts).toEqual(['first']);

    // The lock ran out and the other process took the subscription over:
    // the first lane stops at its next attempt and leaves that lock alone.
    values.set(key, { value: 'lane:someone-else', ttl: 360 });
    wake();
    await first;
    expect(posts).toEqual(['first']);
    expect(values.get(key)?.value).toBe('lane:someone-else');
  });

  it('one site at its limit does not take lanes from another site', async () => {
    const h = siteHarness([
      ...Array.from({ length: 8 }, (_, n) => makeSub({ id: `a_${n}` })),
      makeSub({ id: 'b_0', siteId: 'site_B' }),
    ]);
    const passes = [h.dispatcher().dispatchSite('site_A'), h.dispatcher().dispatchSite('site_B')];
    await h.settle();
    expect(h.limiter.running('site_A')).toBe(SITE_LANE_CONCURRENCY);
    expect(h.limiter.running('site_B')).toBe(1);
    h.open();
    await Promise.all(passes);
  });
});
