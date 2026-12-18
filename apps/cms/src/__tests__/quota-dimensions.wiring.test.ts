import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { COUNT_DIMENSIONS, ENTITLEMENT_DIMENSIONS } from '@lumibase/contracts/platform';

/**
 * Count dimensions (#1113): every entry point that creates a counted resource
 * goes through the quota gate, on every surface that has one.
 *
 * | Dimension       | REST                                             | MCP                                    | GraphQL |
 * |-----------------|--------------------------------------------------|----------------------------------------|---------|
 * | `sites`         | `POST /orgs/:orgId/sites`, approval execution    | `org:create_site` (at request)         | none    |
 * | `seats`         | `POST /orgs/:orgId/members`, approval execution  | `org:invite_org_member` (at request)   | none    |
 * | `hostnames`     | `POST /domains`                                  | none                                   | none    |
 * | `storage.bytes` | `POST /files/tus`, `POST /files` (registration)  | none                                   | none    |
 * | `agent.runs`    | `POST /agent/goals` (async), `/agent/generate-app`, AI routes | every site tool call (harness) | none |
 *
 * GraphQL only reads and writes collection items, so it has no entry point to
 * gate; the last test fails if one appears.
 */

const root = join(__dirname, '..');
const read = (file: string) => readFileSync(join(root, file), 'utf8');

describe('count dimensions — contracts', () => {
  it('names the five count dimensions', () => {
    expect([...COUNT_DIMENSIONS].sort()).toEqual(
      [
        ENTITLEMENT_DIMENSIONS.agentRuns,
        ENTITLEMENT_DIMENSIONS.hostnames,
        ENTITLEMENT_DIMENSIONS.seats,
        ENTITLEMENT_DIMENSIONS.sites,
        ENTITLEMENT_DIMENSIONS.storageBytes,
      ].sort(),
    );
    expect(COUNT_DIMENSIONS.has(ENTITLEMENT_DIMENSIONS.apiRequests)).toBe(false);
  });
});

describe('count dimensions — call sites', () => {
  it('organization mutations: REST routes, approval execution and organization MCP pass a gate', () => {
    const orgs = read('routes/orgs.ts');
    expect(orgs).toContain("'create_site', input.data, organizationActorFromAuth(c.get('auth')), quotaGateFor(c, 'rest')");
    expect(orgs).toContain("'invite_org_member', input.data, organizationActorFromAuth(c.get('auth')), quotaGateFor(c, 'rest')");
    expect(read('routes/organization-approvals.ts')).toContain("quota: quotaGateFor(c, 'rest')");
    expect(read('services/organization-harness.ts')).toContain(
      'executeOrganizationMutation(tx, input.organizationId, operation, storedArgs, input.decider, input.quota)',
    );
    const ops = read('services/organization-operations.ts');
    expect(ops).toMatch(/dimension: ENTITLEMENT_DIMENSIONS\.sites, siteId: null, organizationId: orgId, count: countSites/);
    expect(ops).toMatch(/dimension: ENTITLEMENT_DIMENSIONS\.seats, siteId: null, organizationId: orgId, count: countSeats/);
  });

  it('hostnames, storage and agent runs are admitted through the gate', () => {
    expect(read('routes/domains.ts')).toMatch(/quotaGateFor\(c, 'rest'\)\.admit\(\s*\{ dimension: ENTITLEMENT_DIMENSIONS\.hostnames/);
    const files = read('routes/files.ts');
    expect(files.match(/quotaGateFor\(c, 'rest'\)\.admit\(\s*\{ dimension: ENTITLEMENT_DIMENSIONS\.storageBytes/g)).toHaveLength(3);
    // Replace and version restore ask for their growth (TUS, registration, replace).
    expect(files.match(/await replaceGated\(c, g\.ctx, /g)).toHaveLength(2);
    expect(read('services/agent-run-service.ts')).toMatch(/this\.quota\.admit\(\s*\{ dimension: ENTITLEMENT_DIMENSIONS\.agentRuns/);
    expect(read('routes/agent.ts')).toMatch(/quotaGateFor\(c, 'rest'\)\.admit\(\s*\{ dimension: ENTITLEMENT_DIMENSIONS\.agentRuns/);
  });

  it('every request-built harness and organization MCP port carries the request gate', () => {
    const mcp = read('routes/mcp.ts');
    expect(mcp.match(/quota: quotaGateFor\(c, 'mcp'\)/g)).toHaveLength(2);
    expect(read('routes/ai.ts').match(/quota: quotaGateFor\(c, 'rest'\)/g)).toHaveLength(2);
    expect(read('services/ai-harness.ts')).toContain(
      'new AgentRunService(this.db, this.siteId, config.queue, config.notify, config.quota)',
    );
  });

  it('the refusal is the same body on every surface', () => {
    expect(read('lib/app-error-handler.ts')).toContain('if (isQuotaExceededError(err))');
    expect(read('routes/orgs.ts')).toContain('if (isQuotaExceededError(error)) return c.json(error.body(), error.status);');
    expect(read('routes/files.ts')).toContain('if (isQuotaExceededError(err)) return c.json(err.body(), err.status);');
    expect(read('services/mcp-service.ts')).toContain('if (result.errors) decision.errors = result.errors;');
  });

  it('the warning header is mounted on the authenticated chain', () => {
    expect(read('index.ts')).toContain("api.use('*', withEntitlementWarnings());");
  });

  it('GraphQL has no entry point that creates a counted resource', () => {
    const creators = /organization-operations|site-provisioning|agent-run-service|ai-harness|file-repository|tus\/|siteDomains|routes\/domains/;
    for (const file of readdirSync(join(root, 'graphql')).filter((f) => f.endsWith('.ts'))) {
      expect(read(`graphql/${file}`), file).not.toMatch(creators);
    }
  });
});
