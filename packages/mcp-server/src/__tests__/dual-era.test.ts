import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { MCP_MODERN_PROTOCOL_VERSIONS } from '@lumibase/contracts';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { DualEraTransport, modernCapabilities, sdkServerCapabilities } from '../dual-era.js';

/**
 * #1363 — the stdio server speaks 2026-07-28 next to the SDK's legacy
 * revisions. A real `McpServer` behind the real wrapper; the client side is a
 * raw transport so every assertion is on the exact JSON-RPC on the wire.
 */

const SERVER_INFO = { name: 'lumibase', version: '9.9.9' };
const MODERN = '2026-07-28';
const meta = (version = MODERN) => ({
  'io.modelcontextprotocol/protocolVersion': version,
  'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1.0.0' },
  'io.modelcontextprotocol/clientCapabilities': {},
});

async function harness(register?: (server: McpServer) => void) {
  const server = new McpServer(SERVER_INFO);
  server.registerTool('echo', { description: 'Echo', inputSchema: { text: z.string() } }, async ({ text }, extra) => {
    // A request-scoped notification for the in-flight request.
    const token = extra._meta?.progressToken;
    if (token !== undefined) {
      await extra.sendNotification({ method: 'notifications/progress', params: { progressToken: token, progress: 1, total: 1 } });
    }
    return { content: [{ type: 'text', text }] };
  });
  register?.(server);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const received: JSONRPCMessage[] = [];
  clientSide.onmessage = (message) => received.push(message);
  await clientSide.start();
  await server.connect(new DualEraTransport(serverSide, { serverInfo: SERVER_INFO, capabilities: () => sdkServerCapabilities(server) }));
  const send = async (message: JSONRPCMessage) => {
    await clientSide.send(message);
    // Let the SDK's async handlers run.
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  };
  return { server, send, received };
}

describe('stdio dual-era transport (#1363)', () => {
  it('serves the same modern revision as the HTTP endpoint', () => {
    expect(MCP_MODERN_PROTOCOL_VERSIONS).toEqual([MODERN]);
  });

  it('answers server/discover with the exact DiscoverResult shape', async () => {
    const { send, received } = await harness();
    await send({ jsonrpc: '2.0', id: 'd1', method: 'server/discover', params: { _meta: meta() } });
    expect(received).toEqual([
      {
        jsonrpc: '2.0',
        id: 'd1',
        result: {
          supportedVersions: [MODERN],
          capabilities: { tools: { listChanged: false } },
          resultType: 'complete',
          ttlMs: 60_000,
          cacheScope: 'private',
          _meta: { 'io.modelcontextprotocol/serverInfo': SERVER_INFO },
        },
      },
    ]);
  });

  it('reads the capabilities the SDK reports in initialize (pins the private field)', async () => {
    const { server } = await harness((s) => s.registerPrompt('p', { description: 'P' }, () => ({ messages: [] })));
    expect(sdkServerCapabilities(server)).toMatchObject({ tools: { listChanged: true }, prompts: { listChanged: true } });
    expect(modernCapabilities(sdkServerCapabilities(server))).toMatchObject({
      tools: { listChanged: false },
      prompts: { listChanged: false },
    });
  });

  it('rejects an unsupported _meta version with -32022 and the supported list', async () => {
    const { send, received } = await harness();
    await send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: { _meta: meta('2030-01-01') } });
    expect(received).toEqual([
      {
        jsonrpc: '2.0',
        id: 2,
        error: { code: -32022, message: 'Unsupported protocol version', data: { supported: [MODERN], requested: '2030-01-01' } },
      },
    ]);
  });

  it('serves tools/list statelessly, with resultType, cache hints and serverInfo', async () => {
    const { send, received } = await harness();
    await send({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: { _meta: meta() } });
    expect(received).toHaveLength(1);
    const reply = received[0] as { id: number; result: Record<string, unknown> };
    expect(reply.id).toBe(3);
    expect(reply.result).toMatchObject({
      resultType: 'complete',
      ttlMs: 30_000,
      cacheScope: 'private',
      _meta: { 'io.modelcontextprotocol/serverInfo': SERVER_INFO },
    });
    expect((reply.result.tools as Array<{ name: string }>).map((tool) => tool.name)).toEqual(['echo']);
  });

  it('serves tools/call with no cache hints and passes its progress notification', async () => {
    const { send, received } = await harness();
    await send({
      jsonrpc: '2.0', id: 4, method: 'tools/call',
      params: { name: 'echo', arguments: { text: 'hi' }, _meta: { ...meta(), progressToken: 'tok' } },
    });
    expect(received).toEqual([
      { jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: 'tok', progress: 1, total: 1 } },
      {
        jsonrpc: '2.0',
        id: 4,
        result: {
          content: [{ type: 'text', text: 'hi' }],
          resultType: 'complete',
          _meta: { 'io.modelcontextprotocol/serverInfo': SERVER_INFO },
        },
      },
    ]);
  });

  it.each(['ping', 'logging/setLevel', 'subscriptions/listen'])('answers the removed or unoffered %s with -32601', async (method) => {
    const { send, received } = await harness();
    await send({ jsonrpc: '2.0', id: 5, method, params: { _meta: meta() } });
    expect(received).toEqual([{ jsonrpc: '2.0', id: 5, error: { code: -32601, message: `Method not supported: ${method}` } }]);
  });

  it('sends no list-changed notification to a modern client', async () => {
    const { server, send, received } = await harness();
    await send({ jsonrpc: '2.0', id: 6, method: 'tools/list', params: { _meta: meta() } });
    server.registerTool('late', { description: 'Late' }, async () => ({ content: [] }));
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    expect(received.map((message) => ('method' in message ? message.method : 'response'))).toEqual(['response']);
  });

  describe('backward compatibility', () => {
    it('negotiates a legacy revision through initialize, unchanged', async () => {
      const { send, received } = await harness();
      await send({
        jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'old', version: '1' } },
      });
      expect(received).toHaveLength(1);
      const result = (received[0] as { result: Record<string, unknown> }).result;
      expect(result.protocolVersion).toBe('2025-06-18');
      expect(result.serverInfo).toEqual(SERVER_INFO);
      expect(result).not.toHaveProperty('resultType');
    });

    it('serves legacy tools/list without the modern fields', async () => {
      const { send, received } = await harness();
      await send({
        jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'old', version: '1' } },
      });
      await send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      await send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
      const list = received.find((message) => 'id' in message && message.id === 2) as { result: Record<string, unknown> };
      expect(list.result).not.toHaveProperty('resultType');
      expect(list.result).not.toHaveProperty('ttlMs');
      expect(list.result).not.toHaveProperty('_meta');
    });

    it('keeps legacy list-changed notifications once a legacy session is open', async () => {
      const { server, send, received } = await harness();
      await send({
        jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'old', version: '1' } },
      });
      server.registerTool('late', { description: 'Late' }, async () => ({ content: [] }));
      for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 0));
      expect(received.some((message) => 'method' in message && message.method === 'notifications/tools/list_changed')).toBe(true);
    });

    it('answers a probe from a dual-era client before it falls back (no initialize needed)', async () => {
      const { send, received } = await harness();
      await send({ jsonrpc: '2.0', id: 'probe', method: 'server/discover', params: { _meta: meta() } });
      expect((received[0] as unknown as { result: { supportedVersions: string[] } }).result.supportedVersions).toEqual([MODERN]);
    });
  });
});
