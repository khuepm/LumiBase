import { describe, expect, it, vi } from 'vitest';
import type { Job } from '../interfaces';

/**
 * Both queue adapters tell a handler which delivery it is running and how many
 * the queue makes, so a handler can record work on its last delivery instead
 * of letting it fall into the failed set / DLQ unrecorded.
 */

const processors = vi.hoisted(() => [] as Array<(job: unknown) => Promise<void>>);
vi.mock('bullmq', () => ({
  Queue: class {},
  Worker: class {
    constructor(_name: string, processor: (job: unknown) => Promise<void>) {
      processors.push(processor);
    }
  },
}));

describe('queue delivery attempts', () => {
  it('BullMQ: attempt = attemptsMade + 1, maxAttempts = opts.attempts', async () => {
    const { BullMQProvider } = await import('../adapters/docker/queue');
    const seen: Job[] = [];
    new BullMQProvider({} as never).process('q', async (job) => { seen.push(job); });
    await processors[0]!({ id: 'j1', name: 'n', data: {}, attemptsMade: 2, opts: { attempts: 3 } });
    expect(seen[0]).toMatchObject({ attempt: 3, maxAttempts: 3 });
  });

  it('Cloudflare: handleMessage passes the delivery through', async () => {
    const { CloudflareQueueProvider } = await import('../adapters/cloudflare/queue');
    const provider = new CloudflareQueueProvider({});
    const seen: Job[] = [];
    provider.process('q', async (job) => { seen.push(job); });
    await provider.handleMessage('q', { id: 'm', jobName: 'n', data: {} }, { attempt: 2, maxAttempts: 3 });
    await provider.handleMessage('q', { id: 'm', jobName: 'n', data: {} });
    expect(seen[0]).toMatchObject({ attempt: 2, maxAttempts: 3 });
    expect(seen[1]!.attempt).toBeUndefined();
  });
});
