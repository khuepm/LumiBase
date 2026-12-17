import type { GetPromptResult } from '@modelcontextprotocol/sdk/types.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { LumiBaseClient } from '../client.js';

/**
 * MCP prompts on the stdio transport (#712, B200).
 *
 * The HTTP endpoint (`POST /api/v1/mcp`) serves the site's active Site Skills
 * — and prompts contributed by granted extensions (#715) — through
 * `prompts/list` / `prompts/get`. Which prompts a caller sees is decided there
 * (a skill body only for a control-plane admin, an extension prompt by its
 * capability), so this module never decides anything: it discovers the list
 * once at startup with the configured token and forwards every `prompts/get`
 * to the same endpoint. A prompt the server stops offering returns its error.
 *
 * A prompt template (#345) lists its arguments; they are registered so the
 * editor can ask for them and are forwarded untouched. The endpoint validates
 * them again and is the only place that interpolates.
 *
 * Not offered when the governed endpoint is unavailable (`contentOs.mcp` off)
 * or for an organization token not pinned to a site.
 */

interface ListedPrompt {
  name: string;
  title?: string;
  description?: string;
  arguments?: Array<{ name?: unknown; description?: unknown; required?: unknown }>;
}

/** Zod shape for the SDK from the arguments a prompt lists; `null` when it lists none. */
function argsShape(prompt: ListedPrompt): Record<string, z.ZodType<string | undefined>> | null {
  const shape: Record<string, z.ZodType<string | undefined>> = {};
  for (const argument of Array.isArray(prompt.arguments) ? prompt.arguments : []) {
    if (typeof argument?.name !== 'string' || argument.name.length === 0) continue;
    const value = typeof argument.description === 'string' && argument.description
      ? z.string().describe(argument.description)
      : z.string();
    shape[argument.name] = argument.required === false ? value.optional() : value;
  }
  return Object.keys(shape).length > 0 ? shape : null;
}

export async function registerPromptForwarding(server: McpServer, client: LumiBaseClient): Promise<number> {
  if (client.tokenKind === 'organization' && !client.siteId) return 0;
  let listed: { prompts?: ListedPrompt[] } | undefined;
  try {
    listed = await client.jsonRpc<{ prompts?: ListedPrompt[] }>('prompts/list');
  } catch {
    return 0;
  }
  let count = 0;
  for (const prompt of listed?.prompts ?? []) {
    if (typeof prompt?.name !== 'string' || prompt.name.length === 0) continue;
    const name = prompt.name;
    const config = {
      ...(prompt.title ? { title: prompt.title } : {}),
      ...(prompt.description ? { description: prompt.description } : {}),
    };
    const shape = argsShape(prompt);
    if (shape) {
      server.registerPrompt(
        name,
        { ...config, argsSchema: shape },
        async (args): Promise<GetPromptResult> =>
          client.jsonRpc<GetPromptResult>('prompts/get', { name, arguments: args }),
      );
    } else {
      server.registerPrompt(
        name,
        config,
        async (): Promise<GetPromptResult> => client.jsonRpc<GetPromptResult>('prompts/get', { name }),
      );
    }
    count += 1;
  }
  return count;
}
