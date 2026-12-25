import { formatSafeError } from '@lumibase/contracts/utils';
import type { RuntimeContext } from '@lumibase/runtime';
import { nanoid } from 'nanoid';
import { withTimeout } from '../timeout';

/**
 * Read probes: one call that changes nothing and costs nothing, to tell a
 * provider that works from one that is only configured.
 */

export const READ_PROBE_LIMIT_MS = 3_000;
const TTL_MS = 60_000;

export type ReadProbeCapability = 'queue' | 'search' | 'storage' | 'cache';

export interface ReadProbeResult {
  readonly ok: boolean;
  /** Why it failed. The error itself goes to the log only. */
  readonly reason?: 'timeout' | 'error';
  readonly at: Date;
}

type Providers = Pick<RuntimeContext, ReadProbeCapability | 'runtime'>;

const PROBES: Record<ReadProbeCapability, (runtime: Providers) => Promise<unknown>> = {
  // `get` turns a dead cache into a miss; only the entry says it did not answer.
  cache: async ({ cache }) => {
    if ((await cache.getEntry('site-doctor:probe')).state === 'unavailable') throw new Error('The cache did not answer.');
  },
  storage: ({ storage }) => storage.list('__health__'),
  search: async ({ search }) => {
    try {
      await search.getIndex('_health');
    } catch (err) {
      // The server answered that there is no such index: it works.
      if (!/index_not_found|not found/i.test(err instanceof Error ? err.message : String(err))) throw err;
    }
  },
  // `AGENT_RUNS_QUEUE`, spelled out because its module loads the agent harness.
  // A queue that exists already: opening a new one would write its metadata.
  queue: ({ queue }) => queue.getStatus('agent-runs', `site-doctor-${nanoid()}`),
};

/**
 * Per process, not in the shared cache: that is one of the things probed. It
 * holds answers, never pending calls, because a Worker may not await a call
 * another request started.
 */
const recent = new Map<ReadProbeCapability, ReadProbeResult>();

export function resetReadProbesForTests(): void {
  recent.clear();
}

/** `null`: there is no way to ask this provider without a side effect. */
export async function readProbe(capability: ReadProbeCapability, runtime: Providers, now = new Date()): Promise<ReadProbeResult | null> {
  // A Workers queue binding can only send.
  if (capability === 'queue' && runtime.runtime !== 'docker') return null;
  const known = recent.get(capability);
  const age = known ? now.getTime() - known.at.getTime() : -1;
  if (known && age >= 0 && age < TTL_MS) return known;

  let result: ReadProbeResult;
  try {
    const answered = await withTimeout(PROBES[capability](runtime).then(() => true), READ_PROBE_LIMIT_MS, () => false);
    result = answered ? { ok: true, at: now } : { ok: false, reason: 'timeout', at: now };
  } catch (err) {
    console.warn('[site-doctor] read probe failed', { capability, error: formatSafeError(err) });
    result = { ok: false, reason: 'error', at: now };
  }
  recent.set(capability, result);
  return result;
}
