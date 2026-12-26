import { z } from 'zod';
import {
  checkLegacyConditions,
  checkLegacyMailNodes,
  checkUnfinishedMail,
  flowUpgradeReport,
} from '../../services/flow-checks';
import {
  DEFAULT_FLOW_MAIL_POLICY,
  FLOW_MAIL_MAX_ALLOWED,
  FLOW_MAIL_MAX_RECIPIENTS,
  FLOWS_MAIL_FLAG,
  FLOWS_MAIL_SETTING_KEY,
  isAllowedRecipientEntry,
} from '../../services/flow-mail-policy';
import { defineFeature } from '../feature-catalog/define';
import type { FeatureCheckContext } from '../feature-catalog/types';

const mailOn = (ctx: FeatureCheckContext) => ctx.proposed[FLOWS_MAIL_FLAG] === true;

/** Flows are always on; `flows.mail` lets their Send Mail step send real email (E06). */
export const featureDescriptor = defineFeature({
  key: 'flows',
  title: 'Flows automation',
  description: 'Runs automations on events, schedules, webhooks or by hand. A Send Mail step can write to users of the site and to allowed addresses.',
  owner: '.kiro/specs/flows-reliability',
  schemaVersion: 1,
  docs: 'features/flows-automation.md',
  subFlags: [FLOWS_MAIL_FLAG],
  config: [
    {
      id: 'allowedRecipients',
      settingsKey: FLOWS_MAIL_SETTING_KEY,
      field: 'allowedRecipients',
      schema: z.array(z.string().max(255).refine(isAllowedRecipientEntry)).max(FLOW_MAIL_MAX_ALLOWED),
      default: [],
      description: 'Lower-case addresses, or "@domain" entries, flows may write to besides active users of the site.',
      agentProposable: true,
    },
    {
      id: 'maxRecipientsPerSend',
      settingsKey: FLOWS_MAIL_SETTING_KEY,
      field: 'maxRecipientsPerSend',
      schema: z.number().int().min(1).max(FLOW_MAIL_MAX_RECIPIENTS),
      default: DEFAULT_FLOW_MAIL_POLICY.maxRecipientsPerSend,
      description: 'Most recipients one Send Mail step may address.',
      agentProposable: true,
    },
    {
      id: 'recipientsPerDay',
      settingsKey: FLOWS_MAIL_SETTING_KEY,
      field: 'recipientsPerDay',
      schema: z.number().int().min(0).max(1_000_000),
      default: DEFAULT_FLOW_MAIL_POLICY.recipientsPerDay,
      description: 'Recipients all flows of the site may address per UTC day; 0 stops flow mail. The platform limit still applies.',
      agentProposable: true,
    },
    {
      id: 'perFlowRecipientsPerHour',
      settingsKey: FLOWS_MAIL_SETTING_KEY,
      field: 'perFlowRecipientsPerHour',
      schema: z.number().int().min(0).max(100_000),
      default: DEFAULT_FLOW_MAIL_POLICY.perFlowRecipientsPerHour,
      description: 'Recipients one flow may address per clock hour; 0 stops flow mail. The platform limit still applies.',
      agentProposable: true,
    },
  ],
  dependsOn: [],
  requires: { migrations: ['0098_flow_revisions_mail_sends'] },
  checks: [
    {
      id: 'mailTransport',
      title: 'The deployment can send mail',
      phases: ['preflight', 'verify'],
      // Not `requires.env`: Workers send through a binding and need no variable.
      run: async (ctx) =>
        !mailOn(ctx) || ctx.hasEnv('LUMIBASE_SMTP_URL')
          ? { status: 'pass' }
          : {
              status: 'warn',
              code: 'FLOW_MAIL_TRANSPORT_UNCONFIRMED',
              message: 'LUMIBASE_SMTP_URL is not set. Outside Cloudflare Workers no mail can be sent without it.',
              target: FLOWS_MAIL_FLAG,
              remediation: { actor: 'operator', hint: 'Set LUMIBASE_SMTP_URL and LUMIBASE_MAIL_FROM, then read GET /api/v1/flows/doctor.' },
            },
    },
    {
      id: 'mailQuota',
      title: 'Recipients can be counted',
      phases: ['preflight', 'verify'],
      run: async (ctx) =>
        !mailOn(ctx) || (await ctx.hasProvider('cache'))
          ? { status: 'pass' }
          : {
              status: 'fail',
              code: 'FLOW_MAIL_QUOTA_UNAVAILABLE',
              message: 'Recipients cannot be counted without the cache, so no mail is sent.',
              target: FLOWS_MAIL_FLAG,
              remediation: { actor: 'operator', hint: 'Configure the cache (REDIS_URL, or the KV binding).' },
            },
    },
    {
      id: 'legacyMailNodes',
      title: 'Send Mail steps have a body',
      phases: ['preflight', 'verify'],
      run: async (ctx) => {
        const outcome = checkLegacyMailNodes(await flowUpgradeReport(ctx.db, ctx.siteId));
        return outcome.status === 'pass'
          ? { status: 'pass' }
          : { ...outcome, target: FLOWS_MAIL_FLAG, remediation: { actor: 'agent', hint: 'Give each step a templateKey, or subject with text or html (updateFlow).' } };
      },
    },
    {
      id: 'legacyConditions',
      title: 'Condition steps have branches',
      phases: ['verify'],
      run: async (ctx) => {
        const outcome = checkLegacyConditions(await flowUpgradeReport(ctx.db, ctx.siteId));
        return outcome.status === 'pass'
          ? { status: 'pass' }
          : { ...outcome, remediation: { actor: 'agent', hint: 'Read checkFlows, then choose per step with updateFlow conditionUpgrade.' } };
      },
    },
    {
      id: 'unfinishedMail',
      title: 'Every started mail was confirmed',
      phases: ['verify'],
      run: async (ctx) => {
        const outcome = await checkUnfinishedMail(ctx.db, ctx.siteId, ctx.now);
        return outcome.status === 'pass' ? { status: 'pass' } : outcome;
      },
    },
  ],
  disable: {
    effect: 'With flows.mail off, Send Mail steps are skipped and the run goes on.',
    retainsData: true,
    stillRuns: 'Flows themselves, their schedules and webhooks.',
  },
});
