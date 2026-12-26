/**
 * MCP protocol eras on the Streamable HTTP endpoint (epic #361).
 *
 * LumiBase is a *dual-era* server in the sense of the 2026-07-28 revision
 * ("Versioning: Backward Compatibility with Initialization-Based Versions"):
 *
 *   • modern — revision 2026-07-28. No `initialize` handshake and no session:
 *     every request carries `_meta["io.modelcontextprotocol/protocolVersion"]`
 *     and, on HTTP, the `MCP-Protocol-Version`, `Mcp-Method` and (for
 *     `tools/call`, `resources/read`, `prompts/get`) `Mcp-Name` headers, which
 *     MUST match the body. Results carry `resultType`; list results carry the
 *     `ttlMs` / `cacheScope` cache hints. Change notifications come from a
 *     `subscriptions/listen` request.
 *   • legacy — revisions 2025-06-18 and 2025-03-26, which open with
 *     `initialize`. Served exactly as before this file existed.
 *
 * The era is a property of each request: a request whose `_meta` (or
 * `MCP-Protocol-Version` header) names a modern revision is modern; anything
 * else is legacy. Both eras run on the same endpoint and the same governed
 * port, so authorization never depends on which one a client speaks.
 */

import {
  MCP_HEADER_MISMATCH, MCP_LATEST_PROTOCOL_VERSION, MCP_META_PROTOCOL_VERSION, MCP_META_SERVER_INFO,
  MCP_META_SUBSCRIPTION_ID, MCP_MISSING_REQUIRED_CLIENT_CAPABILITY, MCP_MODERN_PROTOCOL_VERSIONS,
  MCP_UNSUPPORTED_PROTOCOL_VERSION,
} from '@lumibase/contracts';
import type { JsonRpcResponse } from './mcp-service';

/**
 * Revisions served statelessly, per request (newest first). The list lives in
 * `@lumibase/contracts` so the stdio server (`@lumibase/mcp-server`) serves
 * exactly the same ones (#1363).
 */
export const MODERN_PROTOCOL_VERSIONS = MCP_MODERN_PROTOCOL_VERSIONS;
export const LATEST_PROTOCOL_VERSION = MCP_LATEST_PROTOCOL_VERSION;

export const META_PROTOCOL_VERSION = MCP_META_PROTOCOL_VERSION;
export const META_SERVER_INFO = MCP_META_SERVER_INFO;
export const META_SUBSCRIPTION_ID = MCP_META_SUBSCRIPTION_ID;

// Error codes the 2026-07-28 revision allocates.
export const HEADER_MISMATCH = MCP_HEADER_MISMATCH;
export const MISSING_REQUIRED_CLIENT_CAPABILITY = MCP_MISSING_REQUIRED_CLIENT_CAPABILITY;
export const UNSUPPORTED_PROTOCOL_VERSION = MCP_UNSUPPORTED_PROTOCOL_VERSION;

/**
 * Cache hints on modern list results (`CacheableResult`). Everything this
 * server lists depends on the caller's grant, so the scope is always
 * `private`. Lists change rarely and announce changes on a listen stream, so a
 * short freshness window is safe; a resource body is item content and is
 * never cached (`0`).
 */
export const MCP_LIST_TTL_MS = 30_000;
export const MCP_DISCOVER_TTL_MS = 60_000;
export const MCP_READ_TTL_MS = 0;
export const MCP_CACHE_SCOPE = 'private' as const;

export type McpEra =
  | { era: 'legacy' }
  | { era: 'modern'; version: string }
  | { era: 'unsupported'; requested: string };

const METHODS_WITH_NAME = new Set(['tools/call', 'resources/read', 'prompts/get']);

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** The `_meta` protocol version a request body declares, if any. */
export function metaProtocolVersion(payload: unknown): string | null {
  if (!isObject(payload) || !isObject(payload.params) || !isObject(payload.params._meta)) return null;
  const version = payload.params._meta[META_PROTOCOL_VERSION];
  return typeof version === 'string' ? version : null;
}

/**
 * Which era a request body speaks. `initialize` always selects legacy
 * semantics (the modern revision has no such method). A `_meta` version that
 * this server does not serve statelessly is `unsupported` — including a
 * legacy revision named in `_meta`, which no legacy client does.
 */
export function requestEra(payload: unknown): McpEra {
  if (isObject(payload) && payload.method === 'initialize') return { era: 'legacy' };
  const version = metaProtocolVersion(payload);
  if (version === null) return { era: 'legacy' };
  return (MODERN_PROTOCOL_VERSIONS as readonly string[]).includes(version)
    ? { era: 'modern', version }
    : { era: 'unsupported', requested: version };
}

/** `-32022` with the versions a client may retry with. */
export function unsupportedVersionError(id: string | number | null, requested: string): JsonRpcResponse {
  return {
    jsonrpc: '2.0',
    id,
    error: {
      code: UNSUPPORTED_PROTOCOL_VERSION,
      message: 'Unsupported protocol version',
      data: { supported: [...MODERN_PROTOCOL_VERSIONS], requested },
    },
  };
}

function headerMismatch(id: string | number | null, message: string): JsonRpcResponse {
  return { jsonrpc: '2.0', id, error: { code: HEADER_MISMATCH, message: `Header mismatch: ${message}` } };
}

const BASE64_SENTINEL = /^=\?base64\?([A-Za-z0-9+/]*={0,2})\?=$/;

/**
 * Decodes a header value that may use the `=?base64?…?=` sentinel. `null`
 * for a value that is malformed (bad Base64, invalid UTF-8, or characters a
 * plain header value may not carry).
 */
export function decodeMcpHeaderValue(raw: string): string | null {
  const match = BASE64_SENTINEL.exec(raw);
  if (raw.startsWith('=?base64?')) {
    if (!match) return null;
    try {
      const bytes = Uint8Array.from(atob(match[1]!), (ch) => ch.charCodeAt(0));
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      return null;
    }
  }
  // A plain value: visible ASCII and inner spaces, no leading/trailing space.
  return /^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/.test(raw) ? raw : null;
}

function idOf(payload: unknown): string | number | null {
  if (!isObject(payload)) return null;
  return typeof payload.id === 'string' || typeof payload.id === 'number' ? payload.id : null;
}

/**
 * Streamable HTTP "Server Validation" for a modern request: the mirrored
 * headers must be present and equal the body. Returns the error to send
 * (HTTP 400), or `null` when the headers are in order.
 *
 * Also catches the reverse case: a modern `MCP-Protocol-Version` header on a
 * body without the `_meta` version is a mismatch, not a legacy request — a
 * proxy that routed on the header must not see the body served differently.
 */
export function validateModernHeaders(
  payload: unknown,
  header: (name: string) => string | undefined,
): JsonRpcResponse | null {
  const id = idOf(payload);
  const headerVersion = header('mcp-protocol-version');
  const bodyVersion = metaProtocolVersion(payload);
  const headerIsModern = headerVersion !== undefined
    && (MODERN_PROTOCOL_VERSIONS as readonly string[]).includes(headerVersion.trim());
  if (bodyVersion === null) {
    return headerIsModern
      ? headerMismatch(id, `MCP-Protocol-Version header '${headerVersion}' has no matching _meta["${META_PROTOCOL_VERSION}"] in the body`)
      : null;
  }
  if (headerVersion === undefined) return headerMismatch(id, 'the MCP-Protocol-Version header is missing');
  if (headerVersion.trim() !== bodyVersion) {
    return headerMismatch(id, `MCP-Protocol-Version header '${headerVersion}' does not match body value '${bodyVersion}'`);
  }
  if (!isObject(payload) || typeof payload.method !== 'string') return null; // the service answers -32600
  const method = header('mcp-method');
  if (method === undefined) return headerMismatch(id, 'the Mcp-Method header is missing');
  if (method.trim() !== payload.method) {
    return headerMismatch(id, `Mcp-Method header '${method}' does not match body value '${payload.method}'`);
  }
  if (METHODS_WITH_NAME.has(payload.method)) {
    const params = isObject(payload.params) ? payload.params : {};
    const bodyName = payload.method === 'resources/read' ? params.uri : params.name;
    // A missing name is the service's -32602; only a present one is mirrored.
    if (typeof bodyName !== 'string') return null;
    const raw = header('mcp-name');
    if (raw === undefined) return headerMismatch(id, 'the Mcp-Name header is missing');
    const name = decodeMcpHeaderValue(raw.trim());
    if (name === null) return headerMismatch(id, 'the Mcp-Name header value is malformed');
    if (name !== bodyName) return headerMismatch(id, `Mcp-Name header value '${name}' does not match body value '${bodyName}'`);
  }
  return null;
}

/**
 * HTTP status for a JSON-RPC answer. Legacy keeps the historical `200` for
 * every JSON-RPC error. Modern: header, version and client-capability errors
 * are `400`, an unknown method is `404` (so a client can tell it from a
 * legacy server's plain 404, which has no JSON-RPC body).
 */
export function mcpHttpStatus(response: JsonRpcResponse, era: McpEra['era']): 200 | 400 | 404 {
  const code = response.error?.code;
  if (code === undefined) return 200;
  if (code === HEADER_MISMATCH || code === UNSUPPORTED_PROTOCOL_VERSION || code === MISSING_REQUIRED_CLIENT_CAPABILITY) {
    return 400;
  }
  if (era === 'modern' && code === -32601) return 404;
  return 200;
}
