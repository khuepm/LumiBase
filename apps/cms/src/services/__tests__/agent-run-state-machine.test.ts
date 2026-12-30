import { describe, expect, it } from 'vitest';
import { agentRuns, type Database } from '@lumibase/database';
import { AgentRunService } from '../agent-run-service';
import { processAgentRunJob, type AgentRunJobPayload } from '../agent-run-worker';

/**
 * Feature: content-os, Requirement 3 — queued agent runs.
 *
 * State machine: queued → running → awaiting_approval → succeeded | failed
 * | cancelled. Cancellation is honoured at tool-call boundaries and wins
 * over queued pickup; resuming from awaiting_approval never re-runs
 * completed tool calls (the approval path executes only the stored skill).
 *
 * **Validates: Requirements 3.1, 3.4, 3.5**
 */

interface RunRow extends Record<string, unknown> {
  id: string;
  siteId: string;
  goalId: string;
  agentName: string;
  status: string;
  metrics: Record<string, unknown>;
}

/**
 * Minimal drizzle stand-in for a single agent_runs row: select returns the
 * row, update merges the patch. `where` is thenable (awaitApproval awaits it
 * directly) and also exposes `returning` (cancelRun chains it).
 */
function fakeRunsDb(initial: RunRow | null): Database & { row: () => RunRow | null } {
  let current = initial;
  const db = {
    row: () => current,
    // `cancelRun` closes the run's approvals in one transaction; here it is the same stand-in.
    transaction: <T>(run: (tx: unknown) => Promise<T>): Promise<T> => run(db),
    select: () => ({
      from: () => ({
        where: () => {
          const rows = current ? [{ ...current }] : [];
          return Object.assign(Promise.resolve(rows), {
            limit: async () => rows,
          });
        },
      }),
    }),
    // Only agent_runs is modelled. `cancelRun` also closes the run's open
    // `askUser` questions (#710); this run never asked one, so any other table
    // matches no row.
    update: (table: unknown) => ({
      set: (patch: Record<string, unknown>) => ({
        where: () => {
          if (table !== agentRuns) {
            return Object.assign(Promise.resolve(undefined), { returning: async () => [] });
          }
          if (current) Object.assign(current, patch);
          const rows = current ? [{ ...current }] : [];
          return Object.assign(Promise.resolve(undefined), {
            returning: async () => rows,
          });
        },
      }),
    }),
  };
  return db as unknown as Database & { row: () => RunRow | null };
}

function makeRun(status: string): RunRow {
  return {
    id: 'run_1',
    siteId: 'site_1',
    goalId: 'goal_1',
    agentName: 'lumibase-copilot',
    status,
    metrics: {},
  };
}

describe('Feature: content-os, Requirement 3: run state machine', () => {
  /**
   * These two pin the *destination* of each transition. They cannot pin who is
   * allowed to make it: the stand-in above ignores `where`, so every conditional
   * UPDATE appears to match.
   *
   * That is exactly why the old `markRunning` tests were misleading. They asserted
   * "refuses cancelled and terminal runs" against a fake that cannot refuse
   * anything — the real method returned `false` only because it had *read* the row
   * first, and the same read-then-write let two concurrent deliveries both start
   * one run (#455 F3). Exclusion is now measured where it actually lives, on
   * Postgres: `g3-run-claim.db.integration.test.ts`.
   */
  it('claimQueuedRun moves a queued run to running', async () => {
    const db = fakeRunsDb(makeRun('queued'));
    const service = new AgentRunService(db, 'site_1');
    expect(await service.claimQueuedRun('run_1')).toBe(true);
    expect(db.row()!.status).toBe('running');
  });

  it('resumeApprovedRun moves a parked run back to running', async () => {
    const db = fakeRunsDb(makeRun('awaiting_approval'));
    const service = new AgentRunService(db, 'site_1');
    expect(await service.resumeApprovedRun('run_1')).toBe(true);
    expect(db.row()!.status).toBe('running');
  });

  it('awaitApproval parks a run as awaiting_approval', async () => {
    const db = fakeRunsDb(makeRun('running'));
    const service = new AgentRunService(db, 'site_1');
    await service.awaitApproval('run_1');
    expect(db.row()!.status).toBe('awaiting_approval');
  });

  it('cancelRun cancels queued/running/awaiting_approval/waiting_user runs with a stop reason', async () => {
    for (const status of ['queued', 'running', 'awaiting_approval', 'waiting_user']) {
      const db = fakeRunsDb(makeRun(status));
      const service = new AgentRunService(db, 'site_1');
      const cancelled = await service.cancelRun('run_1', 'cancelled_by_user');
      expect(cancelled?.status).toBe('cancelled');
      expect((db.row()!.metrics as Record<string, unknown>)['stopReason']).toBe('cancelled_by_user');
      expect(await service.isCancelled('run_1')).toBe(true);
    }
  });

  it('cancelRun refuses terminal runs (idempotent, no double-cancel)', async () => {
    for (const status of ['succeeded', 'failed', 'cancelled']) {
      const db = fakeRunsDb(makeRun(status));
      const service = new AgentRunService(db, 'site_1');
      expect(await service.cancelRun('run_1')).toBeNull();
      expect(db.row()!.status).toBe(status);
    }
  });

  it('cancelRun returns null for missing runs', async () => {
    const db = fakeRunsDb(null);
    const service = new AgentRunService(db, 'site_1');
    expect(await service.cancelRun('run_404')).toBeNull();
  });
});

describe('Feature: content-os, Requirement 3.5: worker honours cancellation', () => {
  const payload: AgentRunJobPayload = {
    siteId: 'site_1',
    goalId: 'goal_1',
    runId: 'run_1',
    skillName: 'listItems',
    arguments: { collection: 'products' },
    capabilities: ['items:read'],
  };

  /**
   * "Cancelled while queued" moved to `g3-run-claim.db.integration.test.ts`.
   *
   * It cannot be measured here any more, and arguably never could: the claim is a
   * conditional UPDATE, and the stand-in above applies every `set` regardless of
   * `where`, so the fake reports a successful claim for a cancelled run and the
   * worker proceeds. The old `markRunning` passed this case only because it read
   * the row first — the same read-then-write that let two deliveries both execute
   * one run (#455 F3).
   */
  it('skips execution when the run no longer exists', async () => {
    const db = fakeRunsDb(null);
    await expect(processAgentRunJob({ db, env: {} }, payload)).resolves.toBeUndefined();
  });
});
