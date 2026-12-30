import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '@lumibase/database';
import { MemoryCacheProvider, type JobOptions, type QueueProvider } from '@lumibase/runtime';
import {
  FLOW_EVENTS_QUEUE,
  processFlowEventJob,
  registerFlowEventWorker,
  type FlowEventJob,
} from '../flow-dispatch';
import { registerHandler } from '../flow-service';
import { flowRunRefusalsTotal } from '../flow-metrics';

/**
 * B1: a run refused by the flow run cap is never acked away silently.
 *   - accounting unavailable → throws (the queue retries);
 *   - rate limited → re-enqueued with a delay to a later window (bounded);
 *   - still cannot run → ONE aggregated `skipped` row per flow per hour + metric;
 *   - scheduled runs have their own site counter (not starved by events).
 */

registerHandler('test:deferral-noop', async () => ({ ok: true }));

const flowRow = (id = 'f1') => ({
  id,
  siteId: 's1',
  status: 'active',
  triggerType: 'event',
  triggerOptions: {},
  graph: { entry: 'n', nodes: [{ id: 'n', key: 'test:deferral-noop' }] },
});

/**
 * Fake drizzle: canned flow; inserts recorded. The skipped row is one upsert
 * (`onConflictDoUpdate` on its deterministic id): every call is recorded in
 * `skippedUpdates`, and only a first id adds a row.
 */
function makeDb() {
  const inserted: Record<string, unknown>[] = [];
  const skippedUpdates: Record<string, unknown>[] = [];
  const db = {
    select: () => ({ from: () => ({ where: async () => [flowRow()] }) }),
    insert: () => ({
      values(v: Record<string, unknown>) {
        inserted.push(v);
        return Object.assign(Promise.resolve(undefined), {
          returning: async () => [{ id: `run_${inserted.length}`, ...v }],
          onConflictDoUpdate: async (cfg: { set: Record<string, unknown> }) => {
            skippedUpdates.push(cfg.set);
            // Conflict on the id: the existing row is updated, no new row.
            if (inserted.filter((r) => r['id'] === v['id']).length > 1) inserted.splice(inserted.lastIndexOf(v), 1);
          },
        });
      },
    }),
    update: () => ({
      set(set: Record<string, unknown>) {
        const isSkip = 'output' in set && !('status' in set); // a run's outcome also writes `output`
        if (isSkip) skippedUpdates.push(set);
        const match = isSkip && inserted.some((r) => r['status'] === 'skipped');
        return { where: () => Object.assign(Promise.resolve(undefined), { returning: async () => (match ? [{ id: 'skip_1' }] : []) }) };
      },
    }),
  };
  return { db: db as unknown as Database, inserted, skippedUpdates };
}

function makeQueue() {
  const enqueued: { name: string; data: FlowEventJob; options?: JobOptions }[] = [];
  const queue = {
    enqueue: vi.fn(async (_q: string, name: string, data: FlowEventJob, options?: JobOptions) => {
      enqueued.push({ name, data, options });
      return `job_${enqueued.length}`;
    }),
    process: vi.fn(),
    getStatus: vi.fn(),
  } as unknown as QueueProvider;
  return { queue, enqueued };
}

const job = (extra: Partial<FlowEventJob> = {}): FlowEventJob => ({
  siteId: 's1',
  flowId: 'f1',
  event: { collection: 'posts', action: 'create', itemId: 'i', payload: {} },
  ...extra,
});
const running = (rows: Record<string, unknown>[]) => rows.filter((r) => r['status'] === 'running');
const skipped = (rows: Record<string, unknown>[]) => rows.filter((r) => r['status'] === 'skipped');
async function metric(trigger: string, outcome: string): Promise<number> {
  const values = (await flowRunRefusalsTotal.get()).values;
  return values.find((v) => v.labels['trigger'] === trigger && v.labels['outcome'] === outcome)?.value ?? 0;
}

afterEach(() => {
  vi.useRealTimers();
});

describe('B1: refused unattended flow runs are not lost', () => {
  it('a 1 000-item import against a 60/min cap runs every item, spread over later minutes', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-23T10:00:00.000Z'));
    const { db, inserted } = makeDb();
    const { queue, enqueued } = makeQueue();
    const cache = new MemoryCacheProvider();
    const extras = { cache, queue, jobName: 'flow:event' };

    for (let i = 0; i < 1_000; i++) await processFlowEventJob(db, job(), undefined, extras);
    expect(running(inserted)).toHaveLength(60);
    expect(enqueued).toHaveLength(940);
    // Each deferred job got its own later minute: at most 60 land in any minute.
    const perMinute = new Map<number, number>();
    for (const e of enqueued) {
      const at = Math.floor((Date.now() + e.options!.delay!) / 60_000);
      perMinute.set(at, (perMinute.get(at) ?? 0) + 1);
    }
    expect(Math.max(...perMinute.values())).toBeLessThanOrEqual(60);
    expect(enqueued.every((e) => e.data.deferrals === 1 && e.name === 'flow:event')).toBe(true);

    // Redeliver each deferred job when it is due: every one runs, none is skipped.
    const due = [...enqueued].sort((a, b) => a.options!.delay! - b.options!.delay!);
    const start = Date.now();
    enqueued.length = 0;
    for (const e of due) {
      vi.setSystemTime(start + e.options!.delay!);
      await processFlowEventJob(db, e.data, undefined, extras);
    }
    expect(running(inserted)).toHaveLength(1_000);
    expect(skipped(inserted)).toHaveLength(0);
    expect(enqueued).toHaveLength(0);
  });

  it('unavailable accounting throws, so the queue retries (Docker worker rethrows)', async () => {
    const { db, inserted } = makeDb();
    const { queue } = makeQueue();
    const before = await metric('event', 'unavailable');
    registerFlowEventWorker({ db, queue }); // no cache: accounting unavailable
    const handler = (queue.process as unknown as ReturnType<typeof vi.fn>).mock.calls[0]![1] as (j: unknown) => Promise<void>;
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(handler({ name: 'flow:event', data: job() })).rejects.toThrow(/unavailable/i);
    log.mockRestore();
    expect(inserted).toHaveLength(0);
    expect(await metric('event', 'unavailable')).toBe(before + 1);
  });

  it('past the deferral bound, a run is recorded: one aggregated skipped row per flow per hour, and a metric', async () => {
    const { db, inserted, skippedUpdates } = makeDb();
    const { queue, enqueued } = makeQueue();
    const cache = new MemoryCacheProvider();
    const env = { FLOW_RUNS_PER_MINUTE: '1', FLOW_RUN_MAX_DEFERRALS: '2' };
    const before = await metric('event', 'skipped');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await processFlowEventJob(db, job(), undefined, { cache, queue, processEnv: env });
    for (let i = 0; i < 50; i++) await processFlowEventJob(db, job({ deferrals: 2 }), undefined, { cache, queue, processEnv: env });
    warn.mockRestore();
    expect(running(inserted)).toHaveLength(1);
    expect(enqueued).toHaveLength(0);
    expect(skipped(inserted)).toHaveLength(1);
    expect(skipped(inserted)[0]).toMatchObject({ siteId: 's1', flowId: 'f1', output: { skipped: 1, scope: 'flow' } });
    expect(skippedUpdates).toHaveLength(50); // one upsert per skip: 1 insert + 49 counter increments
    expect(await metric('event', 'skipped')).toBe(before + 50);
  });

  it('a delay beyond FLOW_RUN_MAX_DEFER_SECONDS is recorded, not pushed further', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-23T10:00:00.000Z'));
    const { db, inserted } = makeDb();
    const { queue, enqueued } = makeQueue();
    const cache = new MemoryCacheProvider();
    // Site hour cap of 1: the refusal waits for the next hour (3 600 s > 60 s bound).
    const env = { FLOW_SITE_RUNS_PER_HOUR: '1', FLOW_RUN_MAX_DEFER_SECONDS: '60' };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await processFlowEventJob(db, job(), undefined, { cache, queue, processEnv: env });
    await processFlowEventJob(db, job(), undefined, { cache, queue, processEnv: env });
    warn.mockRestore();
    expect(enqueued).toHaveLength(0);
    expect(skipped(inserted)).toEqual([expect.objectContaining({ output: expect.objectContaining({ scope: 'site' }) })]);
  });

  it('scheduled runs have their own site counter: an event flood does not starve them', async () => {
    const { db, inserted } = makeDb();
    const { queue, enqueued } = makeQueue();
    const cache = new MemoryCacheProvider();
    const env = { FLOW_SITE_RUNS_PER_HOUR: '5', FLOW_RUNS_PER_MINUTE: '1000' };
    for (let i = 0; i < 20; i++) await processFlowEventJob(db, job(), undefined, { cache, queue, processEnv: env, jobName: 'flow:event' });
    expect(running(inserted)).toHaveLength(5);
    await processFlowEventJob(db, job({ event: undefined, input: { trigger: 'schedule' } }), undefined, { cache, queue, processEnv: env, jobName: 'flow:scheduled' });
    expect(running(inserted)).toHaveLength(6);
    expect(enqueued.every((e) => e.name === 'flow:event')).toBe(true);
  });

  it('a scheduled run the cap refuses is deferred as a scheduled job, or recorded — never dropped', async () => {
    const { db, inserted } = makeDb();
    const { queue, enqueued } = makeQueue();
    const cache = new MemoryCacheProvider();
    const sched = job({ event: undefined, input: { trigger: 'schedule' } });
    await processFlowEventJob(db, sched, undefined, { cache, queue, processEnv: { FLOW_RUNS_PER_MINUTE: '1' }, jobName: 'flow:scheduled' });
    await processFlowEventJob(db, sched, undefined, { cache, queue, processEnv: { FLOW_RUNS_PER_MINUTE: '1' }, jobName: 'flow:scheduled' });
    expect(enqueued).toEqual([expect.objectContaining({ name: 'flow:scheduled', data: expect.objectContaining({ deferrals: 1 }) })]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await processFlowEventJob(db, sched, undefined, { cache, queue, processEnv: { FLOW_SITE_SCHEDULED_RUNS_PER_HOUR: '0' }, jobName: 'flow:scheduled' });
    warn.mockRestore();
    expect(skipped(inserted)).toEqual([expect.objectContaining({ input: expect.objectContaining({ trigger: 'schedule' }) })]);
  });

  it('a failed re-enqueue throws (the queue retries the original), it is not acked', async () => {
    const { db } = makeDb();
    const { queue } = makeQueue();
    (queue.enqueue as unknown as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('queue down'));
    const cache = new MemoryCacheProvider();
    const env = { FLOW_RUNS_PER_MINUTE: '1' };
    await processFlowEventJob(db, job(), undefined, { cache, queue, processEnv: env });
    await expect(processFlowEventJob(db, job(), undefined, { cache, queue, processEnv: env })).rejects.toThrow(/queue down/);
    expect(FLOW_EVENTS_QUEUE).toBe('flow-events');
  });

  it('accounting still unavailable on the last delivery is recorded as a skipped run, not dropped into the DLQ', async () => {
    const { db, inserted } = makeDb();
    const { queue } = makeQueue();
    registerFlowEventWorker({ db, queue }); // no cache: accounting unavailable
    const handler = (queue.process as unknown as ReturnType<typeof vi.fn>).mock.calls[0]![1] as (j: unknown) => Promise<void>;
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // Not the last delivery: still thrown, so the queue retries.
    await expect(handler({ name: 'flow:event', data: job(), attempt: 2, maxAttempts: 3 })).rejects.toThrow(/unavailable/i);
    expect(inserted).toHaveLength(0);
    // The last one: recorded and acked.
    await expect(handler({ name: 'flow:event', data: job(), attempt: 3, maxAttempts: 3 })).resolves.toBeUndefined();
    await expect(handler({ name: 'flow:scheduled', data: job({ event: undefined, input: {} }), attempt: 3, maxAttempts: 3 })).resolves.toBeUndefined();
    log.mockRestore();
    warn.mockRestore();
    expect(running(inserted)).toHaveLength(0);
    expect(skipped(inserted)).toEqual([
      expect.objectContaining({ siteId: 's1', flowId: 'f1', output: expect.objectContaining({ code: 'FLOW_RUN_QUOTA_UNAVAILABLE', skipped: 1 }) }),
    ]);
  });
});
