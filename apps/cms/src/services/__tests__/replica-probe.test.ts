import { describe, expect, it } from 'vitest';
import { probeReplica, type ProbeSql } from '../replica-probe';

interface Fake {
  standby?: boolean;
  db?: string;
  lsn?: string | null;
  id?: string;
  bypasses?: boolean;
  policies?: boolean;
  caughtUp?: Array<boolean | null>;
  replayedMs?: number | null;
  fail?: unknown;
  hang?: boolean;
}

/** Answers the probe's statements by their text. */
function fake(o: Fake): ProbeSql {
  const caughtUp = [...(o.caughtUp ?? [true])];
  return (strings) => {
    if (o.hang) return new Promise(() => {});
    if (o.fail) return Promise.reject(o.fail);
    const text = strings.join('?');
    if (text.includes('pg_control_system')) return Promise.resolve([{ id: o.id ?? 'cluster-1' }]);
    if (text.includes('pg_last_wal_replay_lsn')) {
      const caught_up = caughtUp.length > 1 ? caughtUp.shift() : caughtUp[0];
      return Promise.resolve([{ caught_up, replayed_ms: o.replayedMs ?? null }]);
    }
    return Promise.resolve([
      {
        standby: o.standby ?? false,
        db: o.db ?? 'lumibase',
        lsn: o.lsn === undefined ? '0/3000000' : o.lsn,
        now_ms: 100_000,
        bypasses: o.bypasses ?? true,
        policies: o.policies ?? false,
      },
    ]);
  };
}

const run = (primary: Fake, replica: Fake, rlsMode: 'off' | 'enforce' = 'off') =>
  probeReplica({ primary: fake(primary), replica: fake({ standby: true, ...replica }), rlsMode, maxLagMs: 5_000, timeoutMs: 400 });

describe('probeReplica (#927)', () => {
  it('a standby that replayed the primary position has no lag, however old its last transaction', async () => {
    expect(await run({}, { replayedMs: 0 })).toMatchObject({ state: 'healthy', lagMs: 0 });
  });

  it('gives a standby a moment to replay the position before measuring lag', async () => {
    expect(await run({}, { caughtUp: [false, false, true], replayedMs: 0 })).toMatchObject({ state: 'healthy', lagMs: 0 });
  });

  it('measures lag by the last replayed transaction when the standby is behind', async () => {
    expect(await run({}, { caughtUp: [false], replayedMs: 98_000 })).toMatchObject({ state: 'healthy', lagMs: 2_000 });
    expect(await run({}, { caughtUp: [false], replayedMs: 90_000 })).toMatchObject({ state: 'lagging', lagMs: 10_000 });
    expect(await run({}, { caughtUp: [false], replayedMs: null })).toMatchObject({ state: 'lagging', lagMs: null });
  });

  it('refuses a server that is not a standby of the primary database', async () => {
    expect((await run({}, { standby: false })).state).toBe('not-standby');
    expect((await run({}, { db: 'other' })).state).toBe('wrong-database');
    expect((await run({}, { id: 'cluster-2' })).state).toBe('wrong-database');
    expect((await run({ standby: true }, {})).state).toBe('unsupported');
  });

  it('refuses a role that would read every tenant under enforce, or no rows with the flag off', async () => {
    expect((await run({}, { bypasses: true }, 'enforce')).state).toBe('role-mismatch');
    expect((await run({}, { bypasses: false }, 'enforce')).state).toBe('healthy');
    expect((await run({}, { bypasses: false, policies: true })).state).toBe('role-mismatch');
    expect((await run({}, { bypasses: false, policies: false })).state).toBe('healthy');
  });

  it('a replica that fails or does not answer is unreachable, within the time limit', async () => {
    expect((await run({}, { fail: Object.assign(new Error('no'), { code: 'CONNECT_TIMEOUT' }) })).state).toBe('unreachable');
    const t0 = Date.now();
    expect((await run({}, { hang: true })).state).toBe('unreachable');
    expect(Date.now() - t0).toBeLessThan(2_000);
  });

  it('does not blame the replica when the primary is the one that fails', async () => {
    expect((await run({ fail: Object.assign(new Error('no'), { code: 'ECONNREFUSED' }) }, {})).state).toBe('primary-unreachable');
  });

  it('does not blame the replica when the primary is too busy to answer in time', async () => {
    expect((await run({ hang: true }, {})).state).toBe('primary-unreachable');
    expect((await run({ hang: true }, { hang: true })).state).toBe('unreachable');
  });

  it('a server without the WAL functions is unsupported', async () => {
    expect((await run({}, { fail: Object.assign(new Error('no'), { code: '42883' }) })).state).toBe('unsupported');
  });
});
