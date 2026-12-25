import { describe, it, expect, vi } from 'vitest';
import type { Database } from '@lumibase/database';
import {
  FLOW_EVENTS_QUEUE,
  dispatchAuthEvent,
  dispatchItemEvent,
  findActiveEventFlows,
  processFlowEventJob,
  registerFlowEventWorker,
  type FlowEventJob,
} from '../flow-dispatch';
import { registerHandler } from '../flow-service';
import { semanticDriftRuntimeFromEnv } from '../semantic-drift-scan';
import { MemoryCacheProvider } from '@lumibase/runtime';

/**
 * Flow event trigger (visual-flow-builder task 3.4).
 *
 * **Validates: Requirements 1.1, 1.5, 7.3**
 */

/** Fake drizzle surface: selects resolve to canned flow rows; inserts/updates recorded. */
function makeDb(flowRows: Record<string, unknown>[]) {
  const inserted: Record<string, unknown>[] = [];
  const updates: Record<string, unknown>[] = [];
  const db = {
    select() {
      const builder: Record<string, unknown> = {
        from: () => builder,
        where: () => Promise.resolve(flowRows),
      };
      return builder;
    },
    insert() {
      return {
        values(v: Record<string, unknown>) {
          inserted.push(v);
          return {
            returning: () => Promise.resolve([{ id: 'run_1', ...v }]),
            // The aggregated skipped-run row is one upsert on a deterministic id.
            onConflictDoUpdate: () => Promise.resolve(undefined),
          };
        },
      };
    },
    update() {
      return {
        set(set: Record<string, unknown>) {
          updates.push(set);
          // `.returning()` for the aggregated skipped-run upsert: no row matches.
          const done = Object.assign(Promise.resolve(undefined), { returning: () => Promise.resolve([]) });
          return { where: () => done };
        },
      };
    },
  };
  return { db: db as unknown as Database, inserted, updates };
}

import type { QueueProvider } from '@lumibase/runtime';

function makeQueue() {
  const enqueued: { queue: string; name: string; data: FlowEventJob }[] = [];
  const enqueue = vi.fn(async (queue: string, name: string, data: FlowEventJob) => {
    enqueued.push({ queue, name, data });
    return 'job_1';
  });
  const queue = { enqueue, process: vi.fn(), getStatus: vi.fn() } as unknown as QueueProvider;
  return { enqueued, enqueue, queue };
}

const EVENT = { collection: 'posts', action: 'create' as const, itemId: 'i1', payload: { title: 'x' } };

const flow = (id: string, triggerOptions: Record<string, unknown>, status = 'active') => ({
  id,
  siteId: 's1',
  status,
  triggerType: 'event',
  triggerOptions,
  graph: { entry: 'n1', nodes: [{ id: 'n1', key: 'log', options: { message: 'hi' } }] },
});

describe('findActiveEventFlows trigger matching (Req 1.1, 1.5)', () => {
  it('matches on collection + action and supports arrays', async () => {
    const { db } = makeDb([
      flow('f1', { collection: 'posts', action: 'create' }),
      flow('f2', { collection: ['posts', 'pages'], action: ['update', 'create'] }),
      flow('f3', { collection: 'pages' }), // other collection → no match
      flow('f4', { collection: 'posts', action: 'delete' }), // other action → no match
    ]);
    const matched = await findActiveEventFlows(db, 's1', 'posts', 'create');
    expect(matched.map((f) => f.id)).toEqual(['f1', 'f2']);
  });

  it('treats missing collection/action options as wildcard', async () => {
    const { db } = makeDb([flow('f1', {})]);
    const matched = await findActiveEventFlows(db, 's1', 'anything', 'delete');
    expect(matched.map((f) => f.id)).toEqual(['f1']);
  });
});

describe('dispatchItemEvent (Req 1.1, 7.3)', () => {
  it('enqueues one flow:event job per matching flow, carrying siteId', async () => {
    const { db } = makeDb([flow('f1', { collection: 'posts' }), flow('f2', { collection: 'pages' })]);
    const { queue, enqueued } = makeQueue();
    await dispatchItemEvent({ db, siteId: 's1', queue }, EVENT);
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]).toMatchObject({
      queue: FLOW_EVENTS_QUEUE,
      name: 'flow:event',
      data: { siteId: 's1', flowId: 'f1', event: EVENT },
    });
  });

  it('is a no-op without a queue provider', async () => {
    const { db } = makeDb([flow('f1', {})]);
    await expect(dispatchItemEvent({ db, siteId: 's1' }, EVENT)).resolves.toBeUndefined();
  });

  it('never throws when enqueue fails (mutate must not block on flows)', async () => {
    const { db } = makeDb([flow('f1', {})]);
    const { queue, enqueue } = makeQueue();
    enqueue.mockRejectedValue(new Error('queue down'));
    await expect(dispatchItemEvent({ db, siteId: 's1', queue }, EVENT)).resolves.toBeUndefined();
  });

  it('skips the flow lookup when the runtime has no flow-events binding (B118)', async () => {
    const { db } = makeDb([flow('f1', {})]);
    const select = vi.spyOn(db, 'select');
    const { queue, enqueue } = makeQueue();
    (queue as { supportsQueue?: (name: string) => boolean }).supportsQueue = (name) => name !== FLOW_EVENTS_QUEUE;
    await dispatchItemEvent({ db, siteId: 's1', queue }, EVENT);
    expect(select).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });
});

describe('auth events', () => {
  const created = { type: 'user.created' as const, userId: 'u1', method: 'password' as const };

  it('runs only the flows that name the event, with the event as input', async () => {
    const { db } = makeDb([flow('f1', { authEvent: 'user.created' }), flow('f2', { authEvent: ['user.login'] }), flow('f3', {})]);
    const { queue, enqueued } = makeQueue();
    await dispatchAuthEvent({ db, siteId: 's1', queue }, created);
    expect(enqueued.map((j) => j.data)).toEqual([{ siteId: 's1', flowId: 'f1', input: { event: created }, dispatchId: expect.any(String) }]);
  });

  it('a flow that names an auth event never runs on an item mutation', async () => {
    const { db } = makeDb([flow('f1', { authEvent: 'user.created' })]);
    expect(await findActiveEventFlows(db, 's1', 'posts', 'create')).toEqual([]);
  });

  it('never throws when the queue is down', async () => {
    const { db } = makeDb([flow('f1', { authEvent: 'user.created' })]);
    const { queue, enqueue } = makeQueue();
    enqueue.mockRejectedValue(new Error('queue down'));
    await expect(dispatchAuthEvent({ db, siteId: 's1', queue }, created)).resolves.toBeUndefined();
  });
});

describe('processFlowEventJob (Req 1.4)', () => {
  const job: FlowEventJob = { siteId: 's1', flowId: 'f1', event: EVENT };

  it('records a flow run and persists the outcome', async () => {
    const { db, inserted, updates } = makeDb([flow('f1', {})]);
    // Workers always pass the runtime counter (the flow run cap fails closed without it).
    await processFlowEventJob(db, job, undefined, { cache: new MemoryCacheProvider() });
    expect(inserted[0]).toMatchObject({
      siteId: 's1',
      flowId: 'f1',
      status: 'running',
      input: { event: EVENT },
      startedAt: expect.any(Date),
    });
    expect(updates[0]).toMatchObject({ status: 'success' });
    expect(updates[0]?.finishedAt).toBeInstanceOf(Date);
  });

  it('hands the cache and provider env to the run, as the manual worker does (B121)', async () => {
    let seen: Record<string, unknown> | null = null;
    registerHandler('test:capture-event-env', async (c) => {
      seen = c.env;
      return { ok: true };
    });
    const row = { ...flow('f1', {}), graph: { entry: 'n1', nodes: [{ id: 'n1', key: 'test:capture-event-env' }] } };
    const { db } = makeDb([row]);
    const cache = Object.assign(new MemoryCacheProvider(), { marker: 'cache' }) as never;
    await processFlowEventJob(db, job, undefined, { cache, processEnv: { DECISION_PROVIDER: 'typesafe' } });
    expect(seen).toMatchObject({ siteId: 's1', runId: 'run_1', cache, processEnv: { DECISION_PROVIDER: 'typesafe' } });
    // No principal is added: ai:decision still refuses an event run.
    expect(seen).not.toHaveProperty('principal');
    // With those providers the drift-scan semantic pass has a runtime (it was `unavailable` before).
    expect(semanticDriftRuntimeFromEnv({ db, siteId: 's1', cache: seen!['cache'] as never, processEnv: seen!['processEnv'] as never })).not.toBeNull();
    expect(semanticDriftRuntimeFromEnv({ db, siteId: 's1' })).toBeNull();
  });

  it('the registered worker passes its cache and env to every job', async () => {
    let seen: Record<string, unknown> | null = null;
    registerHandler('test:capture-worker-env', async (c) => {
      seen = c.env;
      return { ok: true };
    });
    const row = { ...flow('f1', {}), graph: { entry: 'n1', nodes: [{ id: 'n1', key: 'test:capture-worker-env' }] } };
    const { db } = makeDb([row]);
    const { queue } = makeQueue();
    const cache = Object.assign(new MemoryCacheProvider(), { marker: 'cache' }) as never;
    registerFlowEventWorker({ db, queue, cache, env: { DECISION_PROVIDER: 'typesafe' } });
    const handler = (queue.process as unknown as ReturnType<typeof vi.fn>).mock.calls[0]![1] as (j: unknown) => Promise<void>;
    await handler({ name: 'flow:scheduled', data: job });
    expect(seen).toMatchObject({ cache, processEnv: { DECISION_PROVIDER: 'typesafe' } });
  });

  it('skips flows deactivated between enqueue and consume', async () => {
    const { db, inserted } = makeDb([flow('f1', {}, 'inactive')]);
    await processFlowEventJob(db, job);
    expect(inserted).toHaveLength(0);
  });
});

const running = (rows: Record<string, unknown>[]) => rows.filter((r) => r['status'] === 'running');

describe('flow run budget (a flow that triggers itself)', () => {
  const job = (flowId = 'f1', siteId = 's1'): FlowEventJob => ({ siteId, flowId, event: EVENT });

  it('caps the runs of one flow per minute, so a self-triggering loop stops', async () => {
    // An event flow whose `http` step writes an item through the public API
    // triggers itself again; each hop is one more job. Simulate 100 hops.
    const { db, inserted } = makeDb([flow('f1', {})]);
    const cache = new MemoryCacheProvider();
    for (let i = 0; i < 100; i++) await processFlowEventJob(db, job(), undefined, { cache, processEnv: { FLOW_RUNS_PER_MINUTE: '10' } });
    // Refused runs are no longer acked away: without a queue to defer to they
    // are recorded as `skipped`. Ten ran.
    expect(running(inserted)).toHaveLength(10);
  });

  it('caps a site per hour across its flows, and isolates other sites', async () => {
    const cache = new MemoryCacheProvider();
    const env = { FLOW_SITE_RUNS_PER_HOUR: '5' };
    const a = makeDb([flow('f1', {})]);
    for (let i = 0; i < 4; i++) await processFlowEventJob(a.db, job('f1'), undefined, { cache, processEnv: env });
    for (let i = 0; i < 4; i++) await processFlowEventJob(a.db, job('f2'), undefined, { cache, processEnv: env });
    expect(running(a.inserted)).toHaveLength(5);
    const b = makeDb([flow('f9', {})]);
    await processFlowEventJob(b.db, job('f9', 's2'), undefined, { cache, processEnv: env });
    expect(running(b.inserted)).toHaveLength(1);
  });

  it('holds under a concurrent burst, and 0 is a kill switch', async () => {
    const cache = new MemoryCacheProvider();
    const burst = makeDb([flow('f1', {})]);
    await Promise.all(Array.from({ length: 40 }, () => processFlowEventJob(burst.db, job(), undefined, { cache, processEnv: { FLOW_RUNS_PER_MINUTE: '7' } })));
    expect(running(burst.inserted)).toHaveLength(7);
    const off = makeDb([flow('f3', {})]);
    await processFlowEventJob(off.db, job('f3'), undefined, { cache, processEnv: { FLOW_RUNS_PER_MINUTE: '0' } });
    expect(running(off.inserted)).toHaveLength(0);
  });

  it('fails closed without a counter', async () => {
    const { db, inserted } = makeDb([flow('f1', {})]);
    // Throws (the queue retries the job) instead of acking it away; nothing runs.
    await expect(processFlowEventJob(db, job())).rejects.toThrow(/unavailable/i);
    expect(inserted).toHaveLength(0);
  });
});
