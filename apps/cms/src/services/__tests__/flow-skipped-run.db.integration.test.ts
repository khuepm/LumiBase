import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { flowRuns, flows, sites, type Database } from '@lumibase/database';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import { recordSkippedRun } from '../flow-dispatch';

/**
 * A run the flow run cap finally refused is visible in run history as ONE
 * aggregated `skipped` row per flow per clock hour, on real Postgres (the
 * jsonb counter update is SQL the unit tests' fake database cannot run).
 */

const SITES = ['site_fsr_a', 'site_fsr_b'];
const admission = {
  admitted: false as const,
  code: 'FLOW_RUN_RATE_LIMITED' as const,
  message: 'This flow reached its limit of 60 runs per minute.',
  retryAfterSeconds: 30,
  window: { scope: 'flow' as const, limit: 60, windowSeconds: 60, index: 1 },
};

describe.skipIf(!hasDbIntegrationUrl)('skipped flow runs — DB integration', () => {
  let db: Database;
  const flowIds: Record<string, string> = {};

  beforeAll(async () => {
    db = await connectDbIntegration('flow-skipped-run');
  });
  afterAll(async () => {
    if (db) await db.delete(sites).where(inArray(sites.id, SITES)).catch(() => undefined);
  });
  beforeEach(async () => {
    await db.delete(sites).where(inArray(sites.id, SITES));
    for (const id of SITES) {
      await db.insert(sites).values({ organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`, id, name: id });
      const [flow] = await db
        .insert(flows)
        .values({ siteId: id, name: 'On create', status: 'active', triggerType: 'event', graph: { entry: 'n1', nodes: [{ id: 'n1', key: 'log', options: {} }] } } as never)
        .returning({ id: flows.id });
      flowIds[id] = flow!.id;
    }
  });

  const job = (siteId: string) => ({ siteId, flowId: flowIds[siteId]!, event: { type: 'items.create' } }) as never;

  it('aggregates every skip of one hour into one row, and starts a new row the next hour', async () => {
    const hour = new Date('2026-12-23T10:05:00Z');
    for (let n = 0; n < 25; n++) await recordSkippedRun(db, job(SITES[0]!), 'event', admission, new Date(hour.getTime() + n * 1000));
    const rows = await db.select().from(flowRuns).where(eq(flowRuns.siteId, SITES[0]!));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe('skipped');
    expect((rows[0]!.output as { skipped: number }).skipped).toBe(25);

    // createdAt is the real insert time, so the "next hour" is measured from now.
    await recordSkippedRun(db, job(SITES[0]!), 'event', admission, new Date(Date.now() + 3_600_000));
    const after = await db.select().from(flowRuns).where(and(eq(flowRuns.siteId, SITES[0]!), eq(flowRuns.status, 'skipped')));
    expect(after).toHaveLength(2);
    expect(after.reduce((sum, r) => sum + (r.output as { skipped: number }).skipped, 0)).toBe(26);
  });

  it('is scoped by site: another tenant\'s skip never lands on this row', async () => {
    await recordSkippedRun(db, job(SITES[0]!), 'event', admission);
    await recordSkippedRun(db, job(SITES[1]!), 'event', admission);
    await recordSkippedRun(db, job(SITES[1]!), 'event', admission);
    const a = await db.select().from(flowRuns).where(eq(flowRuns.siteId, SITES[0]!));
    const b = await db.select().from(flowRuns).where(eq(flowRuns.siteId, SITES[1]!));
    expect((a[0]!.output as { skipped: number }).skipped).toBe(1);
    expect((b[0]!.output as { skipped: number }).skipped).toBe(2);
  });
});
