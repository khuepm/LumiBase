import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Database } from '@lumibase/database';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import { dropSites, flowsApp, resetSites } from '../../__tests__/helpers/flows-db';

/** Node coordinates survive a save and a reload (B116), on real Postgres. */

const SITES = ['site_fpos_a'];

describe.skipIf(!hasDbIntegrationUrl)('flow node positions — DB integration', () => {
  let db: Database;
  beforeAll(async () => {
    db = await connectDbIntegration('flows-position');
  });
  afterAll(() => dropSites(db, SITES));
  beforeEach(() => resetSites(db, SITES));

  const body = (position?: unknown) => ({
    name: 'P',
    triggerType: 'manual',
    status: 'active',
    graph: { entry: 'n1', nodes: [{ id: 'n1', key: 'log', ...(position === undefined ? {} : { position }) }] },
  });

  it('POST then GET, and PATCH then GET, return the position that was sent', async () => {
    const api = flowsApp(db, SITES[0]!);
    const created = await api('POST', '', body({ x: 120.5, y: -40 }));
    expect(created.status).toBe(201);
    const id = created.body.data.id as string;
    expect((await api('GET', `/${id}`)).body.data.graph.nodes[0].position).toEqual({ x: 120.5, y: -40 });

    const patched = await api('PATCH', `/${id}`, { graph: body({ x: 7, y: 8 }).graph });
    expect(patched.status).toBe(200);
    expect((await api('GET', `/${id}`)).body.data.graph.nodes[0].position).toEqual({ x: 7, y: 8 });
  });

  it('accepts a node without a position', async () => {
    const api = flowsApp(db, SITES[0]!);
    const created = await api('POST', '', body());
    expect(created.status).toBe(201);
    expect(created.body.data.graph.nodes[0]).not.toHaveProperty('position');
  });

  it.each([
    ['out of range', { x: 1_000_001, y: 0 }],
    ['wrong type', { x: '1', y: 0 }],
    ['missing y', { x: 1 }],
    ['NaN and Infinity (null in JSON)', { x: Number.NaN, y: Number.POSITIVE_INFINITY }],
  ])('refuses a position that is %s', async (_name, position) => {
    const api = flowsApp(db, SITES[0]!);
    const res = await api('POST', '', body(position));
    expect(res.status).toBe(400);
    expect(res.body.errors[0].code).toBe('VALIDATION');
  });

  it('refuses an overflowing number literal, which JSON.parse reads as Infinity', async () => {
    const api = flowsApp(db, SITES[0]!);
    const res = await api('POST', '', '{"name":"P","triggerType":"manual","graph":{"nodes":[{"id":"n1","key":"log","position":{"x":1e999,"y":0}}]}}');
    expect(res.status).toBe(400);
    expect(res.body.errors[0].code).toBe('VALIDATION');
  });
});
