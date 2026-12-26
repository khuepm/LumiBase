import type { Database } from '@lumibase/database';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import type { AppEnv } from '../../env';
import { RELEASE_ITEMS_PER_PATCH, releasesRouter } from '../releases';

/**
 * Route-wiring + validation tests for /api/v1/releases (Phase C). The create
 * path inserts and returns a row (no ItemService), so a fluent fake DB suffices;
 * publish is covered by release-service.db.integration.test.ts.
 *
 * **Validates: Requirements 1, 4 (route wiring + input validation)**
 */

function fakeDb(insertReturns: unknown[] = [{ id: 'rel_1', status: 'draft', name: 'X' }]): Database {
  const selectFluent = {
    from: () => selectFluent,
    innerJoin: () => selectFluent,
    where: () => selectFluent,
    orderBy: () => selectFluent,
    limit: () => selectFluent,
    offset: () => Promise.resolve([]),
    then: (res: (v: unknown) => void) => Promise.resolve([]).then(res),
  };
  return {
    select: () => selectFluent,
    insert: () => ({
      values: () => ({ returning: () => Promise.resolve(insertReturns) }),
    }),
  } as unknown as Database;
}

function buildApp(db: Database): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    c.set('db', db);
    c.set('siteId', 'site_1');
    (c as unknown as { env: Record<string, unknown> }).env = {};
    // A site key: creating and listing need no item right. Who may do what is
    // covered by editorial-releases-access.db.integration.test.ts.
    c.set('auth', { type: 'api_key', apiKeyId: 'key_1', apiKey: { id: 'key_1' }, roles: [], raw: {} } as AppEnv['Variables']['auth']);
    c.set('runtime', {} as AppEnv['Variables']['runtime']);
    await next();
  });
  app.route('/api/v1/releases', releasesRouter);
  return app;
}

describe('POST /api/v1/releases', () => {
  it('creates a draft release (Req 1)', async () => {
    const res = await buildApp(fakeDb()).request('/api/v1/releases', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Spring launch' }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { data: { id: string } };
    expect(body.data.id).toBe('rel_1');
  });

  it('rejects a missing name with 422 (Req 1)', async () => {
    const res = await buildApp(fakeDb()).request('/api/v1/releases', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ description: 'no name' }),
    });
    expect(res.status).toBe(422);
    const body = (await res.json()) as { errors: Array<{ code: string }> };
    expect(body.errors[0]?.code).toBe('VALIDATION_FAILED');
  });

  it('rejects an invalid targetStatus in addItems (Req 2.5)', async () => {
    const res = await buildApp(fakeDb()).request('/api/v1/releases/rel_1', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ addItems: [{ collection: 'a', itemId: 'i', targetStatus: 'bogus' }] }),
    });
    expect(res.status).toBe(422);
  });

  it.each(['addItems', 'removeItems'] as const)('refuses more than the per-request cap in %s, before any work', async (field) => {
    const items = Array.from({ length: RELEASE_ITEMS_PER_PATCH + 1 }, (_, i) => ({ collection: 'a', itemId: `i${i}` }));
    const patch = (list: unknown[]) =>
      // No select/insert fake is reached on a refusal: a 422 here means the cap ran first.
      buildApp({} as Database).request('/api/v1/releases/rel_1', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ [field]: list }),
      });
    const res = await patch(items);
    expect(res.status).toBe(422);
    const body = (await res.json()) as { errors: Array<{ code: string; message: string }> };
    expect(body.errors[0]?.message).toContain(String(RELEASE_ITEMS_PER_PATCH));
    // Exactly the cap is still a valid body (it fails later, on the empty fake).
    expect((await patch(items.slice(1))).status).not.toBe(422);
  });
});

describe('GET /api/v1/releases', () => {
  it('lists releases with pagination meta (Req 4.1)', async () => {
    const res = await buildApp(fakeDb()).request('/api/v1/releases');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: unknown[]; meta: { page: number; pageSize: number } };
    expect(Array.isArray(body.data)).toBe(true);
    expect(body.meta.page).toBe(1);
  });
});
