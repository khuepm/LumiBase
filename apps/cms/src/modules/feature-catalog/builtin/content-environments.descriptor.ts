import { defineFeature } from '../define';

export const featureDescriptor = defineFeature({
  key: 'content-environments',
  title: 'Content Environments',
  description: 'Fork a site into an isolated environment and promote schema and content back to the origin site.',
  owner: '#853',
  schemaVersion: 1,
  docs: 'features/content-environments.md',
  flag: 'content-environments',
  config: [],
  dependsOn: [],
  requires: { migrations: ['0071_content_environments', '0072_environment_merge', '0073_environment_apply_job'] },
  checks: [],
  disable: {
    effect: 'Environments can no longer be created, listed, merged or deleted through the API.',
    retainsData: true,
  },
});
