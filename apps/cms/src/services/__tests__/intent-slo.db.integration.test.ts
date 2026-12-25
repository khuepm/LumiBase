import type { Database } from '@lumibase/database';
import { SLO_VECTORS, SLO_VECTORS_SUMMARY } from '@lumibase/contracts/site-doctor/slo-vectors';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import { cleanSites, dropDoctorSites, insertDrifts, insertIntent } from '../../modules/site-doctor/__tests__/doctor-harness';
import { SLO_MAX_INTENTS, sloReport } from '../intent-slo';

const A = 'site_slo_a', B = 'site_slo_b';

describe.skipIf(!hasDbIntegrationUrl)('sloReport', () => {
  let db: Database;
  beforeAll(async () => {
    db = await connectDbIntegration('intent-slo');
  });
  beforeEach(async () => cleanSites(db, [A, B]));
  afterAll(async () => dropDoctorSites(db, [A, B]));

  it('gives the golden vectors, whatever another site holds', async () => {
    const other = await insertIntent(db, B);
    await insertDrifts(db, B, other, { open: 5 });
    for (const { name, intent, drifts } of SLO_VECTORS) {
      const id = await insertIntent(db, A, { name, status: intent.status, rules: intent.rules as never });
      await insertDrifts(db, A, id, drifts);
      // A drift row of B that points at the intent of A.
      await insertDrifts(db, B, id, { open: 7 });
    }
    const select = vi.spyOn(db, 'select');
    const report = await sloReport(db, A, 90);
    expect(select).toHaveBeenCalledTimes(2);
    select.mockRestore();
    expect(Object.fromEntries(report.rows.map(({ name, open, total, unevaluated, health }) => [name, { open, total, unevaluated, health }])))
      .toEqual(Object.fromEntries(SLO_VECTORS.map((v) => [v.name, v.expected])));
    expect(report).toMatchObject({ summary: SLO_VECTORS_SUMMARY, threshold: 90, truncated: false });
  });

  it('counts every drift, not the 500 oldest', async () => {
    const id = await insertIntent(db, A);
    await insertDrifts(db, A, id, { resolved: 500, open: 100 });
    expect((await sloReport(db, A, 90)).rows).toMatchObject([{ total: 600, open: 100, health: 83 }]);
  });

  it('says so when a site has more intents than it reads', async () => {
    await Promise.all(Array.from({ length: SLO_MAX_INTENTS + 1 }, () => insertIntent(db, A)));
    const report = await sloReport(db, A, 90);
    expect([report.rows.length, report.truncated]).toEqual([SLO_MAX_INTENTS, true]);
  });
});
