import { describe, expect, it } from 'vitest';
import cmsPackage from '../../../package.json';
import rootPackage from '../../../../../package.json';
import * as fc from 'fast-check';
import {
  McpService,
  toToolDecision,
  type McpHarnessPort,
  type McpToolDecision,
} from '../mcp-service';
import type { HarnessExecutionResult } from '../ai-harness';
import { governanceFor } from '../external-action-tools';
import { resolveAutonomy } from '../autonomy-service';
import { satisfiesCapability } from '../effective-capability-service';
import { activeConstitutionUri, collectionSchemaUri, governedResources, itemUri } from '../mcp-resources';

/**
 * Feature: content-os, Property 14: MCP parity.
 *
 * The MCP server is a thin adapter over the same harness codepath as the
 * Agent API (design decision 5). For any tool + input + capability set, the
 * decision visible through `tools/call` (executed / pending_approval /
 * denied) is exactly the decision the harness returns directly — and a
 * `pending_approval` always carries the approvalId in the tool result, not
 * a protocol error (Req 4.2, 4.4).
 *
 * **Validates: Requirements 4.2, 4.4**
 */

const nameArb = fc
  .string({ minLength: 1, maxLength: 24 })
  .filter((s) => /^[a-zA-Z][a-zA-Z0-9_-]*$/.test(s));
const argsArb = fc.dictionary(
  fc.string({ minLength: 1, maxLength: 16 }).filter((s) => /^[a-zA-Z_]/.test(s)),
  fc.oneof(fc.string(), fc.integer(), fc.boolean()),
  { minKeys: 0, maxKeys: 5 },
);
const capabilitiesArb = fc.array(
  fc.constantFrom('items:read', 'items:write', 'schema:read', 'schema:write', '*'),
  { minLength: 0, maxLength: 4 },
);
const statusArb = fc.constantFrom<'executed' | 'pending_approval' | 'denied'>(
  'executed',
  'pending_approval',
  'denied',
);

/**
 * Deterministic stand-in for the harness: the decision is a pure function of
 * (skill, args, capabilities), so calling it through MCP and "through the
 * Agent API" (directly) must agree.
 */
function decisionPort(
  decide: (skill: string, args: Record<string, unknown>, caps: string[]) => HarnessExecutionResult,
): McpHarnessPort {
  return {
    listTools: async () => [],
    execute: async (skill, args, caps) => decide(skill, args, caps),
  };
}

function harnessResultFor(
  status: 'executed' | 'pending_approval' | 'waiting_user' | 'denied',
  seed: string,
): HarnessExecutionResult {
  if (status === 'executed') return { status, data: { ok: true, seed }, runId: `run_${seed}` };
  if (status === 'waiting_user') {
    return { status, questionId: `q_${seed}`, runId: `run_${seed}`, message: 'Waiting for a human answer' };
  }
  if (status === 'pending_approval') {
    return { status, agentApprovalId: `apr_${seed}`, runId: `run_${seed}`, message: 'Awaiting approval' };
  }
  return { status, message: 'Capability missing' };
}

async function callViaMcp(
  service: McpService,
  name: string,
  args: Record<string, unknown>,
  caps: string[],
): Promise<{ decision: McpToolDecision; isError: boolean }> {
  const response = await service.handle(
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
    caps,
  );
  expect(response?.error).toBeUndefined();
  const result = response!.result as {
    structuredContent: McpToolDecision;
    content: Array<{ type: string; text: string }>;
    isError: boolean;
  };
  // The text content mirrors structuredContent for clients without
  // structured-output support.
  expect(JSON.parse(result.content[0]!.text)).toEqual(result.structuredContent);
  return { decision: result.structuredContent, isError: result.isError };
}

describe('Feature: content-os, Property 14: MCP parity', () => {
  it('tools/call decision equals the direct harness decision for any input', async () => {
    await fc.assert(
      fc.asyncProperty(nameArb, argsArb, capabilitiesArb, async (name, args, caps) => {
        // Decision derived deterministically from the inputs.
        const decide = (skill: string, a: Record<string, unknown>, c: string[]): HarnessExecutionResult => {
          const weight = (skill.length + Object.keys(a).length + c.length) % 4;
          const status = (['executed', 'pending_approval', 'denied', 'waiting_user'] as const)[weight]!;
          return harnessResultFor(status, skill);
        };
        const port = decisionPort(decide);
        const service = new McpService(port);

        const direct = toToolDecision(await port.execute(name, args, caps));
        const viaMcp = await callViaMcp(service, name, args, caps);

        expect(viaMcp.decision).toEqual(direct);
      }),
      { numRuns: 150 },
    );
  });

  it('pending_approval surfaces approvalId in the tool result, never a protocol error', async () => {
    await fc.assert(
      fc.asyncProperty(nameArb, argsArb, async (name, args) => {
        const service = new McpService(
          decisionPort((skill) => harnessResultFor('pending_approval', skill)),
        );
        const { decision, isError } = await callViaMcp(service, name, args, []);
        expect(decision.status).toBe('pending_approval');
        expect(decision.approvalId).toBe(`apr_${name}`);
        expect(isError).toBe(false);
      }),
      { numRuns: 100 },
    );
  });

  it('waiting_user (askUser, #710) surfaces questionId in the tool result, never a protocol error', async () => {
    await fc.assert(
      fc.asyncProperty(nameArb, argsArb, async (name, args) => {
        const service = new McpService(
          decisionPort((skill) => harnessResultFor('waiting_user', skill)),
        );
        const { decision, isError } = await callViaMcp(service, name, args, []);
        expect(decision.status).toBe('waiting_user');
        expect(decision.questionId).toBe(`q_${name}`);
        expect(decision.runId).toBe(`run_${name}`);
        // A question is not an approval: no approval id space is claimed.
        expect(decision.approvalId).toBeUndefined();
        expect(isError).toBe(false);
      }),
      { numRuns: 100 },
    );
  });

  it('denied maps to an isError tool result; executed never does', async () => {
    await fc.assert(
      fc.asyncProperty(nameArb, argsArb, statusArb, async (name, args, status) => {
        const service = new McpService(decisionPort((skill) => harnessResultFor(status, skill)));
        const { decision, isError } = await callViaMcp(service, name, args, ['*']);
        expect(decision.status).toBe(status);
        expect(isError).toBe(status === 'denied');
      }),
      { numRuns: 100 },
    );
  });

  it('capabilities pass through to the harness verbatim', async () => {
    await fc.assert(
      fc.asyncProperty(nameArb, capabilitiesArb, async (name, caps) => {
        let seen: string[] | undefined;
        const service = new McpService({
          listTools: async () => [],
          execute: async (_skill, _args, c) => {
            seen = c;
            return harnessResultFor('executed', name);
          },
        });
        await callViaMcp(service, name, {}, caps);
        expect(seen).toEqual(caps);
      }),
      { numRuns: 100 },
    );
  });
});

/**
 * External-action tools (tools whose effect lands outside the CMS) are a new
 * KIND of decision: it is taken from the tool's declared risk, reversibility
 * and the autonomy level, and it produces result shapes the content skills do
 * not (a human-only approval, an `AUTONOMY_SHADOW` refusal).
 *
 * The decision below is assembled from the harness's own rule functions
 * (`governanceFor`, `resolveAutonomy`, `satisfiesCapability`), so it is the
 * same pure function the harness applies. The property is the one above, for
 * this kind: what `tools/call` reports is exactly that decision. The same
 * comparison against the real harness and real rows lives in
 * `external-action-tools.db.integration.test.ts`.
 */
describe('MCP parity: external-action tools', () => {
  const riskArb = fc.constantFrom<'low' | 'medium' | 'high'>('low', 'medium', 'high');
  const reversibilityArb = fc.constantFrom<'read_only' | 'reversible' | 'irreversible'>(
    'read_only',
    'reversible',
    'irreversible',
  );
  const grantArb = fc.option(fc.integer({ min: 0, max: 4 }), { nil: null });
  const intentCapArb = fc.option(fc.integer({ min: 0, max: 4 }), { nil: null });
  const externalCapsArb = fc.array(fc.constantFrom('echo:send', 'items:read', 'admin', '*'), {
    minLength: 0,
    maxLength: 3,
  });

  function externalDecision(
    declaration: { risk: 'low' | 'medium' | 'high'; reversibility: 'read_only' | 'reversible' | 'irreversible' },
    grantLevel: number | null,
    intentCap: number | null,
  ) {
    return (skill: string, _args: Record<string, unknown>, caps: string[]): HarnessExecutionResult => {
      if (!satisfiesCapability(caps, 'echo:send')) return { status: 'denied', message: 'Insufficient capabilities' };
      const governance = governanceFor(declaration);
      if (!governance.effectful) return { status: 'executed', data: { echoed: skill }, runId: `run_${skill}` };
      const level = resolveAutonomy({
        grantLevel,
        dangerous: true,
        intentCap,
        irreversible: declaration.reversibility === 'irreversible',
      });
      if (level === 0) {
        return { status: 'denied', code: 'AUTONOMY_SHADOW', message: 'autonomy_shadow', runId: `run_${skill}` };
      }
      const autonomous =
        !governance.alwaysRequiresApproval &&
        governance.minAutonomousLevel !== null &&
        level >= governance.minAutonomousLevel;
      return autonomous
        ? { status: 'executed', data: { echoed: skill }, runId: `run_${skill}` }
        : { status: 'pending_approval', approvalId: `legacy_${skill}`, agentApprovalId: `apr_${skill}`, runId: `run_${skill}` };
    };
  }

  it('tools/call reports the declared-risk decision unchanged', async () => {
    await fc.assert(
      fc.asyncProperty(
        nameArb, argsArb, riskArb, reversibilityArb, grantArb, intentCapArb, externalCapsArb,
        async (name, args, risk, reversibility, grantLevel, intentCap, caps) => {
          const port = decisionPort(externalDecision({ risk, reversibility }, grantLevel, intentCap));
          const direct = toToolDecision(await port.execute(name, args, caps));
          const viaMcp = await callViaMcp(new McpService(port), name, args, caps);

          expect(viaMcp.decision).toEqual(direct);
          expect(viaMcp.isError).toBe(direct.status === 'denied');
          if (direct.status === 'pending_approval') {
            // The approval a human will decide is the agent-space one.
            expect(viaMcp.decision.approvalSpace).toBe('agent');
            expect(viaMcp.decision.approvalId).toBe(`apr_${name}`);
          }
        },
      ),
      { numRuns: 300 },
    );
  });

  it('a high-risk or irreversible tool is never reported executed, whatever the grant', async () => {
    await fc.assert(
      fc.asyncProperty(
        nameArb, riskArb, reversibilityArb, grantArb, intentCapArb, externalCapsArb,
        async (name, risk, reversibility, grantLevel, intentCap, caps) => {
          fc.pre(reversibility !== 'read_only' && (risk === 'high' || reversibility === 'irreversible'));
          const port = decisionPort(externalDecision({ risk, reversibility }, grantLevel, intentCap));
          const viaMcp = await callViaMcp(new McpService(port), name, {}, caps);
          expect(viaMcp.decision.status).not.toBe('executed');
        },
      ),
      { numRuns: 200 },
    );
  });
});

describe('MCP protocol surface', () => {
  it('tools/list exposes only enabled tools and defaults inputSchema to an object schema', async () => {
    const service = new McpService({
      listTools: async () => [
        { name: 'a', description: 'enabled tool', inputSchema: { type: 'object', properties: {} }, enabled: true },
        { name: 'b', description: 'disabled tool', enabled: false },
        { name: 'c', description: 'no schema tool' },
      ],
      execute: async () => harnessResultFor('executed', 'x'),
    });
    const response = await service.handle({ jsonrpc: '2.0', id: 7, method: 'tools/list' }, []);
    const tools = (response!.result as { tools: Array<{ name: string; inputSchema: unknown }> }).tools;
    expect(tools.map((t) => t.name)).toEqual(['a', 'c']);
    expect(tools[1]!.inputSchema).toEqual({ type: 'object' });
  });

  it('initialize negotiates a supported protocol version', async () => {
    const service = new McpService({ listTools: async () => [], execute: async () => harnessResultFor('executed', 'x') });
    const response = await service.handle(
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '1999-01-01' } },
      [],
    );
    const result = response!.result as { protocolVersion: string; serverInfo: { name: string; version: string } };
    expect(result.protocolVersion).toBe('2025-06-18');
    expect(result.serverInfo.name).toBe('lumibase-mcp');
    // The release version, not a constant nobody bumps (epic #361 chore).
    expect(result.serverInfo.version).toBe(cmsPackage.version);
    expect(result.serverInfo.version).toBe(rootPackage.version);
  });

  it('notifications return null (202), unknown methods return -32601, bad calls -32602', async () => {
    const service = new McpService({ listTools: async () => [], execute: async () => harnessResultFor('executed', 'x') });
    expect(await service.handle({ jsonrpc: '2.0', method: 'notifications/initialized' }, [])).toBeNull();
    const unknown = await service.handle({ jsonrpc: '2.0', id: 2, method: 'nope/nope' }, []);
    expect(unknown!.error?.code).toBe(-32601);
    const badParams = await service.handle({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: {} }, []);
    expect(badParams!.error?.code).toBe(-32602);
    const invalid = await service.handle({ hello: 'world' }, []);
    expect(invalid!.error?.code).toBe(-32600);
  });
});

/**
 * Resource reads (#344) are governed reads: `resources/read` on a
 * `lumibase://` URI is served by the same `execute` call a `tools/call` makes.
 * The properties below pin that for the code the endpoint actually runs
 * (`governedResources`): what a resource read returns is exactly the harness
 * decision's data, the caller's capability set reaches the harness unchanged,
 * and a URI can never address another site.
 */
describe('MCP parity: resource reads (#344)', () => {
  const SITE = 'site_A1';
  const segmentArb = fc.string({ minLength: 1, maxLength: 12 }).filter((s) => /^[a-zA-Z0-9_ .-]+$/.test(s));
  const readArb = fc.oneof(
    segmentArb.map((name) => ({ uri: collectionSchemaUri(SITE, name), skill: 'getCollection', args: { collection: name } })),
    fc.tuple(segmentArb, segmentArb).map(([collection, id]) => ({
      uri: itemUri(SITE, collection, id), skill: 'getItem', args: { collection, id },
    })),
    fc.constant({ uri: activeConstitutionUri(SITE), skill: 'getActiveConstitution', args: {} }),
  );
  const REQUIRED: Record<string, string> = {
    getCollection: 'schema:read', getItem: 'items:read', getActiveConstitution: 'items:read', listCollections: 'schema:read',
  };
  /** The harness's capability rule for the read skills, as a pure function. */
  const decide = (skill: string, args: Record<string, unknown>, caps: string[]): HarnessExecutionResult =>
    REQUIRED[skill] && satisfiesCapability(caps, REQUIRED[skill]!)
      ? { status: 'executed', data: { skill, args }, runId: `run_${skill}` }
      : { status: 'denied', message: 'Insufficient capabilities' };

  function resourcePort(execute: McpHarnessPort['execute']): McpHarnessPort {
    const resources = governedResources(SITE, execute);
    return {
      listTools: async () => [],
      execute,
      listResources: (caps) => resources.list(caps),
      listResourceTemplates: (caps) => resources.templates(caps),
      readResource: (uri, caps) => resources.read(uri, caps),
    };
  }
  const read = (service: McpService, uri: string, caps: string[]) =>
    service.handle({ jsonrpc: '2.0', id: 1, method: 'resources/read', params: { uri } }, caps);

  it('resources/read returns exactly the data of the direct harness decision', async () => {
    await fc.assert(
      fc.asyncProperty(readArb, capabilitiesArb, async ({ uri, skill, args }, caps) => {
        const calls: Array<{ skill: string; args: Record<string, unknown>; caps: string[] }> = [];
        const execute: McpHarnessPort['execute'] = async (s, a, c) => {
          calls.push({ skill: s, args: a, caps: c });
          return decide(s, a, c);
        };
        const direct = decide(skill, args, caps);
        const response = await read(new McpService(resourcePort(execute)), uri, caps);

        // One harness call, for the mapped skill, with the caller's capabilities verbatim.
        expect(calls).toEqual([{ skill, args, caps }]);
        if (direct.status === 'executed') {
          const contents = (response!.result as { contents: Array<{ uri: string; mimeType: string; text: string }> }).contents;
          expect(contents).toHaveLength(1);
          expect(contents[0]!.uri).toBe(uri);
          expect(contents[0]!.mimeType).toBe('application/json');
          expect(JSON.parse(contents[0]!.text)).toEqual(direct.data);
        } else {
          // Denied reads answer like a resource that does not exist.
          expect(response!.result).toBeUndefined();
          expect(response!.error).toEqual({ code: -32602, message: `Unknown resource: ${uri}` });
        }
      }),
      { numRuns: 300 },
    );
  });

  it('a read the harness does not execute never returns content, whatever the status', async () => {
    await fc.assert(
      fc.asyncProperty(readArb, fc.constantFrom('pending_approval', 'waiting_user', 'denied'), async ({ uri }, status) => {
        const service = new McpService(
          resourcePort(async (skill) => harnessResultFor(status as 'pending_approval' | 'waiting_user' | 'denied', skill)),
        );
        const response = await read(service, uri, ['*']);
        expect(response!.error?.code).toBe(-32602);
      }),
      { numRuns: 60 },
    );
  });

  it('a URI naming another site, or a malformed one, never reaches the harness', async () => {
    const foreign = fc.oneof(
      readArb.map(({ uri }) => uri.replace(`lumibase://${SITE}/`, 'lumibase://site_B2/')),
      readArb.map(({ uri }) => `${uri}/extra`),
      readArb.map(({ uri }) => `${uri}?site=${SITE}`),
      fc.constantFrom(
        'lumibase://', `lumibase://${SITE}`, `lumibase://${SITE}/items/posts`, `lumibase://${SITE}/items/posts%2Fx/1`,
        `lumibase://${SITE}/collections/posts`, `lumibase://${SITE}/constitution/draft`, `lumibase://${SITE}/files/1/2`,
        `lumibase://${SITE}/items/%E0%A4%A/1`,
      ),
    );
    await fc.assert(
      fc.asyncProperty(foreign, async (uri) => {
        let called = false;
        const service = new McpService(
          resourcePort(async (skill) => {
            called = true;
            return harnessResultFor('executed', skill);
          }),
        );
        const response = await read(service, uri, ['*']);
        expect(called).toBe(false);
        expect(response!.error?.code).toBe(-32602);
      }),
      { numRuns: 200 },
    );
  });

  it('resources/list and resources/templates/list offer only what the capabilities can read', async () => {
    await fc.assert(
      fc.asyncProperty(capabilitiesArb, async (caps) => {
        const execute: McpHarnessPort['execute'] = async (skill, args, c) =>
          skill === 'listCollections' && satisfiesCapability(c, 'schema:read')
            ? { status: 'executed', data: { collections: [{ name: 'posts' }, { name: 'pages' }] } }
            : decide(skill, args, c);
        const service = new McpService(resourcePort(execute));
        const listed = (await service.handle({ jsonrpc: '2.0', id: 1, method: 'resources/list' }, caps))!
          .result as { resources: Array<{ uri: string }> };
        const templates = (await service.handle({ jsonrpc: '2.0', id: 2, method: 'resources/templates/list' }, caps))!
          .result as { resourceTemplates: Array<{ uriTemplate: string; capability?: string }> };

        const schema = satisfiesCapability(caps, 'schema:read');
        const items = satisfiesCapability(caps, 'items:read');
        expect(listed.resources.map((r) => r.uri)).toEqual([
          ...(schema ? [collectionSchemaUri(SITE, 'posts'), collectionSchemaUri(SITE, 'pages')] : []),
          ...(items ? [activeConstitutionUri(SITE)] : []),
        ]);
        expect(templates.resourceTemplates.map((t) => t.uriTemplate)).toEqual([
          ...(schema ? [`lumibase://${SITE}/collections/{name}/schema`] : []),
          ...(items ? [`lumibase://${SITE}/items/{collection}/{id}`, `lumibase://${SITE}/constitution/active`] : []),
        ]);
        // The gating capability is server-side only.
        expect(templates.resourceTemplates.every((t) => t.capability === undefined)).toBe(true);
        // Every listed resource is readable by the same caller.
        for (const resource of listed.resources) {
          expect((await read(service, resource.uri, caps))!.error).toBeUndefined();
        }
      }),
      { numRuns: 100 },
    );
  });

  it('a port without resources does not serve resources/templates/list', async () => {
    const service = new McpService(decisionPort((skill) => harnessResultFor('executed', skill)));
    const response = await service.handle({ jsonrpc: '2.0', id: 1, method: 'resources/templates/list' }, ['*']);
    expect(response!.error?.code).toBe(-32601);
  });
});
