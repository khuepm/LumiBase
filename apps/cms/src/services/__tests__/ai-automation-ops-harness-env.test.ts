import type { Database } from '@lumibase/database';
import { describe, expect, it, vi } from 'vitest';

/**
 * The governed write of a flow automation node builds an `AISecureHarness`.
 * Its write ceilings (`AGENT_*_WRITES_PER_MINUTE`) come from the env it is
 * given, so the wiring must hand it a real record: the run's `processEnv`
 * (the Workers bindings, or the Node worker's env), and the Node process env
 * when a caller of the flow runner omits `processEnv`.
 */
const captured = vi.hoisted(() => ({ configs: [] as Array<Record<string, unknown>> }));

vi.mock('../ai-harness', () => ({
  AISecureHarness: class {
    constructor(config: Record<string, unknown>) {
      captured.configs.push(config);
    }
    async execute(): Promise<{ success: true; data: null }> {
      return { success: true, data: null };
    }
  },
}));

vi.mock('../item-service-factory', () => ({
  itemServiceForPrincipal: () => ({}),
}));

const { automationRuntimeFromEnv } = await import('../ai-automation-ops');
type Runtime = ReturnType<typeof automationRuntimeFromEnv>;
type WriteArgs = Parameters<Runtime['governedWrite']>;

async function harnessEnvFor(runEnv: Record<string, unknown>): Promise<unknown> {
  captured.configs.length = 0;
  const runtime = automationRuntimeFromEnv({ db: {} as Database, siteId: 'site_1', ...runEnv });
  await runtime.governedWrite(
    { userId: 'u1' } as unknown as WriteArgs[0],
    { capabilities: ['content:write'] } as unknown as WriteArgs[1],
    { siteId: 'site_1', kind: 'user', id: 'u1' } as unknown as WriteArgs[2],
    { collection: 'posts', itemId: 'i1', data: { tags: ['a'] }, title: 'Apply tags' } as unknown as WriteArgs[3],
  );
  expect(captured.configs).toHaveLength(1);
  return captured.configs[0]!['env'];
}

describe('automation governed write: harness env wiring', () => {
  it('passes the run processEnv (e.g. the Workers bindings) through', async () => {
    const bindings = { AGENT_MAX_WRITES_PER_MINUTE: '3' };
    expect(await harnessEnvFor({ processEnv: bindings })).toBe(bindings);
  });

  it('gives the harness a defined env when the caller omits processEnv', async () => {
    const env = await harnessEnvFor({});
    expect(env).toBeDefined();
    expect(env).toBe(process.env);
  });
});
