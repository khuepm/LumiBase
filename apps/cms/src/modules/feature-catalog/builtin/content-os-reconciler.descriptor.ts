import { defineFeature } from '../define';

export const featureDescriptor = defineFeature({
  key: 'content-os-reconciler',
  title: 'Reconciler',
  description: 'Drift scans turn what violates a content intent into goals for agents.',
  owner: '#896',
  schemaVersion: 1,
  docs: 'features/reconciler-repair-loop.md',
  flag: 'content-os.reconciler',
  config: [],
  dependsOn: [],
  requires: {},
  checks: [],
  disable: {
    effect: 'Drift scans no longer create goals.',
    retainsData: true,
  },
});
