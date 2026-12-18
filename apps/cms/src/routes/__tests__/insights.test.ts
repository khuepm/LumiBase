import type { Database } from '@lumibase/database';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppEnv } from '../../env';

const h = vi.hoisted(() => ({
  bundle: { admin: true, appAccess: true } as { admin: boolean; appAccess: boolean },
  readPerm: { rule: null, fields: ['*'] } as Record<string, unknown> | null,
  runPanel: vi.fn(),
}));

vi.mock('../../services/item-service-factory', () => ({
  permissionServiceForRequest: () => ({
    bundle: async () => h.bundle,
    canAccess: async () => h.readPerm,
    whereFor: () => undefined,
  }),
}));

const { insightsRouter } = await import('../insights');

beforeEach(() => {
  h.bundle = { admin: true, appAccess: true };
  h.readPerm = { rule: null, fields: ['*'] };
});

const DASH = {
  id: 'dash_1',
  siteId: '__default__',
  name: 'Ops',
  icon: null as string | null,
  color: null as string | null,
  note: null as string | null,
  createdBy: null as string | null,
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  updatedAt: new Date('2026-01-01T00:00:00.000Z'),
};

interface Opts {
  dashRows?: (typeof DASH)[];
  inserted?: Record<string, unknown>[];
  updated?: Record<string, unknown>[];
  deleted?: { id: string }[];
}

function fakeDb(opts: Opts): Database {
  const selectChain = {
    from: () => selectChain,
    where: () => selectChain,
    limit: () => Promise.resolve(opts.dashRows ?? []),
    // listing (no .limit) awaits at .where
    then: (res: (v: unknown) => void) => res(opts.dashRows ?? []),
  };
  const insertChain = {
    values: () => insertChain,
    returning: () => Promise.resolve(opts.inserted ?? [{ ...DASH }]),
  };
  const updateChain = {
    set: () => updateChain,
    where: () => updateChain,
    returning: () => Promise.resolve(opts.updated ?? []),
  };
  const deleteChain = {
    where: () => deleteChain,
    returning: () => Promise.resolve(opts.deleted ?? []),
  };
  return {
    select: () => selectChain,
    insert: () => insertChain,
    update: () => updateChain,
    delete: () => deleteChain,
  } as unknown as Database;
}

function buildApp(opts: Opts): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    c.set('db', fakeDb(opts));
    c.set('siteId', '__default__');
    c.set('auth', { userId: 'u1', roles: [] } as never);
    c.set('runtime', { cache: {} } as never);
    await next();
  });
  app.route('/api/v1/dashboards', insightsRouter);
  return app;
}

describe('POST /api/v1/dashboards', () => {
  it('creates a dashboard', async () => {
    const res = await buildApp({ inserted: [{ ...DASH, name: 'New' }] }).request('/api/v1/dashboards', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'New' }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { data: { name: string } };
    expect(body.data.name).toBe('New');
  });

  it('400s when name is missing', async () => {
    const res = await buildApp({}).request('/api/v1/dashboards', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
  });
});

describe('GET /api/v1/dashboards/:id', () => {
  it('returns a dashboard in this site', async () => {
    const res = await buildApp({ dashRows: [DASH] }).request('/api/v1/dashboards/dash_1');
    expect(res.status).toBe(200);
  });

  it('404s for a dashboard not in this site', async () => {
    const res = await buildApp({ dashRows: [] }).request('/api/v1/dashboards/other');
    expect(res.status).toBe(404);
  });
});

describe('POST /api/v1/dashboards/:id/panels', () => {
  it('404s when the parent dashboard is absent', async () => {
    const res = await buildApp({ dashRows: [] }).request('/api/v1/dashboards/ghost/panels', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'p',
        type: 'metric',
        position: { x: 0, y: 0, w: 4, h: 4 },
        query: { collection: 'orders', aggregate: 'count' },
      }),
    });
    expect(res.status).toBe(404);
  });

  it('400s when the panel query is invalid (non-count without field)', async () => {
    const res = await buildApp({ dashRows: [DASH] }).request('/api/v1/dashboards/dash_1/panels', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'p',
        type: 'metric',
        position: { x: 0, y: 0, w: 4, h: 4 },
        query: { collection: 'orders', aggregate: 'sum' }, // missing field
      }),
    });
    expect(res.status).toBe(400);
  });
});

describe('DELETE /api/v1/dashboards/:id', () => {
  it('204-style 404 when nothing deleted', async () => {
    const res = await buildApp({ deleted: [] }).request('/api/v1/dashboards/ghost', { method: 'DELETE' });
    expect(res.status).toBe(404);
  });
});

/**
 * Changing dashboards is Studio work; the two query routes are open to every
 * principal, and what they return is decided by that principal's `read`.
 */
describe('who may use the dashboards API', () => {
  const subscriber = () => {
    h.bundle = { admin: false, appAccess: false };
  };
  const json = (method: string, body: unknown) => ({
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

  it.each([
    ['POST', '/api/v1/dashboards', { name: 'Mine' }],
    ['PATCH', '/api/v1/dashboards/dash_1', { name: 'Renamed' }],
    ['DELETE', '/api/v1/dashboards/dash_1', undefined],
    ['POST', '/api/v1/dashboards/dash_1/panels', { name: 'P', type: 'metric', query: { collection: 'x', aggregate: 'count' } }],
    ['PATCH', '/api/v1/dashboards/dash_1/panels/pnl_1', { name: 'P2' }],
    ['DELETE', '/api/v1/dashboards/dash_1/panels/pnl_1', undefined],
    // A panel id that looks like a query route is still a delete.
    ['DELETE', '/api/v1/dashboards/dash_1/panels/preview', undefined],
  ])('refuses %s %s without Studio access', async (method, path, body) => {
    subscriber();
    const res = await buildApp({ dashRows: [DASH], inserted: [DASH], updated: [DASH], deleted: [{ id: 'x' }] }).request(
      path,
      body === undefined ? { method } : json(method, body),
    );
    expect(res.status).toBe(403);
    expect(((await res.json()) as { errors: Array<{ code: string }> }).errors[0]!.code).toBe('FORBIDDEN');
  });

  it('lets a role with Studio access create a dashboard', async () => {
    h.bundle = { admin: false, appAccess: true };
    const res = await buildApp({ inserted: [DASH] }).request('/api/v1/dashboards', json('POST', { name: 'Ops' }));
    expect(res.status).toBe(201);
  });

  it('answers a preview over a collection the caller cannot read with 403, not its values', async () => {
    subscriber();
    h.readPerm = null;
    const res = await buildApp({}).request(
      '/api/v1/dashboards/any-id/panels/preview',
      json('POST', { collection: 'customers', aggregate: 'count', groupBy: 'ssn', limit: 1000 }),
    );
    expect(res.status).toBe(403);
    const body = (await res.json()) as { errors: Array<{ code: string }>; data?: unknown };
    expect(body.errors[0]!.code).toBe('FORBIDDEN');
    expect(body.data).toBeUndefined();
  });
});
