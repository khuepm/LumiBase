import { z } from 'zod';
import { defineFeature } from '../define';

export const featureDescriptor = defineFeature({
  key: 'ai-decisions',
  title: 'AI decisions',
  description: 'The site may send content to the AI provider to classify it, in Flows and in drift scans.',
  owner: '#896',
  schemaVersion: 1,
  docs: 'features/jev-automation.md',
  subFlags: ['ai-decisions.flows', 'ai-decisions.drift'],
  config: [
    {
      id: 'enabled',
      settingsKey: 'aiDecisions',
      field: 'enabled',
      schema: z.boolean(),
      default: false,
      description: 'The site agrees to send content to the AI provider. Off stops every AI decision.',
      agentProposable: true,
    },
  ],
  dependsOn: [],
  requires: {},
  checks: [
    {
      id: 'optedIn',
      title: 'AI decisions are enabled when something uses them',
      phases: ['preflight', 'verify'],
      run: async ({ proposed, config }) =>
        config.enabled !== true && Object.values(proposed).some(Boolean)
          ? {
              status: 'warn',
              code: 'AI_DECISIONS_NOT_OPTED_IN',
              message: 'Flows or drift scans may use AI decisions, but the site has not enabled AI decisions, so none will run.',
              target: 'enabled',
              remediation: { actor: 'agent', hint: 'Propose a change that sets the config field "enabled" to true.' },
            }
          : { status: 'pass' },
    },
  ],
  disable: { effect: 'Flows and drift scans make no AI decision.', retainsData: true },
});
