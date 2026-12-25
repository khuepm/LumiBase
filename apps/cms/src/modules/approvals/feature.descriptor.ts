import type { FeatureRemediation } from '@lumibase/contracts/feature-catalog';
import { ApprovalPolicyService, type ApprovalPolicyFinding } from '../../services/approval-policy-service';
import { defineFeature } from '../feature-catalog/define';
import type { CmsFeatureDescriptor } from '../feature-catalog/types';

/** Reports one finding of `GET /agent/approvals/policy`, so both answers always agree. */
const policyCheck = (
  id: string,
  title: string,
  code: ApprovalPolicyFinding['code'],
  remediation: FeatureRemediation,
): CmsFeatureDescriptor['checks'][number] => ({
  id,
  title,
  phases: ['preflight', 'verify'],
  run: async ({ db, siteId, now }) => {
    // The list of human-only skills needs the harness and is not part of any finding.
    const { findings } = await new ApprovalPolicyService({ db, siteId }).describe({ humanOnlySkills: [], now });
    const found = findings.find((finding) => finding.code === code);
    if (!found) return { status: 'pass' };
    const { count, message } = found;
    return { status: 'warn', code, message, remediation, ...(count === undefined ? {} : { data: { count } }) };
  },
});

/** Approvals are always on; a site only chooses how long one waits (E02), through the approval policy. */
export const featureDescriptor = defineFeature({
  key: 'approvals',
  title: 'Approvals',
  description: 'Risky agent actions wait for a decision until their deadline. Some of them only a signed-in person may approve. The deadline is set in Mission Control, with PUT /api/v1/agent/approvals/policy, or proposed by an agent with setApprovalTtl.',
  owner: '.kiro/specs/approval-integrity',
  schemaVersion: 1,
  docs: 'features/agent-harness-layer.md',
  // The deadline is changed where it always was; moving it here is B441.
  config: [],
  dependsOn: [],
  requires: {},
  checks: [
    policyCheck('deadlineReadable', 'The stored deadline can be used', 'APPROVAL_TTL_STORED_INVALID', {
      actor: 'site_admin',
      hint: 'Set the deadline again in Mission Control, or with PUT /api/v1/agent/approvals/policy.',
    }),
    policyCheck('expirySweep', 'Overdue approvals are expired', 'APPROVAL_SWEEP_OVERDUE', {
      actor: 'operator',
      hint: 'Check that the scheduled jobs of the deployment run: the worker role on Docker, the cron trigger on Cloudflare.',
    }),
  ],
  disable: {
    effect: 'Approvals cannot be switched off. With their deadline set to null, new ones wait until somebody decides.',
    retainsData: true,
  },
});
