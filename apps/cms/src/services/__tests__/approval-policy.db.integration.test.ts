import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { cdcChangeEvents, settings, type Database } from '@lumibase/database';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import { approvalFixture } from '../../__tests__/helpers/approval-fixture';
import { ApprovalPolicyService } from '../approval-policy-service';

describe.skipIf(!hasDbIntegrationUrl)('ApprovalPolicyService — DB integration', () => {
  let db: Database;
  const f = approvalFixture(() => db, 'appr_policy');
  const service = (siteId = f.SITE) => new ApprovalPolicyService({ db, siteId });
  const set = (ttlHours: number | null, siteId = f.SITE) => service(siteId).setTtl({ ttlHours, actorUserId: f.ADMIN });

  beforeAll(async () => {
    db = await connectDbIntegration('approval-policy');
  });
  beforeEach(f.setup);
  afterAll(async () => {
    if (db) await f.cleanup();
  });

  it('defaults to seven days, then reads what was set, and records both values', async () => {
    expect(await service().getTtl()).toEqual({ ttlHours: 168, source: 'default', storedInvalid: false });
    await set(72);
    expect(await service().getTtl()).toEqual({ ttlHours: 72, source: 'site', storedInvalid: false });
    const [event] = await f.events('approval.policy_updated');
    expect(event!.payload).toMatchObject({ before: { ttlHours: 168, source: 'default' }, after: { ttlHours: 72 }, actorUserId: f.ADMIN });
    expect((await service(f.OTHER).getTtl()).source).toBe('default');
  });

  it('keeps sibling fields', async () => {
    await f.setTtl({ ttlHours: 24, x: 1 });
    await set(48);
    const [row] = await db.select().from(settings).where(and(eq(settings.siteId, f.SITE), eq(settings.key, 'agentApprovals')));
    expect(row!.value).toEqual({ ttlHours: 48, x: 1 });
  });

  it('announces the change once on the Change Feed, under the person who made it', async () => {
    await db.insert(settings).values({ siteId: f.SITE, key: 'cdc_feed', value: { enabled: true }, scope: 'site' });
    await db.delete(cdcChangeEvents).where(eq(cdcChangeEvents.siteId, f.SITE));
    await set(12);
    const events = await db.select().from(cdcChangeEvents).where(eq(cdcChangeEvents.siteId, f.SITE));
    expect(events).toMatchObject([
      { resource: 'setting', operation: 'update', itemId: 'agentApprovals', actorId: f.ADMIN, payload: { value: { ttlHours: 12 } } },
    ]);
  });

  it.each([0, 1.5, 2161, '24' as unknown as number, undefined as unknown as number])('refuses %s and writes nothing', async (ttl) => {
    await expect(set(ttl)).rejects.toMatchObject({ code: 'APPROVAL_TTL_INVALID' });
    expect((await service().getTtl()).source).toBe('default');
    expect(await f.events('approval.policy_updated')).toHaveLength(0);
  });

  it('concurrent changes record a chain: each one sees the value before it', async () => {
    const values = [10, 20, 30, 40];
    await Promise.all(values.map((ttl) => set(ttl)));
    const chain = (await f.events('approval.policy_updated')).map(
      (e) => e.payload as { before: { ttlHours: number }; after: { ttlHours: number } },
    );
    let at = 168;
    for (let i = 0; i < values.length; i++) {
      const next = chain.filter((e) => e.before.ttlHours === at);
      expect(next).toHaveLength(1);
      at = next[0]!.after.ttlHours;
    }
    expect((await service().getTtl()).ttlHours).toBe(at);
  });
});
