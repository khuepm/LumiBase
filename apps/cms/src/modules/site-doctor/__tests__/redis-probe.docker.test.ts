import { createRuntime } from '@lumibase/runtime/node';
import type { RuntimeContext } from '@lumibase/runtime';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readProbe, resetReadProbesForTests } from '../probes/read';

/** The real Docker adapters with no Redis behind them: a dead one must not look healthy. */
describe('read probes without Redis', () => {
  afterEach(() => vi.restoreAllMocks());

  it.each(['queue', 'cache'] as const)('%s is down', async (capability) => {
    for (const level of ['warn', 'error', 'log'] as const) vi.spyOn(console, level).mockImplementation(() => {});
    resetReadProbesForTests();
    const runtime = createRuntime({
      LUMIBASE_RUNTIME: 'docker', REDIS_URL: 'redis://127.0.0.1:1', DATABASE_URL: 'postgres://u:p@127.0.0.1:1/none', MEILISEARCH_HOST: 'http://127.0.0.1:1',
    }) as RuntimeContext;
    expect(await readProbe(capability, runtime)).toMatchObject({ ok: false });
  });
});
