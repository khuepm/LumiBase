import { FeatureLifecycleToolSchemas } from '@lumibase/contracts/feature-catalog';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { LumiBaseClient } from '../client.js';
import { buildQs, harnessOnly, run } from './_shared.js';
import { encodePathSegment } from './path.js';

const BASE = '/system/feature-catalog';

/**
 * Feature catalog tools. Site admins only (enforced by the CMS). Reads go over
 * REST; changes only through the agent harness, where a person approves them.
 */
export function registerFeatureTools(server: McpServer, client: LumiBaseClient) {
  const annotations = { readOnlyHint: true, destructiveHint: false };
  const { getFeature, preflightFeature, verifyFeature, listFeatureChanges, proposeFeatureChange, rollbackFeatureChange } = FeatureLifecycleToolSchemas;
  const feature = (key: string) => `${BASE}/features/${encodePathSegment(key)}`;

  server.registerTool(
    'list_features',
    { description: 'List the features of the CMS with their state on the site: switches, config values, dependencies.', inputSchema: {}, annotations },
    async () => run(() => client.get<unknown>(BASE)),
  );
  server.registerTool(
    'get_feature',
    { description: 'Get one feature with the JSON Schema of its config fields, its requirements and checks.', inputSchema: getFeature.shape, annotations },
    async ({ key }) => run(() => client.get<unknown>(feature(key))),
  );
  server.registerTool(
    'preflight_feature',
    {
      description: 'Check a change to a feature without making it. Returns findings, who can fix them, and a fingerprint.',
      inputSchema: preflightFeature.shape,
      annotations,
    },
    async ({ key, change }) => run(() => client.post<unknown>(`${feature(key)}/preflight`, change ? { change } : {})),
  );
  server.registerTool(
    'verify_feature',
    { description: 'Check that a feature works as it is set up now.', inputSchema: verifyFeature.shape, annotations },
    async ({ key }) => run(() => client.get<unknown>(`${feature(key)}/verify`)),
  );
  server.registerTool(
    'list_feature_changes',
    { description: 'Read the history of feature changes on the site, newest first.', inputSchema: listFeatureChanges.shape, annotations },
    async (args) => run(() => client.get<unknown>(`${BASE}/changes${buildQs(args)}`)),
  );
  server.registerTool(
    'propose_feature_change',
    {
      description: 'Propose a change to a feature, with the fingerprint of its preflight. A signed-in site admin has to approve it.',
      inputSchema: proposeFeatureChange.shape,
    },
    harnessOnly('propose_feature_change'),
  );
  server.registerTool(
    'rollback_feature_change',
    {
      description: 'Propose to undo a feature change. A signed-in site admin has to approve it.',
      inputSchema: { change_id: rollbackFeatureChange.shape.changeId, reason: rollbackFeatureChange.shape.reason },
    },
    harnessOnly('rollback_feature_change'),
  );
}
