import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import packageJson from '../package.json';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { DualEraTransport, sdkServerCapabilities } from './dual-era.js';
import { LumiBaseClient, configFromEnv } from './client.js';
import { registerAllTools } from './tools/index.js';
import { registerExtensionTools } from './tools/extension-tools.js';
import { registerPromptForwarding } from './tools/prompts.js';

async function main() {
  const config = configFromEnv();
  const client = new LumiBaseClient(config);

  const serverInfo = {
    name: 'lumibase',
    // The published package's own version (bundled at build time); it used
    // to be a hardcoded `0.9.0` that no release ever moved.
    version: packageJson.version,
  };
  const server = new McpServer(serverInfo);

  registerAllTools(server, client, config);
  // Extension tools are per site and installed at runtime (#715): discovered
  // from the governed endpoint, every call forwarded to the harness.
  if (!config.opsOnly) await registerExtensionTools(server, client);
  // Site Skills and extension prompts (#712 B200): discovered from the governed
  // endpoint, every prompts/get forwarded to it.
  if (!config.opsOnly) await registerPromptForwarding(server, client);

  // Dual-era (#1363): 2026-07-28 requests are served statelessly next to the
  // SDK's `initialize`-based revisions, which older clients keep using.
  const transport = new DualEraTransport(new StdioServerTransport(), {
    serverInfo,
    capabilities: () => sdkServerCapabilities(server),
  });
  await server.connect(transport);
}

main().catch((err) => {
  console.error('[lumibase-mcp] Fatal:', err);
  process.exit(1);
});
