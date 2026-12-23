import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { agentRuns, sites, type Database } from '@lumibase/database';
import { MemoryCacheProvider } from '@lumibase/runtime';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import { AISecureHarness } from '../ai-harness';
import { SchemaService } from '../schema-service';

/**
 * Platform write ceilings for agent runs (security hardening, agent budgets).
 *
 * `maxWritesPerMinute` used to be the only write bound, and a missing, zero,
 * negative or non-numeric value meant UNLIMITED — while `POST /agent/goals` and
 * `POST /agent/generate-app` took the budget from the request body. A run
 * without an intent was also scoped to its goal id, which is new on every
 * request, so its counter never accumulated.
 *
 * Now the environment sets a ceiling per scope (`AGENT_MAX_WRITES_PER_MINUTE`)
 * and per site (`AGENT_SITE_MAX_WRITES_PER_MINUTE`); a declared budget can only
 * tighten the per-scope one.
 *
 * Real PostgreSQL and the real harness; `createCollection` (schema:write) is the
 * write tool. It parks for approval, so nothing is written to the schema.
 */
const SITE = 'site_agent_write_ceiling';
const env = { AGENT_MAX_WRITES_PER_MINUTE: '3', AGENT_SITE_MAX_WRITES_PER_MINUTE: '5' };

describe.skipIf(!hasDbIntegrationUrl)('agent write ceilings — DB integration', () => {
  let db: Database;
  let cache: MemoryCacheProvider;

  beforeAll(async () => {
    db = await connectDbIntegration('agent-write-ceiling');
  });
  afterAll(async () => {
    if (db) await db.delete(sites).where(eq(sites.id, SITE)).catch(() => undefined);
  });
  beforeEach(async () => {
    await db.delete(sites).where(eq(sites.id, SITE));
    await db.insert(sites).values({ organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`, id: SITE, name: 'write ceiling' });
    cache = new MemoryCacheProvider();
    // The write budget is a fixed one-minute window (`wb:…:{minute}`). On a slow
    // runner a test's calls could straddle a minute boundary and land in two
    // windows; pin the clock (Date only, real timers) to the start of a minute.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Math.floor(Date.now() / 60_000) * 60_000 + 1_000);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const harness = () =>
    new AISecureHarness({ db, siteId: SITE, schemaService: new SchemaService({ db, siteId: SITE }), cache, env, enableAgentHarnessAudit: true });

  /** Runs `n` write tool calls; returns how many the write budget denied. */
  async function denials(n: number, envelope: Record<string, unknown>): Promise<number> {
    let denied = 0;
    for (let i = 0; i < n; i++) {
      const result = await harness().execute('createCollection', { name: `c_${i}` }, ['admin'], 'write', envelope);
      if (result.status === 'denied' && String(result.message ?? '').includes('write_budget_exceeded')) denied += 1;
    }
    return denied;
  }

  /** One intent scope; each call still creates its own transient goal and run. */
  const intentId = () => `int_${Math.random().toString(36).slice(2, 10)}`;

  it.each([
    ['missing', {}],
    ['zero', { maxWritesPerMinute: 0 }],
    ['negative', { maxWritesPerMinute: -5 }],
    ['non-numeric', { maxWritesPerMinute: 'lots' }],
    ['NaN-like float', { maxWritesPerMinute: 2.5 }],
    ['above the ceiling', { maxWritesPerMinute: 1_000_000_000 }],
  ])('a %s maxWritesPerMinute is held to the platform ceiling', async (_label, budget) => {
    // 5 calls against a per-scope ceiling of 3.
    expect(await denials(5, { intentId: intentId(), budget })).toBe(2);
  });

  it('a declared budget below the ceiling tightens it', async () => {
    expect(await denials(4, { intentId: intentId(), budget: { maxWritesPerMinute: 1 } })).toBe(3);
  });

  it('runs without an intent accumulate on the per-site counter (a new goal per request)', async () => {
    // No goalId: every call creates its own transient goal, so the per-scope
    // counter is new each time. The site ceiling (5) still holds.
    expect(await denials(8, { budget: { maxWritesPerMinute: 1_000 } })).toBe(3);
  });

  it('a denial on the synchronous path settles the run as deferred instead of leaving it running', async () => {
    // Before: the run stayed `running` until the 15-minute stale sweep, and an
    // unfinished run counts toward `agent.runs`. The queue path already settled
    // it `cancelled` / `deferred` (agent-run-worker.ts); the sync path now does too.
    const scope = { intentId: intentId(), budget: { maxWritesPerMinute: 1 } };
    const first = await harness().execute('createCollection', { name: 'c_ok' }, ['admin'], 'write', scope);
    expect(String(first.message ?? '')).not.toContain('write_budget_exceeded');
    const denied = await harness().execute('createCollection', { name: 'c_denied' }, ['admin'], 'write', scope);
    expect(denied).toMatchObject({ status: 'denied', message: expect.stringContaining('write_budget_exceeded') });

    const [run] = await db.select().from(agentRuns).where(eq(agentRuns.id, String((denied as { runId?: string }).runId)));
    expect(run).toMatchObject({ status: 'cancelled', metrics: expect.objectContaining({ stopReason: 'deferred' }) });
    expect(run!.finishedAt).toBeInstanceOf(Date);
  });

  it('positive control: under the ceilings nothing is denied', async () => {
    expect(await denials(3, { intentId: intentId() })).toBe(0);
  });
});
