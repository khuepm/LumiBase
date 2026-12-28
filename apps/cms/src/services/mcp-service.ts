import cmsPackage from '../../package.json';
import type { HarnessExecutionResult } from './ai-harness';
import {
  LATEST_PROTOCOL_VERSION, MCP_CACHE_SCOPE, MCP_DISCOVER_TTL_MS, MCP_LIST_TTL_MS, MCP_READ_TTL_MS,
  META_SERVER_INFO, MODERN_PROTOCOL_VERSIONS, requestEra, unsupportedVersionError, type McpEra,
} from './mcp-protocol';

/**
 * MCP server adapter (content-os task 4; Req 4.1-4.4).
 *
 * A deliberately thin JSON-RPC 2.0 translation layer over the Agent Harness
 * (design decision 5): the tool list is generated from the `agent_tools`
 * registry and every `tools/call` goes through `AISecureHarness.execute` —
 * the same codepath as the Agent API, so MCP inherits every guard
 * (kill switch, capability, autonomy, pin, load, veto) with zero
 * MCP-specific business logic.
 *
 * Error split (design "Error Handling"): protocol violations are JSON-RPC
 * errors; business outcomes (`denied`, `pending_approval`, `waiting_user`) are
 * ordinary tool results so MCP clients can surface the approval or question id
 * to the user (Req 4.4).
 */

/**
 * Legacy revisions this adapter negotiates in `initialize`. The modern
 * revision (2026-07-28, no `initialize`) is served per request; see
 * `mcp-protocol.ts`.
 */
export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26'] as const;
export const DEFAULT_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0];
/** Every revision this server speaks, newest first (`server/discover`). */
export const ALL_PROTOCOL_VERSIONS: readonly string[] = [LATEST_PROTOCOL_VERSION, ...SUPPORTED_PROTOCOL_VERSIONS];

/** Modern methods whose result is a `CacheableResult`, with its freshness. */
const CACHEABLE_TTL_MS: Record<string, number> = {
  'server/discover': MCP_DISCOVER_TTL_MS,
  'tools/list': MCP_LIST_TTL_MS,
  'prompts/list': MCP_LIST_TTL_MS,
  'resources/list': MCP_LIST_TTL_MS,
  'resources/templates/list': MCP_LIST_TTL_MS,
  'resources/read': MCP_READ_TTL_MS,
};

/**
 * `serverInfo` of `initialize`. The version is the CMS package's own, which the
 * release tooling keeps equal to the release (`scripts/sync-version.mjs`) — it
 * used to be a hardcoded `1.0.0` that no release ever moved.
 */
export const MCP_SERVER_INFO = { name: 'lumibase-mcp', version: cmsPackage.version };

// JSON-RPC 2.0 error codes.
const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
export const INVALID_PARAMS = -32602;

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

/** Tool metadata projected into MCP `tools/list`. */
export interface McpToolSummary {
  name: string;
  description: string;
  inputSchema?: Record<string, unknown>;
  enabled?: boolean;
  /** Human-readable name; MCP `title`. */
  title?: string;
  /** MCP tool annotations. Hints for the client, never an authorization input. */
  annotations?: McpToolAnnotations;
}

/** The MCP tool annotations LumiBase derives (#346; ported from #805). */
export interface McpToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
}

/** `listItems` → `List items`; `org:list_sites` → `Org list sites`. */
export function toolTitle(name: string): string {
  const words = name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_:]+/g, ' ').trim().toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * Derive the hints from what the registry already knows. Hosted clients
 * (ChatGPT, Claude) use them to decide when to ask the user before a call.
 *
 * A tool is read-only only when it is `safe` and every capability it needs is
 * a `:read` one — a tool that declares no capability is not assumed harmless.
 * `dangerous` is the registry's own classification of schema changes, deletes
 * and outward side effects, which is what `destructiveHint` means. Hints never
 * gate anything: the harness, the scopes and the control-plane backstop do.
 */
export function toolAnnotations(tool: {
  requiredCapabilities: readonly string[];
  riskPolicy: { level: string };
}): McpToolAnnotations {
  const readOnly =
    tool.riskPolicy.level === 'safe' &&
    tool.requiredCapabilities.length > 0 &&
    tool.requiredCapabilities.every((capability) => capability.endsWith(':read'));
  return { readOnlyHint: readOnly, destructiveHint: !readOnly && tool.riskPolicy.level === 'dangerous' };
}

/**
 * Port into the existing harness stack. Implemented by the route with
 * `ToolRegistryService` + `AISecureHarness`; mocked directly in tests so the
 * parity property can compare MCP and Agent API decisions byte-for-byte.
 */
/** A site playbook projected into MCP `prompts/list` (#712, #345). */
export interface McpPromptSummary {
  /** The skill slug. */
  name: string;
  title?: string;
  description?: string;
  /** Declared arguments of a prompt template (#345). */
  arguments?: Array<{ name: string; description?: string; required?: boolean }>;
}

/** A playbook body returned by MCP `prompts/get`. */
export interface McpPromptContent extends McpPromptSummary {
  text: string;
  /** Site playbook provenance (#712). */
  version?: number;
  hash?: string;
  /** Extension provenance (#715): which extension version shipped the prompt. */
  extension?: { key: string; version: string };
}

/** A static resource projected into MCP `resources/list` (#715). */
export interface McpResourceSummary {
  uri: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
}

/** A resource body returned by MCP `resources/read`. */
export interface McpResourceContent extends McpResourceSummary {
  text: string;
}

/** A URI template projected into MCP `resources/templates/list` (#344). */
export interface McpResourceTemplate {
  uriTemplate: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
  /** Capability a caller needs before the template is advertised. Not sent. */
  capability?: string;
}

export interface McpHarnessPort {
  /** URI templates for parameterized resources (#344). */
  listResourceTemplates?(capabilities: string[]): Promise<McpResourceTemplate[]>;
  /**
   * Resources: the site's `lumibase://` content/schema resources (#344) and
   * static ones contributed by granted extensions (#715). Optional: a port
   * without them does not advertise the `resources` capability.
   */
  listResources?(capabilities: string[]): Promise<McpResourceSummary[]>;
  /** `null` when the resource does not exist or is not offered to this caller. */
  readResource?(uri: string, capabilities: string[]): Promise<McpResourceContent | null>;
  /**
   * Site playbooks offered as MCP prompts. Optional: a port without them (the
   * organization plane) does not advertise the `prompts` capability, and
   * `prompts/*` answers "method not supported" exactly as before.
   */
  listPrompts?(capabilities: string[]): Promise<McpPromptSummary[]>;
  /**
   * `null` when the prompt does not exist or is not offered to this caller.
   * `args` is the client's `arguments` object, unvalidated: the port validates
   * it against the prompt's declaration and throws a `McpProtocolError`
   * (`-32602`) for anything it does not accept.
   */
  getPrompt?(name: string, capabilities: string[], args?: Record<string, unknown>): Promise<McpPromptContent | null>;
  listTools(): Promise<McpToolSummary[]>;
  execute(
    skillName: string,
    args: Record<string, unknown>,
    capabilities: string[],
    contextMessage?: string,
  ): Promise<HarnessExecutionResult>;
}

/**
 * Decision payload embedded in every `tools/call` result. The shape is the
 * harness result minus internals — identical for MCP and Agent API callers
 * (Property 14).
 */
export interface McpToolDecision {
  organizationId?: string;
  status: HarnessExecutionResult['status'];
  /** A count dimension refused (`LIMIT_EXCEEDED`): the REST `errors` array, unchanged. */
  errors?: HarnessExecutionResult['errors'];
  /**
   * Machine-readable denial reason, e.g. `VALIDATION`, `AUTONOMY_SHADOW`. Lets a
   * client branch on "fix your arguments" vs "you are not allowed" without
   * parsing prose.
   */
  code?: string;
  data?: unknown;
  /**
   * Id to act on when status is `pending_approval`.
   *
   * ⚠️ Two id spaces exist and they are not interchangeable. `execute()` inserts
   * into BOTH `lumibase_agent_approvals` and the legacy `lumibase_ai_approvals`,
   * and they are decided at two different routes. This field carries the
   * `agent_approvals` id whenever one exists — see `approvalSpace` for which one
   * you actually got, instead of having to guess from the value.
   */
  approvalId?: string;
  /**
   * Which table `approvalId` belongs to, and therefore which endpoint accepts it:
   * - `agent` → `POST /api/v1/agent/approvals/{approvalId}/decide` (`routes/agent.ts`)
   * - `legacy_ai` → `POST /api/v1/ai/approvals/{approvalId}/decide` (`routes/ai.ts`)
   *
   * Added because the previous shape collapsed `agentApprovalId ?? approvalId`
   * into one field, so a client could hold a valid-looking id and call the wrong
   * route with no way to tell.
   */
  approvalSpace?: 'agent' | 'legacy_ai';
  /** The `agent_approvals` id, when the governed path produced one. */
  agentApprovalId?: string;
  /** The legacy `ai_approvals` id, when one was written. */
  legacyApprovalId?: string;
  /**
   * The `askUser` question the run waits on, when status is `waiting_user`
   * (#710). Answered by a human at `POST /api/v1/agent/questions/{questionId}/answer`;
   * the agent reads the outcome with the `getUserAnswer` tool.
   */
  questionId?: string;
  runId?: string;
  message?: string;
}

export function toToolDecision(result: HarnessExecutionResult): McpToolDecision {
  const decision: McpToolDecision = { status: result.status };
  if (result.code) decision.code = result.code;
  if (result.data !== undefined) decision.data = result.data;

  // `approvalId` keeps its historical meaning (agent id preferred) so existing
  // clients do not change, and the space is now stated rather than inferred.
  const approvalId = result.agentApprovalId ?? result.approvalId;
  if (approvalId) {
    decision.approvalId = approvalId;
    decision.approvalSpace = result.agentApprovalId ? 'agent' : 'legacy_ai';
  }
  if (result.agentApprovalId) decision.agentApprovalId = result.agentApprovalId;
  if (result.approvalId) decision.legacyApprovalId = result.approvalId;
  if (result.questionId) decision.questionId = result.questionId;

  if (result.runId) decision.runId = result.runId;
  if (result.message) decision.message = result.message;
  if (result.errors) decision.errors = result.errors;
  return decision;
}

/**
 * A result in the 2026-07-28 shape: `resultType` (required on every result),
 * `serverInfo` in `_meta` (SHOULD on every response), and the `ttlMs` /
 * `cacheScope` hints on `CacheableResult` methods. Existing `_meta` keys (the
 * prompt provenance) are kept.
 */
function modernResult(method: string, result: unknown): Record<string, unknown> {
  const base = result !== null && typeof result === 'object' && !Array.isArray(result) ? (result as Record<string, unknown>) : {};
  const meta = base._meta !== null && typeof base._meta === 'object' ? (base._meta as Record<string, unknown>) : {};
  const ttlMs = CACHEABLE_TTL_MS[method];
  return {
    ...base,
    resultType: 'complete',
    ...(ttlMs !== undefined ? { ttlMs, cacheScope: MCP_CACHE_SCOPE } : {}),
    _meta: { ...meta, [META_SERVER_INFO]: MCP_SERVER_INFO },
  };
}

function ok(id: string | number | null, result: unknown): JsonRpcResponse {
  return { jsonrpc: '2.0', id, result };
}

function rpcError(
  id: string | number | null,
  code: number,
  message: string,
  data?: unknown,
): JsonRpcResponse {
  return { jsonrpc: '2.0', id, error: data === undefined ? { code, message } : { code, message, data } };
}

export class McpService {
  constructor(
    private readonly port: McpHarnessPort,
    /**
     * `stream`: the endpoint offers change notifications — the legacy `GET`
     * stream and the 2026-07-28 `subscriptions/listen` — so a change to the
     * tool or prompt list is announced (#347, #345).
     */
    private readonly context: { organizationId?: string; stream?: boolean } = {},
  ) {}

  /**
   * Handles one Streamable-HTTP POST body. Returns `null` for notifications
   * (the transport answers 202 Accepted with no body).
   */
  async handle(payload: unknown, capabilities: string[]): Promise<JsonRpcResponse | null> {
    return (await this.handleWithEra(payload, capabilities)).response;
  }

  /** {@link handle}, plus the era the request spoke (for the HTTP status). */
  async handleWithEra(payload: unknown, capabilities: string[]): Promise<{ response: JsonRpcResponse | null; era: McpEra['era'] }> {
    const era = requestEra(payload);
    if (era.era === 'unsupported') {
      const id = (payload as { id?: unknown } | null)?.id;
      return { response: unsupportedVersionError(typeof id === 'string' || typeof id === 'number' ? id : null, era.requested), era: 'unsupported' };
    }
    return { response: await this.handleIn(payload, capabilities, era.era), era: era.era };
  }

  private async handleIn(payload: unknown, capabilities: string[], era: 'legacy' | 'modern'): Promise<JsonRpcResponse | null> {
    if (payload === undefined) {
      return rpcError(null, PARSE_ERROR, 'Body is not valid JSON');
    }
    if (
      payload === null ||
      typeof payload !== 'object' ||
      Array.isArray(payload) ||
      (payload as JsonRpcRequest).jsonrpc !== '2.0' ||
      typeof (payload as JsonRpcRequest).method !== 'string'
    ) {
      return rpcError(null, INVALID_REQUEST, 'Expected a single JSON-RPC 2.0 request object');
    }

    const request = payload as JsonRpcRequest;
    const isNotification = request.id === undefined || request.method.startsWith('notifications/');
    const id = request.id ?? null;

    try {
      const result = await this.dispatch(request, capabilities, era);
      return isNotification ? null : ok(id, era === 'modern' ? modernResult(request.method, result) : result);
    } catch (err) {
      if (isNotification) return null;
      if (err instanceof McpProtocolError) {
        return rpcError(id, err.code, err.message);
      }
      throw err;
    }
  }

  /**
   * `ServerCapabilities` of `initialize` (legacy) and `server/discover`
   * (modern). They differ in one flag: `resources.subscribe` is modern only,
   * because resource subscriptions are a `subscriptions/listen` filter
   * (#1363); the legacy `resources/subscribe` needs a session this stateless
   * endpoint does not have, so it is not served.
   */
  private serverCapabilities(era: 'legacy' | 'modern' = 'legacy'): Record<string, unknown> {
    // Legacy announces list changes on the GET stream, modern on a
    // `subscriptions/listen` stream (#347); both exist on the site plane only.
    const listChanged = this.context.stream === true;
    return {
      tools: { listChanged },
      // The stream also watches the caller's prompt list (#345) and resource
      // list (#1363).
      ...(this.port.listPrompts ? { prompts: { listChanged } } : {}),
      ...(this.port.listResources
        ? { resources: { listChanged, ...(era === 'modern' && listChanged ? { subscribe: true } : {}) } }
        : {}),
    };
  }

  private async dispatch(request: JsonRpcRequest, capabilities: string[], era: 'legacy' | 'modern'): Promise<unknown> {
    // Removed in 2026-07-28: there is no handshake and no ping.
    if (era === 'modern' && (request.method === 'ping' || request.method === 'notifications/initialized')) {
      throw new McpProtocolError(METHOD_NOT_FOUND, `Method not supported: ${request.method}`);
    }
    switch (request.method) {
      case 'server/discover': {
        // Modern only: a legacy client opens with `initialize` instead.
        if (era !== 'modern') throw new McpProtocolError(METHOD_NOT_FOUND, `Method not supported: ${request.method}`);
        return {
          supportedVersions: [...MODERN_PROTOCOL_VERSIONS],
          capabilities: this.serverCapabilities('modern'),
        };
      }
      case 'initialize': {
        const requested = request.params?.protocolVersion;
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(
          requested as (typeof SUPPORTED_PROTOCOL_VERSIONS)[number],
        )
          ? (requested as string)
          : DEFAULT_PROTOCOL_VERSION;
        return {
          protocolVersion,
          capabilities: this.serverCapabilities(),
          serverInfo: MCP_SERVER_INFO,
        };
      }
      case 'notifications/initialized':
      case 'notifications/cancelled':
        return null;
      case 'ping':
        return {};
      case 'tools/list': {
        const tools = await this.port.listTools();
        return {
          tools: tools
            .filter((tool) => tool.enabled !== false)
            .map((tool) => ({
              name: tool.name,
              description: tool.description,
              ...(tool.title ? { title: tool.title } : {}),
              ...(tool.annotations ? { annotations: tool.annotations } : {}),
              inputSchema:
                tool.inputSchema && Object.keys(tool.inputSchema).length > 0
                  ? tool.inputSchema
                  : { type: 'object' },
            })),
        };
      }
      case 'tools/call': {
        const name = request.params?.name;
        if (typeof name !== 'string' || name.length === 0) {
          throw new McpProtocolError(INVALID_PARAMS, 'params.name is required');
        }
        const rawArgs = request.params?.arguments ?? {};
        if (rawArgs === null || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
          throw new McpProtocolError(INVALID_PARAMS, 'params.arguments must be an object');
        }
        const decision = toToolDecision(
          await this.port.execute(name, rawArgs as Record<string, unknown>, capabilities),
        );
        if (this.context.organizationId) decision.organizationId = this.context.organizationId;
        // Business outcomes ride inside the tool result (Req 4.4): a denial is
        // an isError tool result, a pending approval is a normal result whose
        // payload carries the approvalId, and a question (`waiting_user`, #710)
        // is a normal result carrying the questionId — never a JSON-RPC
        // protocol error.
        return {
          content: [{ type: 'text', text: JSON.stringify(decision) }],
          structuredContent: decision as unknown as Record<string, unknown>,
          isError: decision.status === 'denied',
        };
      }
      case 'prompts/list': {
        if (!this.port.listPrompts) {
          throw new McpProtocolError(METHOD_NOT_FOUND, `Method not supported: ${request.method}`);
        }
        const prompts = await this.port.listPrompts(capabilities);
        return {
          prompts: prompts.map((prompt) => ({
            name: prompt.name,
            ...(prompt.title ? { title: prompt.title } : {}),
            ...(prompt.description ? { description: prompt.description } : {}),
            ...(prompt.arguments && prompt.arguments.length > 0 ? { arguments: prompt.arguments } : {}),
          })),
        };
      }
      case 'prompts/get': {
        if (!this.port.getPrompt) {
          throw new McpProtocolError(METHOD_NOT_FOUND, `Method not supported: ${request.method}`);
        }
        const name = request.params?.name;
        if (typeof name !== 'string' || name.length === 0) {
          throw new McpProtocolError(INVALID_PARAMS, 'params.name is required');
        }
        const promptArgs = request.params?.arguments ?? {};
        if (promptArgs === null || typeof promptArgs !== 'object' || Array.isArray(promptArgs)) {
          throw new McpProtocolError(INVALID_PARAMS, 'params.arguments must be an object');
        }
        const prompt = await this.port.getPrompt(name, capabilities, promptArgs as Record<string, unknown>);
        if (!prompt) {
          // One answer for "no such prompt" and "not offered to you", so a
          // caller cannot probe for capability-gated playbooks by name.
          throw new McpProtocolError(INVALID_PARAMS, `Unknown prompt: ${name}`);
        }
        return {
          ...(prompt.description ? { description: prompt.description } : {}),
          messages: [{ role: 'user', content: { type: 'text', text: prompt.text } }],
          // Provenance: which version of the playbook the client was handed.
          _meta: prompt.extension
            ? { 'lumibase/extension': { key: prompt.extension.key, version: prompt.extension.version } }
            : { 'lumibase/siteSkill': { slug: prompt.name, version: prompt.version, hash: prompt.hash } },
        };
      }
      case 'resources/list': {
        if (!this.port.listResources) {
          throw new McpProtocolError(METHOD_NOT_FOUND, `Method not supported: ${request.method}`);
        }
        const resources = await this.port.listResources(capabilities);
        return {
          resources: resources.map((resource) => ({
            uri: resource.uri,
            name: resource.name,
            ...(resource.title ? { title: resource.title } : {}),
            ...(resource.description ? { description: resource.description } : {}),
            ...(resource.mimeType ? { mimeType: resource.mimeType } : {}),
          })),
        };
      }
      case 'resources/templates/list': {
        if (!this.port.listResources) {
          throw new McpProtocolError(METHOD_NOT_FOUND, `Method not supported: ${request.method}`);
        }
        const templates = (await this.port.listResourceTemplates?.(capabilities)) ?? [];
        return {
          resourceTemplates: templates.map((template) => ({
            uriTemplate: template.uriTemplate,
            name: template.name,
            ...(template.title ? { title: template.title } : {}),
            ...(template.description ? { description: template.description } : {}),
            ...(template.mimeType ? { mimeType: template.mimeType } : {}),
          })),
        };
      }
      case 'resources/read': {
        if (!this.port.readResource) {
          throw new McpProtocolError(METHOD_NOT_FOUND, `Method not supported: ${request.method}`);
        }
        const uri = request.params?.uri;
        if (typeof uri !== 'string' || uri.length === 0) {
          throw new McpProtocolError(INVALID_PARAMS, 'params.uri is required');
        }
        const resource = await this.port.readResource(uri, capabilities);
        if (!resource) {
          // Same answer for "missing" and "not offered to you" (cf. prompts/get).
          throw new McpProtocolError(INVALID_PARAMS, `Unknown resource: ${uri}`);
        }
        return {
          contents: [
            { uri: resource.uri, ...(resource.mimeType ? { mimeType: resource.mimeType } : {}), text: resource.text },
          ],
        };
      }
      default:
        throw new McpProtocolError(METHOD_NOT_FOUND, `Method not supported: ${request.method}`);
    }
  }
}

export class McpProtocolError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
    this.name = 'McpProtocolError';
  }
}
