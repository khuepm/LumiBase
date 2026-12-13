import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/api', () => ({ getApiClient: () => ({}) }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (_k: string, fallback?: string) => fallback ?? _k }),
}));

import { fetchWholeCatalog } from '../marketplace-page';

function listing(n: number) {
  return {
    id: `ext_${n}`,
    name: `Extension ${n}`,
    version: '1.0.0',
    type: 'panel',
    publisher: 'LumiBase',
    marketplaceSlug: `ext-${n}`,
    publishedAt: '2026-12-13T00:00:00.000Z',
  };
}

describe('fetchWholeCatalog', () => {
  it('reads every page, not only the first', async () => {
    const pages = [
      { data: Array.from({ length: 50 }, (_, i) => listing(i)), totalPages: 3 },
      { data: Array.from({ length: 50 }, (_, i) => listing(50 + i)), totalPages: 3 },
      { data: Array.from({ length: 7 }, (_, i) => listing(100 + i)), totalPages: 3 },
    ];
    const request = vi.fn(async (path: string) => {
      const page = Number(new URL(path, 'https://cms.example').searchParams.get('page'));
      return pages[page - 1]!;
    });

    const all = await fetchWholeCatalog(request);

    expect(all).toHaveLength(107);
    expect(new Set(all.map((e) => e.marketplaceSlug)).size).toBe(107);
    expect(request.mock.calls.map(([path]) => path)).toEqual([
      '/api/v1/marketplace/extensions?page=1&perPage=50',
      '/api/v1/marketplace/extensions?page=2&perPage=50',
      '/api/v1/marketplace/extensions?page=3&perPage=50',
    ]);
  });

  it('makes one request for a catalog that fits one page', async () => {
    const request = vi.fn(async () => ({ data: [listing(1)], totalPages: 1 }));
    await expect(fetchWholeCatalog(request)).resolves.toHaveLength(1);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('stops at an empty page even if the server keeps promising more', async () => {
    const request = vi.fn(async () => ({ data: [], totalPages: 99 }));
    await expect(fetchWholeCatalog(request)).resolves.toEqual([]);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('treats a response without totalPages as the only page', async () => {
    const request = vi.fn(async () => ({ data: [listing(1), listing(2)] }));
    await expect(fetchWholeCatalog(request)).resolves.toHaveLength(2);
    expect(request).toHaveBeenCalledTimes(1);
  });
});
