import { describe, expect, it } from 'vitest';
import type { KeyMeta } from '@lumibase/runtime';
import { runtimeProviderProbe } from '../provider-probe';

const keys = (...status: KeyMeta['status'][]) => ({ listKeys: async () => status.map((s): KeyMeta => ({ keyId: s, status: s, algo: 'AES-GCM' })) }) as never;
const all = async (runtime: 'cloudflare' | 'docker', env: Record<string, unknown>, k = keys('active')) => {
  const probe = runtimeProviderProbe({ runtime, keys: k }, env);
  return Object.fromEntries(await Promise.all((['cache', 'queue', 'search', 'storage', 'keys'] as const).map(async (n) => [n, await probe(n)])));
};

describe('runtimeProviderProbe', () => {
  it('reads bindings on Workers', async () => {
    expect(await all('cloudflare', {}, keys('retired'))).toEqual({ cache: false, queue: false, search: false, storage: false, keys: false });
    expect(await all('cloudflare', { CONFIG_CACHE: {}, MEDIA: {}, JOBS: { send: () => {} }, MEILISEARCH_HOST: 'h' })).toEqual({
      cache: true, queue: true, search: true, storage: true, keys: true,
    });
  });
  it('on Docker only search and keys can be missing, and search without a host is unknown', async () => {
    const broken = { listKeys: async () => { throw new Error('x'); } } as never;
    expect(await all('docker', {}, broken)).toEqual({ cache: true, queue: true, search: null, storage: true, keys: null });
  });
});
