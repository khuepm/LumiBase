import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import postgres from 'postgres';
import { extensions, type Database } from '@lumibase/database';
import { MemoryCacheProvider, MemoryRateLimiter, type RuntimeContext } from '@lumibase/runtime';
import app from '../index';
import { setRuntimeFactory } from '../middleware/runtime';
import type { AppEnv } from '../env';
import { connectDbIntegration, dbIntegrationUrl, hasDbIntegrationUrl } from './helpers/db-harness';

/**
 * #645 (epic #643 M02) — the public catalog through the REAL `index.ts` app:
 * a request with no `X-Lumi-Site` and no credentials reaches the handler
 * (the tenant/auth chain of `api` never runs), reads real rows from Postgres,
 * and returns only listable global rows. The authenticated catalog keeps
 * demanding a tenant. Route-level edge cases: `marketplace-public.test.ts`.
 */

const BASE_ENV = { LUMIBASE_RUNTIME: 'docker' } as Record<string, string>;

describe.skipIf(!hasDbIntegrationUrl)('public marketplace catalog — full app (#645)', () => {
  let db: Database;
  let client: postgres.Sql;

  beforeAll(async () => {
    db = await connectDbIntegration('marketplace-public');
    client = postgres(dbIntegrationUrl!, { max: 2, prepare: false });
    setRuntimeFactory(
      () =>
        ({
          cache: new MemoryCacheProvider(),
          rateLimiter: new MemoryRateLimiter(),
          database: {
            getConnection: () => client,
            getSystemConnection: () => client,
            hasSystemConnection: () => false,
            close: async () => {},
          },
        }) as unknown as RuntimeContext,
    );
  });

  afterAll(async () => {
    setRuntimeFactory(null);
    await client?.end();
  });

  beforeEach(async () => {
    await db.execute(sql`TRUNCATE TABLE lumibase_extensions, lumibase_extension_votes RESTART IDENTITY CASCADE`);
    const base = {
      siteId: null,
      type: 'hook',
      bundleUrl: 'https://cdn.example.com/b.js',
      bundleSha256: 'b'.repeat(64),
      publisher: 'Acme',
    };
    await db.insert(extensions).values([
      { ...base, name: 'Hits', marketplaceSlug: 'hits', version: '1.0.0', publishedAt: new Date() },
      { ...base, name: 'Hits', marketplaceSlug: 'hits', version: '1.2.0', publishedAt: new Date() },
      { ...base, name: 'Hits', marketplaceSlug: 'hits', version: '2.0.0-rc.1', publishedAt: new Date() },
      { ...base, name: 'Approved', marketplaceSlug: 'approved', version: '1.0.0', publishedAt: new Date(), submissionStatus: 'approved' },
      { ...base, name: 'Pending', marketplaceSlug: 'pending', version: '1.0.0', submissionStatus: 'pending', submittedBy: null },
      { ...base, name: 'Rejected', marketplaceSlug: 'rejected', version: '1.0.0', publishedAt: new Date(), submissionStatus: 'rejected' },
      { ...base, name: 'Draft', marketplaceSlug: 'draft', version: '1.0.0', publishedAt: null },
    ]);
  });

  function get(path: string, env: Record<string, string>, init?: RequestInit) {
    return app.request(path, init, { ...BASE_ENV, ...env } as unknown as AppEnv['Bindings']);
  }

  it('answers anonymously with no X-Lumi-Site, from listable global rows only', async () => {
    const res = await get('/api/v1/public/marketplace/extensions', { MARKETPLACE_PUBLIC_CATALOG: 'true' });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('public, max-age=60, stale-while-revalidate=300');
    expect(res.headers.get('etag')).toBeTruthy();
    const body = (await res.json()) as { data: Array<{ slug: string; latestVersion: string }> };
    expect(body.data.map((e) => e.slug).sort()).toEqual(['approved', 'hits']);
    expect(body.data.find((e) => e.slug === 'hits')!.latestVersion).toBe('1.2.0');

    const detail = await get('/api/v1/public/marketplace/extensions/hits', { MARKETPLACE_PUBLIC_CATALOG: 'true' });
    expect(detail.status).toBe(200);
    for (const slug of ['pending', 'rejected', 'draft', 'missing']) {
      const res404 = await get(`/api/v1/public/marketplace/extensions/${slug}`, { MARKETPLACE_PUBLIC_CATALOG: 'true' });
      expect(res404.status, slug).toBe(404);
    }

    const download = await get(
      '/api/v1/public/marketplace/extensions/hits/download',
      { MARKETPLACE_PUBLIC_CATALOG: 'true' },
      { redirect: 'manual', headers: { 'CF-Connecting-IP': '198.51.100.20' } },
    );
    expect(download.status).toBe(302);
    expect(download.headers.get('x-bundle-sha256')).toBe('b'.repeat(64));
    // No resolvable client IP: served, but never counted (no shared dedupe slot).
    const ipless = await get(
      '/api/v1/public/marketplace/extensions/hits/download',
      { MARKETPLACE_PUBLIC_CATALOG: 'true' },
      { redirect: 'manual' },
    );
    expect(ipless.status).toBe(302);
    const counted = await db.execute<{ total: number }>(
      sql`SELECT sum(download_count)::int AS total FROM lumibase_extensions WHERE marketplace_slug = 'hits'`,
    );
    expect(counted[0]?.total).toBe(1);
  });

  it('is a plain 404 when the catalog is not enabled (self-hosted default)', async () => {
    const res = await get('/api/v1/public/marketplace/extensions', {});
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ errors: [{ code: 'NOT_FOUND', message: 'Route not found.' }] });
  });

  it('leaves the authenticated catalog behind the tenant + auth chain', async () => {
    const res = await get('/api/v1/marketplace/extensions', { MARKETPLACE_PUBLIC_CATALOG: 'true' });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
    const body = (await res.json()) as { errors: Array<{ code: string }> };
    expect(['TENANT_REQUIRED', 'UNAUTHENTICATED', 'UNAUTHORIZED']).toContain(body.errors[0]!.code);
  });
});
