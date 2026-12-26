import { defineFeature } from '../define';

export const featureDescriptor = defineFeature({
  key: 'content-os-veto-window',
  title: 'Veto window',
  description: 'Dangerous agent actions at autonomy L3 are staged for a while, and run unless a person vetoes them.',
  owner: '#896',
  schemaVersion: 1,
  docs: 'features/agent-harness-layer.md',
  flag: 'content-os.veto-window',
  config: [],
  dependsOn: [],
  requires: {},
  checks: [],
  disable: {
    effect: 'Dangerous agent actions at autonomy L3 wait for approval again.',
    retainsData: true,
  },
});
