import { z } from 'zod';
import { defineFeature } from '../define';

export const featureDescriptor = defineFeature({
  key: 'content-os-agent-review',
  title: 'Agent review',
  description: 'Reviewer agents may decide pending approvals.',
  owner: '#896',
  schemaVersion: 1,
  docs: 'features/agent-harness-layer.md',
  flag: 'content-os.agent-review',
  config: [
    {
      id: 'minConfidence',
      settingsKey: 'contentOs',
      field: 'agentReviewMinConfidence',
      schema: z.number().min(0).max(1),
      // DEFAULT_REVIEW_MIN_CONFIDENCE in services/reviewer-service.ts; a test keeps them equal.
      default: 0.8,
      description: 'Lowest confidence, from 0 to 1, at which a reviewer agent may decide.',
      // Lowering it loosens the approval gate, like the switch itself.
      agentProposable: false,
    },
  ],
  dependsOn: [],
  requires: {},
  checks: [],
  disable: { effect: 'Pending approvals wait for a person.', retainsData: true },
});
