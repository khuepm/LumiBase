import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { AgentToolSchemas, jsonSchemaFor } from '@lumibase/contracts';
import { CORE_SKILLS as SKILL_METADATA } from '@lumibase/ai-skills';
import { describe, expect, it } from 'vitest';
import { CORE_SKILLS } from '../../../services/ai-harness';

/**
 * No agent skill releases a feature (Req 7.6): a deployment releases one through
 * its environment or a manifest LumiBase signed, and both stay out of reach of
 * every skill.
 *
 * The write paths are few, so each is pinned to the files that may use it. A
 * skill that needs one, wherever it is written, has to name it, and this list
 * then has to change in review.
 */

const CMS_SRC = resolve(__dirname, '../../..');
const PACKAGES = resolve(CMS_SRC, '../../../packages');

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (['node_modules', 'dist', '__tests__', 'test-utils'].includes(name)) continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) sources(full, out);
    else if (/\.ts$/.test(name) && !/\.(test|d)\.ts$/.test(name)) out.push(full);
  }
  return out;
}

const read = (root: string) =>
  sources(root).map((file) => ({
    file: relative(root, file).split('\\').join('/'),
    // Comments explain these names in many places; only code counts.
    code: readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1'),
  }));
const cms = read(CMS_SRC);
const agentPackages = [...read(join(PACKAGES, 'mcp-server/src')), ...read(join(PACKAGES, 'ai-skills/src'))];

const RELEASE = 'modules/release-flags';
/** What can change which flags this deployment releases → the only files that may name it. */
const WRITE_PATHS: Record<string, string[]> = {
  // Stores a manifest. The route is for the bootstrap admin.
  acceptReleaseManifest: [`${RELEASE}/routes.ts`, `${RELEASE}/service.ts`],
  pullReleaseManifest: [`${RELEASE}/routes.ts`, `${RELEASE}/service.ts`],
  maybeStartReleasePull: [`${RELEASE}/middleware.ts`, `${RELEASE}/service.ts`],
  // The scheduled pull; `routing-coverage.ts` only lists it.
  runScheduledReleasePull: ['cloudflare.ts', `${RELEASE}/service.ts`, 'platform/routing-coverage.ts', 'serve.ts'],
  // The table, by its Drizzle name and its SQL name.
  releaseManifests: [`${RELEASE}/service.ts`, `${RELEASE}/state.ts`],
  lumibase_release_manifests: [],
  // The environment the flags are read from outside a request.
  rememberReleaseEnv: ['cloudflare-queue.ts', 'cloudflare.ts', `${RELEASE}/gate.ts`, `${RELEASE}/middleware.ts`],
};

// @covers feature-lifecycle 7.6
describe('no skill can release a feature for the deployment', () => {
  it.each(Object.entries(WRITE_PATHS))('%s is used only where it is today', (name, files) => {
    const users = cms.filter(({ code }) => new RegExp(`\\b${name}\\b`).test(code)).map(({ file }) => file);
    expect(users.sort()).toEqual([...files].sort());
  });

  it('nothing assigns a release variable of the environment', () => {
    // `env.X = …` or `env['X'] = …`; a message that quotes `X=on` is not one.
    const assignment = /(?:\.|\[['"`])LUMIBASE_RELEASE_\w+(?:['"`]\])?\s*(?:=(?!=)|\?\?=|\|\|=)/;
    for (const { file, code } of [...cms, ...agentPackages]) expect(assignment.test(code), file).toBe(false);
  });

  it('the agent packages do not name the manifest, its routes or the environment', () => {
    for (const { file, code } of agentPackages) {
      expect(/LUMIBASE_RELEASE_|release-flags|release[_-]?manifest/i.test(code), file).toBe(false);
    }
  });

  it('no skill has a name or an input field for them', () => {
    const names = new Set([...Object.keys(CORE_SKILLS), ...Object.keys(AgentToolSchemas), ...Object.keys(SKILL_METADATA)]);
    expect(names.size).toBeGreaterThan(50);
    for (const name of names) {
      const input = [jsonSchemaFor(name), CORE_SKILLS[name]?.inputSchema, (SKILL_METADATA as Record<string, unknown>)[name]];
      const fields = [name, ...propertyNames(input)];
      expect(fields.filter((field) => /release_?(flag|manifest|key|env)|manifest_?(envelope|signature|url)/i.test(field)), name).toEqual([]);
    }
  });
});

/** Every property name a JSON schema declares, at any depth. */
function propertyNames(node: unknown): string[] {
  if (Array.isArray(node)) return node.flatMap(propertyNames);
  if (!node || typeof node !== 'object') return [];
  return Object.entries(node).flatMap(([key, value]) => [
    ...(key === 'properties' && value && typeof value === 'object' ? Object.keys(value) : []),
    ...propertyNames(value),
  ]);
}
