import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { activity, agentApprovals, settings, sites, type Database } from '@lumibase/database';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import { AgentRunService } from '../agent-run-service';
import { ReviewerService } from '../reviewer-service';

/**
 * An agent reviewer never records a decision on a human-only approval, with
 * agent review on, full capabilities, full confidence and a disjoint goal tree.
 */

const SITE = 'site_human_only_rev';

describe.skipIf(!hasDbIntegrationUrl)('human-only approvals and the agent reviewer — DB integration', () => {
  let db: Database;

  beforeAll(async () => {
    db = await connectDbIntegration('human-only-reviewer');
  });
  afterAll(async () => {
    if (db) await db.delete(sites).where(eq(sites.id, SITE)).catch(() => undefined);
  });
  beforeEach(async () => {
    await db.delete(sites).where(eq(sites.id, SITE));
    await db.insert(sites).values({
      organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`,
      id: SITE,
      name: 'Human only reviewer',
    });
    await db.insert(settings).values({ siteId: SITE, key: 'contentOs', value: { agentReview: true } });
  });

  async function decide(toolName: string, approvalPolicy: string, decision: 'approved' | 'rejected') {
    const runs = new AgentRunService(db, SITE);
    const subject = await runs.ensureRun({ title: 'subject' });
    const reviewer = await runs.ensureRun({ title: 'reviewer' });
    const subjectId = await runs.appendToolCall({ runId: subject.runId, toolName, input: {}, status: 'pending_approval' });
    const [approval] = await db
      .insert(agentApprovals)
      .values({ siteId: SITE, runId: subject.runId, subjectType: 'tool_call', subjectId, approvalPolicy })
      .returning();
    const execute = vi.fn(async () => {
      await db.update(agentApprovals).set({ status: 'approved' }).where(eq(agentApprovals.id, approval!.id));
      return { executed: true };
    });
    const outcome = await new ReviewerService({ db, siteId: SITE, execute })
      .decide({
        approvalId: approval!.id,
        reviewerRunId: reviewer.runId,
        decision,
        confidence: 1,
        capabilities: ['admin', 'review:items', 'review:schema'],
      })
      .catch((err: unknown) => err);
    const [row] = await db.select().from(agentApprovals).where(eq(agentApprovals.id, approval!.id));
    const escalations = await db
      .select()
      .from(activity)
      .where(and(eq(activity.siteId, SITE), eq(activity.action, 'review.escalated')));
    return { outcome, execute, before: approval!, row: row!, escalations };
  }

  it.each([
    { label: 'stamped row', tool: 'createApiKey', policy: 'human_required' },
    { label: 'row parked before the policy was stamped', tool: 'upsertSetting', policy: 'before_execute' },
    { label: 'stamped row of a skill known only by its declaration', tool: 'moduleSkill', policy: 'human_required' },
  ])('refuses both decisions and records nothing: $label', async ({ tool, policy }) => {
    for (const decision of ['approved', 'rejected'] as const) {
      const result = await decide(tool, policy, decision);
      expect(result.outcome, decision).toMatchObject({ name: 'ReviewerError', code: 'HUMAN_ONLY', status: 403 });
      expect(result.execute).not.toHaveBeenCalled();
      expect(result.row).toEqual(result.before);
      expect(result.escalations).toEqual([]);
    }
  });

  it('control: an ordinary approval is still decided by the reviewer', async () => {
    const result = await decide('updateItem', 'before_execute', 'approved');
    expect(result.outcome).toMatchObject({ outcome: 'decided', status: 'approved' });
    expect(result.execute).toHaveBeenCalledTimes(1);
  });
});
