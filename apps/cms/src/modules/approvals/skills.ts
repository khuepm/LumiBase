import type { Database } from '@lumibase/database';
import type { ApprovalDecider } from '../../services/external-action-audit';
import { ApprovalPolicyError, ApprovalPolicyService, type ApprovalPolicyView } from '../../services/approval-policy-service';
import { SkillError } from '../../services/skill-error';
import { ToolRegistryService } from '../../services/tool-registry-service';
import type { SkillDefinition } from '../../services/ai-harness';

/**
 * Approval policy tools: the agent surface over the same service
 * `GET|PUT /agent/approvals/policy` uses. Reading is free; changing the
 * deadline is human-only, so an agent cannot widen its own window.
 */

/** What the harness knows while an approved action runs. */
export interface ApprovedBy {
  decider: ApprovalDecider;
  approvalId: string | null;
}

export interface ApprovalPolicySkillDeps {
  db?: Database | undefined;
  siteId?: string | undefined;
  /** Every skill of this harness, external tools included. */
  skills: () => Record<string, SkillDefinition>;
  approvedBy: () => ApprovedBy | null;
  /** Marks the execution as having reached a service (retry safety, #453). */
  touched: () => void;
}

/** The policy as both transports answer it. */
export async function describeApprovalPolicy(
  db: Database,
  siteId: string,
  skills: Record<string, SkillDefinition>,
): Promise<ApprovalPolicyView> {
  const tools = await new ToolRegistryService(db, siteId, skills).listTools();
  return new ApprovalPolicyService({ db, siteId }).describe({
    humanOnlySkills: tools.filter((tool) => tool.humanOnly).map((tool) => tool.name),
  });
}

export function approvalPolicySkills(deps: ApprovalPolicySkillDeps) {
  const tenant = () => {
    if (!deps.db || !deps.siteId) {
      throw new SkillError('NOT_CONFIGURED', 'APPROVAL_POLICY_NOT_CONFIGURED: approval policy tools need a site.');
    }
    return { db: deps.db, siteId: deps.siteId };
  };
  return {
    getApprovalPolicy: {
      name: 'getApprovalPolicy',
      description:
        'Read how long this site keeps an approval waiting, how many are pending or expired, which tools only a person may approve, and any problem found.',
      requiredCapabilities: ['config:read'],
      service: 'agent' as const,
      handler: async () => {
        const { db, siteId } = tenant();
        return describeApprovalPolicy(db, siteId, deps.skills());
      },
    },
    setApprovalTtl: {
      name: 'setApprovalTtl',
      description:
        'Propose how many hours new approvals wait before they expire (1 to 2160, or null for no deadline). Always waits for a person; approvals already pending keep their deadline.',
      requiredCapabilities: ['config:write'],
      service: 'agent' as const,
      dangerous: true,
      humanOnly: true,
      handler: async (args: Record<string, unknown>) => {
        const { db, siteId } = tenant();
        const approved = deps.approvedBy();
        // The gate parks this skill, so there is always a person here. Checked
        // again because the change is recorded under their name.
        if (approved?.decider.kind !== 'human' || !approved.decider.userId) {
          throw new SkillError('FORBIDDEN', 'setApprovalTtl runs only from an approval a person gave.');
        }
        deps.touched();
        try {
          await new ApprovalPolicyService({ db, siteId }).setTtl({
            ttlHours: args['ttlHours'] as number | null,
            actorUserId: approved.decider.userId,
            approvalId: approved.approvalId,
            reason: args['reason'] as string,
          });
        } catch (err) {
          if (err instanceof ApprovalPolicyError) throw new SkillError('VALIDATION', err.message);
          throw err;
        }
        return describeApprovalPolicy(db, siteId, deps.skills());
      },
    },
  };
}
