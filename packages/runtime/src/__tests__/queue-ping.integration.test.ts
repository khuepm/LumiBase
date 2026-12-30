import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BullMQProvider } from '../adapters/docker/queue';
import { CloudflareQueueProvider } from '../adapters/cloudflare/queue';

const connect = (url: string) =>
  new Redis(url, { maxRetriesPerRequest: null, enableOfflineQueue: false, lazyConnect: true, retryStrategy: () => null });

describe('queue ping', () => {
  it('Cloudflare: true when a producer binding exists', async () => {
    const binding = { send: async () => {}, sendBatch: async () => {} };
    expect(await new CloudflareQueueProvider({ q: binding }).ping()).toBe(true);
    expect(await new CloudflareQueueProvider({}).ping()).toBe(false);
  });

  it('BullMQ: rejects when Redis does not answer', async () => {
    const dead = connect('redis://127.0.0.1:1');
    dead.on('error', () => {});
    await dead.connect().catch(() => {});
    await expect(new BullMQProvider(dead).ping()).rejects.toThrow();
    dead.disconnect();
  });
});

describe.skipIf(!process.env.REDIS_URL)('queue ping (real Redis)', () => {
  let redis: Redis;
  const keysOf = async (name: string) => (await redis.keys(`bull:${name}:*`)).length;
  beforeAll(async () => {
    redis = connect(process.env.REDIS_URL!);
    await redis.connect();
  });
  afterAll(async () => {
    await redis.quit();
  });

  it('leaves nothing behind', async () => {
    const provider = new BullMQProvider(redis);
    const before = await redis.dbsize();
    for (let i = 0; i < 100; i++) expect(await provider.ping()).toBe(true);
    expect(await redis.dbsize()).toBe(before);
  });

  it('removeQueue empties one queue and leaves the others', async () => {
    const provider = new BullMQProvider(redis);
    const [old, other] = [`old-${Date.now()}`, `other-${Date.now()}`];
    for (let i = 0; i < 5; i++) await provider.enqueue(old, 'probe', {});
    const kept = await provider.enqueue(other, 'work', {});
    await provider.removeQueue(old);
    expect(await keysOf(old)).toBe(0);
    expect((await provider.getStatus(other, kept))?.id).toBe(kept);
    await provider.removeQueue(old);
    await provider.removeQueue(other);
    await provider.close();
  });
});
