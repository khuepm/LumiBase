import { defineFeature } from '../define';

export const featureDescriptor = defineFeature({
  key: 'feature-lifecycle',
  title: 'Feature lifecycle',
  description: 'Features are discovered, checked, changed, rolled back and traced through one catalog.',
  owner: '.kiro/specs/feature-lifecycle',
  schemaVersion: 1,
  docs: 'features/feature-lifecycle.md',
  subFlags: ['feature-lifecycle.agent-writes'],
  config: [],
  dependsOn: [],
  requires: { migrations: ['0095_feature_changes'] },
  checks: [],
  disable: {
    effect: 'Agents can no longer propose feature changes or rollbacks.',
    retainsData: true,
    stillRuns: 'People keep changing features, and agents keep reading the catalog.',
  },
});
