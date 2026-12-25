import { describe, expect, it } from 'vitest';
import { intersectCapabilities } from '../agent-role-service';
import { CORE_SKILLS, isControlPlaneSkill } from '../ai-harness';
import { effectiveApprovalCapabilities } from '../approval-requester';
import { canApproveEnvironment, canTriggerTarget, isDeployCapability } from '../deployment/environments';
import {
  CONTROL_PLANE_READ_CAPABILITIES,
  DATA_PLANE_ADMIN_CAPABILITY,
  limitToDataPlane,
  satisfiesCapability,
} from '../effective-capability-service';
import { MCP_SCOPES_SUPPORTED, narrowCapabilitiesByScopes } from '../mcp-oauth';

const KEY = [DATA_PLANE_ADMIN_CAPABILITY];

const OPEN_TO_SITE_KEYS = [
  'aiContentAssist',
  'aiSuggestField',
  'analyzeExperiment',
  'askUser',
  'captureBackendTemplate',
  'compareVersion',
  'createBackendTemplate',
  'createItem',
  'describeImage',
  'extractFieldsFromPdf',
  'generateApiDocs',
  'generateAppSpec',
  'generateSeedData',
  'getActiveConstitution',
  'getAgentRun', // refuses a site key itself, like GET /agent/runs/:id
  'getBackendTemplate',
  'getBackendTemplateInstallation',
  'getCollection',
  'getDeploymentStatus',
  'getItem',
  'getUpgradeStatus', // signed-in bootstrap admin only
  'getUserAnswer',
  'listAgentRuns', // refuses a site key itself, like GET /agent/runs
  'listBackendTemplates',
  'listCollections',
  'listDeploymentTargets',
  'listDeployments',
  'listIntents',
  'listItems',
  'listRelations',
  'listVersions',
  'planBackendTemplate',
  'planContentMigration',
  'preflightUpgrade', // signed-in bootstrap admin only
  'publishBackendTemplate',
  'repairTranslation',
  'updateBackendTemplate',
  'updateItem',
  'validateBackendTemplate',
];

describe('data-plane admin marker (Administrator role on a site API key)', () => {
  /**
   * Tripwire. A tool that is neither control-plane (admin backstop) nor listed
   * here is one a site API key with an admin role would run unattended. Before
   * adding a name, check that REST serves the same data to the same key; if it
   * does not, the capability belongs in CONTROL_PLANE_READ_CAPABILITIES.
   */
  it('runs exactly the reviewed tools without the admin backstop', () => {
    const open = Object.entries(CORE_SKILLS)
      .filter(([name, skill]) => !isControlPlaneSkill(skill, name))
      .filter(([, skill]) => skill.requiredCapabilities.every((c) => satisfiesCapability(KEY, c)))
      .map(([name]) => name)
      .sort();
    expect(open).toEqual(OPEN_TO_SITE_KEYS);
  });

  it('never satisfies a control-plane read or another admin marker', () => {
    for (const capability of [...CONTROL_PLANE_READ_CAPABILITIES, 'admin', '*']) {
      expect([capability, satisfiesCapability(KEY, capability)]).toEqual([capability, false]);
      expect([capability, satisfiesCapability(['admin'], capability)]).toEqual([capability, true]);
    }
    expect(satisfiesCapability([...KEY, 'users:read'], 'users:read')).toBe(true);
  });

  it('satisfies everything else an admin bundle does', () => {
    for (const capability of ['items:write', 'schema:create', 'ai:decide', 'deployments:read', 'review:items', 'ext:anything']) {
      expect([capability, satisfiesCapability(KEY, capability)]).toEqual([capability, true]);
    }
    expect(limitToDataPlane(['admin'])).toEqual(KEY);
    expect(limitToDataPlane(['items:read'])).toEqual(['items:read']);
  });

  it('keeps deploy grants', () => {
    expect(isDeployCapability(DATA_PLANE_ADMIN_CAPABILITY)).toBe(true);
    expect(canTriggerTarget(KEY, 'target', [])).toBe(true);
    expect(canApproveEnvironment(KEY, 'production')).toBe(true);
  });

  it('an agent role narrows it and cannot widen it', () => {
    expect(intersectCapabilities(['items:read', 'users:read', 'admin', DATA_PLANE_ADMIN_CAPABILITY], KEY)).toEqual(['items:read']);
    expect(intersectCapabilities(['items:read', DATA_PLANE_ADMIN_CAPABILITY], ['admin'])).toEqual(['items:read']);
  });

  it('an approval is limited by it on either side', () => {
    expect(effectiveApprovalCapabilities(KEY, ['admin'])).toEqual(KEY);
    expect(effectiveApprovalCapabilities(['admin'], KEY)).toEqual(KEY);
    expect(effectiveApprovalCapabilities(KEY, KEY)).toEqual(KEY);
    expect(effectiveApprovalCapabilities(KEY, ['items:write', 'users:read'])).toEqual(['items:write']);
    expect(effectiveApprovalCapabilities(['items:write', 'users:read'], KEY)).toEqual(['items:write']);
  });

  it('OAuth scopes cannot expand it into control-plane capabilities', () => {
    const universe = ['items:read', 'items:write', 'users:read', 'config:read'];
    expect(narrowCapabilitiesByScopes(KEY, ['mcp:read'], universe)).toEqual(['items:read']);
    expect(narrowCapabilitiesByScopes(KEY, [...MCP_SCOPES_SUPPORTED], universe)).toEqual(KEY);
    expect(narrowCapabilitiesByScopes(['admin'], ['mcp:read'], universe)).toEqual(['config:read', 'items:read', 'users:read']);
  });
});
