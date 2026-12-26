import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryCacheProvider } from '@lumibase/runtime';
import type { AppEnv } from '../../env';
import { lastReplicaStatus, resetReadRouting } from '../../services/read-routing';
import type { ReplicaState } from '../../services/replica-probe';
import { healthRouter } from '../health';

const probe = vi.hoisted(() => ({
  answers: [] as Array<{ state: string; lagMs: number | null }>,
  calls: 0,
  delayMs: 0,
  primary: undefined as unknown,
  replica: undefined as unknown,
}));
vi.mock('../../services/replica-probe', () => ({
  probeReplica: async (deps: { primary: unknown; replica: unknown }) => {
    probe.calls += 1;
    probe.primary = deps.primary;
    probe.replica = deps.replica;
    if (probe.delayMs) await new Promise((done) => setTimeout(done, probe.delayMs));
    const answer = probe.answers.length > 1 ? probe.answers.shift() : probe.answers[0];
    return { ...answer, checkedAt: Date.now() };
  },
}));

const AUTH = { headers: { authorization: 'Bearer sekret' } };
const ENV = { LUMIBASE_ENV: 'production', METRICS_TOKEN: 'sekret', LUMIBASE_REGION: 'eu-west' };

function build(replica: Array<{ state: ReplicaState; lagMs: number | null }> | null) {
  probe.answers = replica ?? [];
  const sql = async () => [{ ok: 1 }];
  const primaryProbe = async () => [{ ok: 1 }];
  const replicaProbe = async () => [{ ok: 1 }];
  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    c.set('runtime', {
      database: {
        getConnection: () => sql,
        getSystemConnection: () => sql,
        hasReadConnection: () => replica !== null,
        getReadConnection: () => sql,
        getProbeConnection: () => primaryProbe,
        getReadProbeConnection: () => replicaProbe,
      },
      cache: new MemoryCacheProvider(),
      search: { getIndex: async () => ({}) },
      storage: { list: async () => [] },
      queue: { enqueue: async () => 'job' },
    } as never);
    await next();
  });
  app.route('/health', healthRouter);
  return {
    primaryProbe,
    replicaProbe,
    detail: async () => (await (await app.request('/health', AUTH, ENV)).json()) as Record<string, unknown>,
    anonymous: async () => (await (await app.request('/health', {}, ENV)).json()) as Record<string, unknown>,
    ready: async () => app.request('/health/ready', AUTH, ENV),
  };
}

describe('health with a read replica (#931)', () => {
  beforeEach(() => {
    resetReadRouting();
    probe.calls = 0;
    probe.delayMs = 0;
  });

  it('no replica: not mentioned, and the region label is shown', async () => {
    const body = await build(null).detail();
    expect(body).toMatchObject({ status: 'healthy', region: { name: 'eu-west', colo: null } });
    expect(body).not.toHaveProperty('readReplica');
    expect(probe.calls).toBe(0);
  });

  it('healthy: reports state, lag and the time of the check', async () => {
    const body = await build([{ state: 'healthy', lagMs: 120 }]).detail();
    expect(body).toMatchObject({ status: 'healthy', readReplica: { state: 'healthy', lagMs: 120, checkedAt: expect.any(String) } });
    expect(probe.calls).toBe(1);
  });

  it.each([
    ['lagging', 9_000],
    ['unreachable', null],
  ] as const)('%s: degraded, but still ready', async (state, lagMs) => {
    const t = build([{ state, lagMs }]);
    expect(await t.detail()).toMatchObject({ status: 'degraded', readReplica: { state, lagMs }, services: { database: 'healthy' } });
    const callsBefore = probe.calls;
    const ready = await t.ready();
    expect(ready.status).toBe(200);
    expect(probe.calls).toBe(callsBefore); // readiness never waits for the replica
  });

  it('one failed check is repeated before it counts', async () => {
    const t = build([{ state: 'unreachable', lagMs: null }, { state: 'healthy', lagMs: 0 }]);
    expect((await t.detail()).status).toBe('healthy');
    expect(probe.calls).toBe(2);
  });

  it('callers in a row share one measurement: the endpoint is public and not rate limited', async () => {
    const t = build([{ state: 'healthy', lagMs: 0 }]);
    for (let i = 0; i < 20; i += 1) await t.anonymous();
    expect(probe.calls).toBe(1);
  });

  it('callers at the same time share one measurement, failed ones too', async () => {
    probe.delayMs = 30;
    const t = build([{ state: 'unreachable', lagMs: null }]);
    const bodies = await Promise.all(Array.from({ length: 10 }, () => t.detail()));
    expect(probe.calls).toBe(2); // one check and its repeat, not twenty
    for (const body of bodies) expect(body).toMatchObject({ status: 'degraded', readReplica: { state: 'unreachable' } });
  });

  it('measures on the connections kept for the probe, not on the request pools', async () => {
    const t = build([{ state: 'healthy', lagMs: 0 }]);
    await t.detail();
    expect(probe.primary).toBe(t.primaryProbe);
    expect(probe.replica).toBe(t.replicaProbe);
  });

  it('never writes the verdict the read routing uses', async () => {
    await build([{ state: 'unreachable', lagMs: null }]).anonymous();
    expect(lastReplicaStatus()).toBeNull();
    await build([{ state: 'healthy', lagMs: 0 }]).anonymous();
    expect(lastReplicaStatus()).toBeNull();
  });

  it('an anonymous caller learns nothing about the replica or the region', async () => {
    expect(await build([{ state: 'unreachable', lagMs: null }]).anonymous()).toEqual({ status: 'degraded' });
  });
});
