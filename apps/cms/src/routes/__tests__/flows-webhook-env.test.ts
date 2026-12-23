import type { Database } from '@lumibase/database';
import { MemoryCacheProvider } from '@lumibase/runtime';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import type { AppEnv } from '../../env';

/**
 * The webhook trigger runs the flow inline. Its run env must carry the
 * deployment env as `processEnv`: on Workers the bindings are not in
 * process.env, and the run's ai:decision / automation nodes (and the harness
 * write ceilings they pass on) read their configuration from it.
 */
const calls = vi.hoisted(() => ({ extras: [] as unknown[] }));

vi.mock('../../services/flow-run-service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/flow-run-service')>();
  return {
    ...actual,
    executeFlowGraph: async (...args: unknown[]) => {
      calls.extras.push(args[7]);
      return { status: 'success', steps: {} };
    },
  };
});

const { flowsRouter } = await import('../flows');

const FLOW = {
  id: 'f1', siteId: '__default__', name: 'wh', status: 'active', triggerType: 'webhook',
  triggerOptions: { token: 'secret-token' }, graph: { entry: 'n1', nodes: [{ id: 'n1', key: 'log', options: {} }] },
};

function fakeDb(): Database {
  return {
    select() {
      const b: Record<string, unknown> = { from: () => b, where: () => Promise.resolve([FLOW]) };
      return b;
    },
    insert: () => ({ values: (v: Record<string, unknown>) => ({ returning: () => Promise.resolve([{ id: 'run_1', ...v }]) }) }),
    update: () => ({ set: () => ({ where: () => Promise.resolve([]) }) }),
  } as unknown as Database;
}

describe('POST /api/v1/flows/:id/trigger: run env', () => {
  it('passes the deployment env (Workers bindings) to the run as processEnv', async () => {
    const app = new Hono<AppEnv>();
    app.use('*', async (c, next) => {
      c.set('db', fakeDb());
      c.set('siteId', '__default__');
      c.set('runtime', { keys: undefined, cache: new MemoryCacheProvider() } as never);
      await next();
    });
    app.route('/api/v1/flows', flowsRouter);
    const bindings = { AGENT_MAX_WRITES_PER_MINUTE: '3' };
    const res = await app.request('/api/v1/flows/f1/trigger', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-flow-token': 'secret-token' },
      body: '{}',
    }, bindings);
    expect(res.status).toBe(200);
    expect(calls.extras).toHaveLength(1);
    expect(calls.extras[0]).toMatchObject({ processEnv: bindings });
  });
});
