import type { Database } from '@lumibase/database';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../../__tests__/helpers/db-harness';
import { breakSite, cleanSites, doctorFor, dropDoctorSites, store, switchOn } from './doctor-harness';

/** The connection bypasses RLS, so only the site filter of each query separates the two sites. */
const A = 'site_doctor_iso_a', B = 'site_doctor_iso_b';

describe.skipIf(!hasDbIntegrationUrl)('site doctor isolation', () => {
  let db: Database;
  beforeAll(async () => {
    db = await connectDbIntegration('site-doctor-isolation');
  });
  beforeEach(async () => cleanSites(db, [A, B]));
  afterAll(async () => dropDoctorSites(db, [A, B]));

  it('the report of one site does not change when another site breaks', async () => {
    const env = await switchOn(db, A, 'forms', 'flows.mail');
    await switchOn(db, B, 'forms', 'flows.mail');
    const now = () => new Date('2027-01-01T00:00:00Z');
    const report = (siteId: string) => doctorFor(db, siteId, { env, now }).report();
    const before = await report(A);
    await breakSite(db, B);
    await store(db, B, 'siteDoctor', { sloThreshold: 10, mutedCodes: ['LLM_ECHO_ONLY'] });
    expect(await report(A)).toEqual(before);
    // The canary: the same data does change the report of its own site.
    expect((await report(B)).findings.length).toBeGreaterThan(before.findings.length);
  });
});
