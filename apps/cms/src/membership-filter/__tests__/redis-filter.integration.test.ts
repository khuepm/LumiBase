import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDockerRuntime, RedisMembershipFilter } from '@lumibase/runtime/docker';
import { membershipFilterContract } from './contract';

/**
 * The Redis adapter against a Redis with the Bloom commands (Redis 8 or Redis
 * Stack). CI provides one in the DB integration job; skipped without the URL.
 */
const url = process.env.REDIS_BLOOM_URL;

interface RedisClient {
  keys(pattern: string): Promise<string[]>;
  del(...keys: string[]): Promise<number>;
  exists(key: string): Promise<number>;
  quit(): Promise<unknown>;
}

describe.skipIf(!url)('Redis membership filter', () => {
  // The connection the Docker runtime wires, reached for setup and cleanup only.
  let filter: RedisMembershipFilter;
  let client: RedisClient;
  beforeAll(() => {
    filter = createDockerRuntime({ REDIS_URL: url }).membershipFilter as RedisMembershipFilter;
    client = (filter as unknown as { client: RedisClient }).client;
  });
  afterAll(async () => {
    const keys = await client.keys('lumi:bf:{contract:*');
    if (keys.length > 0) await client.del(...keys);
    await client.quit();
  });

  membershipFilterContract('Redis', () => filter);

  it('answers null when the live generation was evicted', async () => {
    const key = `contract:evicted:${Date.now()}`;
    const token = (await filter.beginRebuild(key, { capacity: 100, errorRate: 0.01, tag: 't' }, { leaseMs: 1 }))!;
    await filter.commitRebuild(key, token);
    await client.del(`lumi:bf:{${key}}:${token}`);
    expect(await filter.mightContain(key, ['a'])).toBeNull();
    // An add must not recreate it as a small, nearly empty filter.
    await filter.add(key, ['a']);
    expect(await client.exists(`lumi:bf:{${key}}:${token}`)).toBe(0);
  });
});

describe('Redis without the Bloom commands', () => {
  const stub = (call: () => Promise<unknown>) => ({ status: 'ready', call: vi.fn(call) });

  it('reports the capability as absent and asks again after a minute', async () => {
    let now = 1;
    const client = stub(async () => [null]);
    const filter = new RedisMembershipFilter(client as never, () => now);
    expect(await filter.isAvailable()).toBe(false);
    expect(await filter.isAvailable()).toBe(false);
    expect(client.call).toHaveBeenCalledTimes(1);
    now += 60_000;
    expect(await filter.isAvailable()).toBe(false);
    expect(client.call).toHaveBeenCalledTimes(2);
  });

  it('does not throw when Redis is down', async () => {
    const filter = new RedisMembershipFilter(stub(async () => { throw new Error('down'); }) as never);
    expect(await filter.isAvailable()).toBe(false);
  });
});
