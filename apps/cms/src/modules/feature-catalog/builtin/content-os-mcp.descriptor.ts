import { defineFeature } from '../define';

export const featureDescriptor = defineFeature({
  key: 'content-os-mcp',
  title: 'MCP endpoint',
  description: 'AI clients connect to the site through /api/v1/mcp.',
  owner: '#896',
  schemaVersion: 1,
  docs: 'mcp/index.md',
  flag: 'content-os.mcp',
  config: [],
  dependsOn: [],
  requires: {},
  checks: [],
  disable: {
    effect: 'The /api/v1/mcp endpoint refuses requests.',
    retainsData: true,
  },
});
