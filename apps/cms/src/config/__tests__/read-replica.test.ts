import { afterEach, describe, expect, it, vi } from 'vitest';
import { REPLICA_PROBE_INTERVAL_MS, resolveReadReplicaConfig } from '../read-replica';

describe('resolveReadReplicaConfig (#872)', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('has defaults, and ignores values that are not whole positive numbers', () => {
    const defaults = { maxLagMs: 5_000, readYourWritesMs: 15_000 };
    expect(resolveReadReplicaConfig({})).toEqual(defaults);
    for (const bad of ['', ' ', 'abc', '-1', '0', '1.5']) {
      expect(resolveReadReplicaConfig({ LUMIBASE_DB_READ_MAX_LAG_MS: bad, LUMIBASE_DB_READ_YOUR_WRITES_MS: bad })).toEqual(defaults);
    }
  });

  it('bindings win over process.env', () => {
    vi.stubEnv('LUMIBASE_DB_READ_MAX_LAG_MS', '1000');
    expect(resolveReadReplicaConfig(undefined).maxLagMs).toBe(1_000);
    expect(resolveReadReplicaConfig({ LUMIBASE_DB_READ_MAX_LAG_MS: '2000' }).maxLagMs).toBe(2_000);
  });

  it('the read-your-writes window never drops below the staleness it must cover', () => {
    const { readYourWritesMs } = resolveReadReplicaConfig({ LUMIBASE_DB_READ_YOUR_WRITES_MS: '1', LUMIBASE_DB_READ_MAX_LAG_MS: '20000' });
    expect(readYourWritesMs).toBeGreaterThan(20_000 + REPLICA_PROBE_INTERVAL_MS);
  });
});
