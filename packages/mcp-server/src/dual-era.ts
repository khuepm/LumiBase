import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Transport, TransportSendOptions } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  isJSONRPCNotification,
  isJSONRPCRequest,
  isJSONRPCResultResponse,
  type JSONRPCMessage,
  type MessageExtraInfo,
  type RequestId,
} from '@modelcontextprotocol/sdk/types.js';
import {
  MCP_META_PROTOCOL_VERSION,
  MCP_META_SERVER_INFO,
  MCP_MODERN_PROTOCOL_VERSIONS,
  MCP_UNSUPPORTED_PROTOCOL_VERSION,
  isModernMcpProtocolVersion,
} from '@lumibase/contracts';

/**
 * Dual-era stdio server (#1363): the 2026-07-28 revision next to the SDK's
 * `initialize`-based revisions, in one process.
 *
 * The bundled `@modelcontextprotocol/sdk` only speaks the legacy revisions
 * (it negotiates up to 2025-11-25 in `initialize`), so before this file the
 * stdio server stayed on the legacy protocol while the HTTP endpoint already
 * served 2026-07-28. This transport wraps the SDK's stdio transport and does
 * what the revision's "Versioning: Backward Compatibility" asks of a dual-era
 * server:
 *
 *   • A request whose `_meta["io.modelcontextprotocol/protocolVersion"]` names
 *     a modern revision is served statelessly: the SDK's own handler answers
 *     it, and its result gains `resultType: "complete"`, the `ttlMs` /
 *     `cacheScope` hints on `CacheableResult` methods, and `serverInfo` in
 *     `_meta`.
 *   • `server/discover` (MUST, and the stdio backward-compatibility probe) is
 *     answered here with the modern versions and the server's capabilities.
 *   • A `_meta` version this server does not serve gets
 *     `UnsupportedProtocolVersionError` (`-32022`) with the supported list,
 *     so a modern client retries instead of falling back to `initialize`.
 *   • Methods the revision removed (`ping`, `logging/setLevel`) are unknown
 *     to a modern request (`-32601`). `subscriptions/listen` is not offered
 *     on stdio (no capability advertises `listChanged` to a modern client),
 *     so it is `-32601` too.
 *   • `initialize` keeps selecting legacy semantics for the process, exactly
 *     as before: older clients see no change.
 *
 * Until a client has opened a legacy session, the server writes nothing a
 * modern client did not ask for: list-changed notifications (legacy only) and
 * server-to-client requests (the revision forbids them on stdio) are not sent.
 * Request-scoped notifications (`notifications/progress`,
 * `notifications/message`) of an in-flight modern request pass.
 *
 * The version list is `MCP_MODERN_PROTOCOL_VERSIONS` from
 * `@lumibase/contracts`, the one the HTTP endpoint serves, so both transports
 * negotiate the same modern revision.
 */

/** Methods whose modern result is a `CacheableResult`, with its freshness. */
const CACHEABLE_TTL_MS: Readonly<Record<string, number>> = {
  'server/discover': 60_000,
  'tools/list': 30_000,
  'prompts/list': 30_000,
  'resources/list': 30_000,
  'resources/templates/list': 30_000,
  // A resource body is content: never cached.
  'resources/read': 0,
};
/** Everything this server lists depends on the configured token. */
const CACHE_SCOPE = 'private';

/** Removed by 2026-07-28, or not offered on stdio. */
const NOT_SERVED_MODERN = new Set(['ping', 'logging/setLevel', 'subscriptions/listen']);

const METHOD_NOT_FOUND = -32601;

/** Notifications that belong to a request and may reach a modern client. */
const REQUEST_SCOPED_NOTIFICATIONS = new Set(['notifications/progress', 'notifications/message']);

export interface DualEraOptions {
  serverInfo: { name: string; version: string };
  /**
   * The server's capabilities as `initialize` would report them. Read when
   * `server/discover` is answered; `listChanged` is reported `false` because a
   * modern stdio client has no stream to receive those notifications on.
   */
  capabilities: () => Record<string, unknown>;
}

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** The `_meta` protocol version a request declares, if any. */
export function requestedModernVersion(message: unknown): string | null {
  if (!isObject(message) || !isObject(message.params) || !isObject(message.params._meta)) return null;
  const version = message.params._meta[MCP_META_PROTOCOL_VERSION];
  return typeof version === 'string' ? version : null;
}

/** Capabilities with every `listChanged` turned off (see {@link DualEraOptions}). */
export function modernCapabilities(capabilities: JsonObject): JsonObject {
  const out: JsonObject = {};
  for (const [key, value] of Object.entries(capabilities)) {
    // Logging is set per request in 2026-07-28; `logging/setLevel` is gone.
    if (key === 'logging') continue;
    out[key] = isObject(value) && 'listChanged' in value ? { ...value, listChanged: false } : value;
  }
  return out;
}

/**
 * The capabilities the SDK server reports in `initialize`. The SDK keeps them
 * in a field it does not expose; the dual-era test pins this read against the
 * bundled SDK, so an upgrade that moves it fails there, not in production.
 */
export function sdkServerCapabilities(server: McpServer): JsonObject {
  const capabilities = (server.server as unknown as { _capabilities?: unknown })._capabilities;
  return isObject(capabilities) ? capabilities : {};
}

export class DualEraTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: <T extends JSONRPCMessage>(message: T, extra?: MessageExtraInfo) => void;

  /** In-flight modern requests: id → method. */
  private readonly modern = new Map<RequestId, string>();
  /** Set once a client sends `initialize`: the process then has a legacy session. */
  private legacySession = false;

  constructor(
    private readonly inner: Transport,
    private readonly options: DualEraOptions,
  ) {}

  get sessionId(): string | undefined {
    return this.inner.sessionId;
  }

  setProtocolVersion(version: string): void {
    this.inner.setProtocolVersion?.(version);
  }

  async start(): Promise<void> {
    this.inner.onmessage = (message, extra) => this.receive(message, extra);
    this.inner.onclose = () => this.onclose?.();
    this.inner.onerror = (error) => this.onerror?.(error);
    await this.inner.start();
  }

  close(): Promise<void> {
    return this.inner.close();
  }

  private receive(message: JSONRPCMessage, extra?: MessageExtraInfo): void {
    if (!isJSONRPCRequest(message)) {
      this.onmessage?.(message, extra);
      return;
    }
    if (message.method === 'initialize') {
      // `initialize` always selects legacy semantics (the revision has no such method).
      this.legacySession = true;
      this.onmessage?.(message, extra);
      return;
    }
    const version = requestedModernVersion(message);
    if (version === null) {
      this.onmessage?.(message, extra);
      return;
    }
    if (!isModernMcpProtocolVersion(version)) {
      void this.reply({
        jsonrpc: '2.0',
        id: message.id,
        error: {
          code: MCP_UNSUPPORTED_PROTOCOL_VERSION,
          message: 'Unsupported protocol version',
          data: { supported: [...MCP_MODERN_PROTOCOL_VERSIONS], requested: version },
        },
      });
      return;
    }
    if (message.method === 'server/discover') {
      void this.reply({
        jsonrpc: '2.0',
        id: message.id,
        result: this.decorate('server/discover', {
          supportedVersions: [...MCP_MODERN_PROTOCOL_VERSIONS],
          capabilities: modernCapabilities(this.options.capabilities()),
        }),
      });
      return;
    }
    if (NOT_SERVED_MODERN.has(message.method)) {
      void this.reply({
        jsonrpc: '2.0',
        id: message.id,
        error: { code: METHOD_NOT_FOUND, message: `Method not supported: ${message.method}` },
      });
      return;
    }
    this.modern.set(message.id, message.method);
    this.onmessage?.(message, extra);
  }

  async send(message: JSONRPCMessage, options?: TransportSendOptions): Promise<void> {
    if ('id' in message && !isJSONRPCRequest(message) && message.id !== undefined && this.modern.has(message.id)) {
      const method = this.modern.get(message.id)!;
      this.modern.delete(message.id);
      if (isJSONRPCResultResponse(message)) {
        return this.inner.send({ ...message, result: this.decorate(method, message.result) }, options);
      }
      return this.inner.send(message, options);
    }
    if (!this.legacySession) {
      if (isJSONRPCNotification(message)) {
        const related = options?.relatedRequestId;
        const scoped = REQUEST_SCOPED_NOTIFICATIONS.has(message.method) && related !== undefined && this.modern.has(related);
        // A list change, say, has no subscription to ride on: not sent.
        if (!scoped) return;
      } else if (isJSONRPCRequest(message)) {
        // The revision forbids server-to-client requests on stdio.
        throw new Error(`Server-to-client request ${message.method} is not available to a 2026-07-28 client`);
      }
    }
    return this.inner.send(message, options);
  }

  /** The 2026-07-28 result shape; existing `_meta` keys are kept. */
  private decorate(method: string, result: unknown): JsonObject {
    const base = isObject(result) ? result : {};
    const meta = isObject(base._meta) ? base._meta : {};
    const ttlMs = CACHEABLE_TTL_MS[method];
    return {
      ...base,
      resultType: 'complete',
      ...(ttlMs !== undefined ? { ttlMs, cacheScope: CACHE_SCOPE } : {}),
      _meta: { ...meta, [MCP_META_SERVER_INFO]: this.options.serverInfo },
    };
  }

  private reply(message: JSONRPCMessage): Promise<void> {
    return this.inner.send(message);
  }
}
