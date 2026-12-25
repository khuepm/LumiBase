import type { Database } from '@lumibase/database';
import type { RuntimeContext } from '@lumibase/runtime';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AGENT_RUNS_QUEUE } from '../../../services/agent-run-worker';
import { capabilityFacts } from '../capabilities';
import { readProbe, resetReadProbesForTests } from '../probes/read';
import { testRuntime } from './doctor-harness';

const CONFIGURED = {
  LLM_PROVIDER: 'openai', OPENAI_API_KEY: 'sk-x', LUMIBASE_SMTP_URL: 'smtp://localhost:1', LUMIBASE_MAIL_FROM: 'a@b.example', MEILISEARCH_HOST: 'http://m',
};
const collect = (env: Record<string, unknown>, runtime = testRuntime()) => capabilityFacts({ db: {} as Database, siteId: 'site', env, runtime });
const facts = async (env: Record<string, unknown>, runtime?: RuntimeContext) =>
  Object.fromEntries((await collect(env, runtime)).map(({ status, findings }) => [status.capability, [status.evidence, findings.map((f) => f.code)]]));
const VERIFIED = ['verified', []];
const UNVERIFIED = ['configured', ['PROVIDER_UNVERIFIED']];
const MISSING = ['not_configured', ['PROVIDER_MISSING']];
const DOWN = ['failed', ['PROVIDER_UNREACHABLE']];

beforeEach(() => {
  resetReadProbesForTests();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('capabilityFacts', () => {
  it('Docker without any configuration', async () => {
    for (const env of [{}, { LLM_PROVIDER: 'echo' }, { LLM_PROVIDER: '' }]) {
      expect(await facts(env)).toEqual({
        llm: ['not_configured', ['LLM_ECHO_ONLY']], email: ['not_configured', ['EMAIL_TRANSPORT_MISSING']],
        search: ['unknown', ['PROVIDER_STATE_UNKNOWN']], queue: VERIFIED, storage: VERIFIED, cache: VERIFIED,
      });
    }
  });

  it('calls what it cannot ask for free configured, never verified', async () => {
    const all = await collect(CONFIGURED);
    expect(await facts(CONFIGURED)).toEqual({ llm: UNVERIFIED, email: UNVERIFIED, search: VERIFIED, queue: VERIFIED, storage: VERIFIED, cache: VERIFIED });
    for (const { status } of all) {
      const proven = status.evidence === 'verified';
      expect([status.verifiedBy, typeof status.verifiedAt], status.capability).toEqual(proven ? ['read_probe', 'string'] : [undefined, 'undefined']);
    }
  });

  it('an AI provider that is named without its key is unknown, not healthy', async () => {
    const { llm } = await facts({ LLM_PROVIDER: 'openai' });
    expect(llm![0]).not.toBe('configured');
  });

  it('Workers: a queue can only be sent to, and MailChannels is nobody\'s configuration', async () => {
    const workers = testRuntime({ runtime: 'cloudflare' } as never);
    expect(await facts({ LUMIBASE_RUNTIME: 'cloudflare' }, workers)).toEqual({
      llm: ['not_configured', ['LLM_ECHO_ONLY']], email: ['unknown', ['PROVIDER_STATE_UNKNOWN', 'EMAIL_FROM_DEFAULT']],
      search: MISSING, queue: MISSING, storage: MISSING, cache: MISSING,
    });
    expect(await facts({ LUMIBASE_RUNTIME: 'cloudflare', QUEUES: {}, MEDIA: {}, CONFIG_CACHE: {} }, workers)).toMatchObject({
      queue: UNVERIFIED, storage: VERIFIED, cache: VERIFIED,
    });
  });

  it('a provider that throws, or a cache that does not answer, is down', async () => {
    const dead = async () => { throw new Error('connect ECONNREFUSED canary-host'); };
    const runtime = testRuntime({
      cache: { getEntry: async () => ({ state: 'unavailable' }) }, storage: { list: dead }, search: { getIndex: dead }, queue: { getStatus: dead },
    } as never);
    expect(await facts(CONFIGURED, runtime)).toMatchObject({ cache: DOWN, storage: DOWN, search: DOWN, queue: DOWN });
    const all = await collect(CONFIGURED, runtime);
    expect(all.find((f) => f.status.capability === 'storage')!.findings).toMatchObject([{ severity: 'blocker', data: { capability: 'storage', reason: 'error' } }]);
    expect(JSON.stringify(all)).not.toMatch(/canary|openai/);
  });

  it('a provider that hangs is down after the limit', async () => {
    vi.useFakeTimers();
    const pending = readProbe('storage', testRuntime({ storage: { list: () => new Promise(() => {}) } } as never));
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await pending).toMatchObject({ ok: false, reason: 'timeout' });
  });

  it('a search server without the index works', async () => {
    const runtime = testRuntime({ search: { getIndex: async () => { throw new Error('Index `_health` not found.'); } } } as never);
    expect((await facts(CONFIGURED, runtime)).search).toEqual(VERIFIED);
  });
});

describe('read probes', () => {
  /** Providers on which every method is recorded; only the reads exist in {@link testRuntime}. */
  const recording = () => {
    const calls: string[] = [];
    const real = testRuntime() as unknown as Record<string, Record<string, (...args: unknown[]) => unknown>>;
    const watch = (name: string) =>
      new Proxy({}, { get: (_t, method: string) => (...args: unknown[]) => { calls.push(`${name}.${method}`); if (name === 'queue') expect(args[0]).toBe(AGENT_RUNS_QUEUE); return real[name]![method]?.(...args) ?? Promise.resolve(null); } });
    return { calls, runtime: testRuntime({ cache: watch('cache'), storage: watch('storage'), search: watch('search'), queue: watch('queue') } as never) };
  };

  it('ask each provider once a minute, with a read', async () => {
    const { calls, runtime } = recording();
    const start = new Date('2027-01-01T00:00:00Z');
    for (let i = 0; i < 100; i++) {
      for (const name of ['cache', 'storage', 'search', 'queue'] as const) expect(await readProbe(name, runtime, new Date(start.getTime() + i * 500))).toMatchObject({ ok: true, at: start });
    }
    expect(calls.sort()).toEqual(['cache.getEntry', 'queue.getStatus', 'search.getIndex', 'storage.list']);
    await readProbe('cache', runtime, new Date(start.getTime() + 60_000));
    expect(calls).toHaveLength(5);
  });
});
