import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Database } from '@lumibase/database';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../../__tests__/helpers/db-harness';
import { approvalFixture } from '../../../__tests__/helpers/approval-fixture';
import { ApprovalPolicyService, type ApprovalPolicyView } from '../../../services/approval-policy-service';
import type { ConfigService } from '../../../services/config-service';
import type { ApprovalDecider } from '../../../services/external-action-audit';
import { skillCatalog } from '../../../services/ai-harness';
import { describeApprovalPolicy } from '../skills';

describe.skipIf(!hasDbIntegrationUrl)('approval policy tools — DB integration', () => {
  let db: Database;
  const f = approvalFixture(() => db, 'appr_skills');
  // Any service makes the harness build its own registry, as every real caller does.
  const wired = { configService: {} as ConfigService };
  const ttl = (siteId = f.SITE) => new ApprovalPolicyService({ db, siteId }).getTtl();
  const read = async () => {
    const result = await f.harness(wired).execute('getApprovalPolicy', {}, ['config:read'], 'read', { agentName: 'reader' });
    expect(result.status).toBe('executed');
    return result.data as ApprovalPolicyView;
  };

  beforeAll(async () => {
    db = await connectDbIntegration('approval-policy-skills');
  });
  beforeEach(f.setup);
  afterAll(async () => {
    if (db) await f.cleanup();
  });

  it('getApprovalPolicy answers what the route answers', async () => {
    expect(await read()).toEqual(await describeApprovalPolicy(db, f.SITE, skillCatalog()));
  });

  it('getApprovalPolicy needs config:read', async () => {
    expect((await f.harness(wired).execute('getApprovalPolicy', {}, ['items:read'], 'read')).status).toBe('denied');
  });

  it('setApprovalTtl waits for a person, then records who approved it', async () => {
    const parked = await f.park(wired, 'setApprovalTtl', { ttlHours: 72, reason: 'long weekend' });
    expect((await f.approval(parked.agentId)).approvalPolicy).toBe('human_required');
    expect((await ttl()).source).toBe('default');

    const deciders: ApprovalDecider[] = [
      { kind: 'agent' },
      { kind: 'api_key', userId: f.ADMIN },
      { kind: 'human', userId: f.ADMIN, viaExternalIssuer: true },
    ];
    for (const decider of deciders) {
      expect(await f.harness(wired).executeApproved(parked.legacyId, f.ADMIN, ['admin'], decider)).toMatchObject({
        status: 'denied',
        code: 'HUMAN_APPROVAL_REQUIRED',
      });
    }
    expect((await ttl()).source).toBe('default');

    const result = await f.harness(wired).executeApproved(parked.legacyId, f.ADMIN, ['admin'], { kind: 'human', userId: f.ADMIN });
    expect(result.status).toBe('executed');
    expect(await read()).toMatchObject({ ttlHours: 72, source: 'site', findings: [] });
    expect((await f.events('approval.policy_updated'))[0]).toMatchObject({
      userId: f.ADMIN,
      payload: { actorUserId: f.ADMIN, approvalId: parked.agentId, reason: 'long weekend', before: { ttlHours: 168 }, after: { ttlHours: 72 } },
    });
    expect((await ttl(f.OTHER)).source).toBe('default');
  });

  it.each([{ ttlHours: 0, reason: 'x' }, { ttlHours: 72 }, { ttlHours: '72', reason: 'x' }])('setApprovalTtl refuses %j without parking', async (args) => {
    const result = await f.harness(wired).execute('setApprovalTtl', args, ['admin'], 'bad');
    expect(result).toMatchObject({ status: 'denied' });
    expect((await read()).counts.pending).toBe(0);
  });
});
