/**
 * MCP protocol versions LumiBase serves, shared by both of its MCP servers:
 * the Streamable HTTP endpoint (`apps/cms`, `services/mcp-protocol.ts`) and
 * the stdio server (`@lumibase/mcp-server`). One list, so the two transports
 * cannot drift apart again (#1363: stdio stayed on its SDK's legacy protocol
 * after HTTP moved to 2026-07-28).
 *
 * "Modern" revisions are served statelessly, per request: the version rides in
 * `_meta["io.modelcontextprotocol/protocolVersion"]` and there is no
 * `initialize` handshake (revision 2026-07-28, "Versioning"). Older clients
 * still open with `initialize` and keep the legacy revision each transport
 * negotiates.
 */

/** Revisions served statelessly, per request (newest first). */
export const MCP_MODERN_PROTOCOL_VERSIONS = ['2026-07-28'] as const;
export const MCP_LATEST_PROTOCOL_VERSION = MCP_MODERN_PROTOCOL_VERSIONS[0];

export const MCP_META_PROTOCOL_VERSION = 'io.modelcontextprotocol/protocolVersion';
export const MCP_META_SERVER_INFO = 'io.modelcontextprotocol/serverInfo';
export const MCP_META_SUBSCRIPTION_ID = 'io.modelcontextprotocol/subscriptionId';

/** Error codes the 2026-07-28 revision allocates (`-32020`…`-32099`). */
export const MCP_HEADER_MISMATCH = -32020;
export const MCP_MISSING_REQUIRED_CLIENT_CAPABILITY = -32021;
export const MCP_UNSUPPORTED_PROTOCOL_VERSION = -32022;

/** `true` for a revision LumiBase serves statelessly. */
export function isModernMcpProtocolVersion(version: unknown): version is (typeof MCP_MODERN_PROTOCOL_VERSIONS)[number] {
  return typeof version === 'string' && (MCP_MODERN_PROTOCOL_VERSIONS as readonly string[]).includes(version);
}
