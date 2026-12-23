import { describe, expect, it, vi } from 'vitest';
import type Redis from 'ioredis';
import { RedisCacheProvider } from '../adapters/docker/cache';

/** A lazy ioredis client with no offline queue: a command before `ready` rejects. */
function lazyClient(opts: { fail?: boolean } = {}) {
  let finish!: () => void;
  const opened = new Promise<void>((resolve) => { finish = resolve; });
  const client = {
    status: 'wait',
    connect: vi.fn(async () => {
      client.status = 'connecting';
      await opened;
      if (opts.fail) {
        client.status = 'end';
        throw new Error('ECONNREFUSED');
      }
      client.status = 'ready';
    }),
    get: vi.fn(async () => {
      if (client.status !== 'ready') throw new Error("Stream isn't writeable and enableOfflineQueue options is false");
      return '"v"';
    }),
    incrby: vi.fn(async () => {
      if (client.status !== 'ready') throw new Error("Stream isn't writeable and enableOfflineQueue options is false");
      return 1;
    }),
  };
  return { client, finish, provider: new RedisCacheProvider(client as unknown as Redis) };
}

describe('RedisCacheProvider while the first connection opens (#1252)', () => {
  it('makes concurrent first callers wait for one connection', async () => {
    const { client, finish, provider } = lazyClient();
    const calls = Promise.all([provider.getEntry('a'), provider.getEntry('b'), provider.increment('n')]);
    await Promise.resolve();
    finish();
    expect(await calls).toEqual([{ state: 'hit', value: 'v' }, { state: 'hit', value: 'v' }, 1]);
    expect(client.connect).toHaveBeenCalledTimes(1);
  });

  it('gives every waiting caller the same failure', async () => {
    const { client, finish, provider } = lazyClient({ fail: true });
    const calls = Promise.allSettled([provider.getEntry('a'), provider.increment('n'), provider.increment('n')]);
    await Promise.resolve();
    finish();
    expect((await calls).map((r) => (r.status === 'fulfilled' ? r.value : 'rejected'))).toEqual([
      { state: 'unavailable' },
      'rejected',
      'rejected',
    ]);
    expect(client.connect).toHaveBeenCalledTimes(1);
  });
});
