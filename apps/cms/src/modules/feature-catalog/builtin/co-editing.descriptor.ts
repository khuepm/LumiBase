import { defineFeature } from '../define';

export const featureDescriptor = defineFeature({
  key: 'co-editing',
  title: 'Field co-editing',
  description: 'Several people edit the same rich-text field of an item at once.',
  owner: '#854',
  schemaVersion: 1,
  docs: 'features/co-editing.md',
  flag: 'co-editing',
  config: [],
  dependsOn: [],
  requires: { migrations: ['0074_coedit_documents'] },
  checks: [],
  disable: {
    effect: 'Rich-text fields go back to one editor at a time.',
    retainsData: true,
  },
});
