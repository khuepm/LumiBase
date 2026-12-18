import type { ExtensionMcpPrompt } from '../extensions/mcp-extension-tools';
import { satisfiesCapability } from './effective-capability-service';
import { INVALID_PARAMS, McpProtocolError, type McpPromptContent, type McpPromptSummary } from './mcp-service';
import { SiteSkillError, renderSkillPrompt, type SiteSkillService } from './site-skill-service';

/**
 * The MCP prompts a caller is offered (#712, #345, #715), in one place so that
 * `prompts/list`, `prompts/get` and the change notifications of the event
 * stream (`notifications/prompts/list_changed`) can never disagree about it.
 *
 * Site Skill bodies are control-plane data: REST serves them only behind
 * `withControlPlaneAccessGuard`, and `/mcp` is not a control-plane path, so the
 * same rule applies here. A resolved control-plane admin is offered every
 * matching active skill; anyone else only the skills an admin shared with
 * `audience: capability` (MCP-only, at least one required capability), and
 * only while holding every capability the skill requires. Extension prompts
 * are the extension author's static text and follow the caller's capability
 * alone. A prompt the caller is not offered answers the same "Unknown prompt"
 * as a name that does not exist.
 */
export interface McpPromptCatalogDeps {
  siteSkills: Pick<SiteSkillService, 'listForMcp'>;
  /** The caller resolved to a principal at all (`grant.allowed`). */
  allowed: boolean;
  /** The caller is a control-plane admin of the site. */
  controlPlaneAdmin: boolean;
  extensionPrompts: readonly ExtensionMcpPrompt[];
}

export function mcpPromptCatalog(deps: McpPromptCatalogDeps) {
  const skills = async (capabilities: readonly string[]) =>
    deps.allowed ? deps.siteSkills.listForMcp(capabilities, { admin: deps.controlPlaneAdmin }) : [];
  const extensions = (capabilities: readonly string[]) =>
    deps.extensionPrompts.filter((prompt) => satisfiesCapability(capabilities, prompt.capability));

  return {
    async list(capabilities: readonly string[]): Promise<McpPromptSummary[]> {
      return [
        ...(await skills(capabilities)).map((skill) => ({
          name: skill.slug,
          title: skill.name,
          description: skill.description,
          arguments: skill.arguments.map(({ name, description, required }) => ({
            name, required, ...(description ? { description } : {}),
          })),
        })),
        ...extensions(capabilities).map((prompt) => ({
          name: prompt.name,
          ...(prompt.title ? { title: prompt.title } : {}),
          ...(prompt.description ? { description: prompt.description } : {}),
        })),
      ];
    },

    async get(name: string, capabilities: readonly string[], args?: Record<string, unknown>): Promise<McpPromptContent | null> {
      const skill = (await skills(capabilities)).find((entry) => entry.slug === name);
      if (skill) {
        let text: string;
        try {
          // Validated against the skill's declared arguments before anything
          // is interpolated; an undeclared argument fails closed.
          text = renderSkillPrompt(skill, args);
        } catch (err) {
          if (err instanceof SiteSkillError) throw new McpProtocolError(INVALID_PARAMS, `Invalid prompt arguments: ${err.message}`);
          throw err;
        }
        return { name: skill.slug, title: skill.name, description: skill.description, text, version: skill.version, hash: skill.hash };
      }
      const prompt = extensions(capabilities).find((entry) => entry.name === name);
      // Extension prompts are static text and declare no arguments.
      if (prompt && args && Object.keys(args).length > 0) {
        throw new McpProtocolError(INVALID_PARAMS, 'Invalid prompt arguments: this prompt takes no arguments');
      }
      return prompt
        ? {
            name: prompt.name,
            ...(prompt.title ? { title: prompt.title } : {}),
            ...(prompt.description ? { description: prompt.description } : {}),
            text: prompt.text,
            extension: prompt.extension,
          }
        : null;
    },
  };
}
