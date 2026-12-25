/**
 * Reading GitOps config files from the repo in JSON or YAML (#350).
 *
 * Each logical file (`lumibase/intents`, `lumibase/schema`) may be committed as
 * `.json`, `.yaml` or `.yml`. Exactly one may exist: two variants of the same
 * file are an error rather than a silent precedence rule, because the reviewer
 * of a PR cannot tell which one the CMS would read.
 *
 * Repo content is untrusted input. YAML is parsed with the JSON schema only (no
 * custom tags, no `!!js/*`), aliases are refused (no "billion laughs"), nesting
 * is capped, and files above {@link MAX_CONFIG_BYTES} are refused before
 * parsing. Both formats produce the same plain JSON value, which then goes
 * through the same Zod validation.
 */
import { JSON_SCHEMA, load } from 'js-yaml';
import type { GitProvider, RepoRef } from './providers/types';

export const MAX_CONFIG_BYTES = 1024 * 1024;
const MAX_DEPTH = 64;

export type ConfigFormat = 'json' | 'yaml';

export function formatOf(path: string): ConfigFormat {
  return /\.ya?ml$/i.test(path) ? 'yaml' : 'json';
}

export type ParsedConfigText = { ok: true; value: unknown } | { ok: false; error: string };

/** Parse JSON or YAML text into a plain value. Never throws. */
export function parseConfigText(raw: string, path: string): ParsedConfigText {
  if (new TextEncoder().encode(raw).length > MAX_CONFIG_BYTES) {
    return { ok: false, error: `${path} is larger than ${MAX_CONFIG_BYTES} bytes.` };
  }
  if (formatOf(path) === 'json') {
    try {
      return { ok: true, value: JSON.parse(raw) };
    } catch {
      return { ok: false, error: `${path} is not valid JSON.` };
    }
  }
  try {
    const value = load(raw, { schema: JSON_SCHEMA, maxAliases: 0, maxDepth: MAX_DEPTH, filename: path });
    return { ok: true, value };
  } catch (e) {
    const reason = e instanceof Error ? e.message.split('\n')[0] : 'parse error';
    return { ok: false, error: `${path} is not valid YAML (${reason}).` };
  }
}

/** `lumibase/intents.json` → its `.json`, `.yaml`, `.yml` variants. */
export function variantsOf(jsonPath: string): string[] {
  const stem = jsonPath.replace(/\.json$/, '');
  return [`${stem}.json`, `${stem}.yaml`, `${stem}.yml`];
}

export type ConfigFileRead =
  | { found: false }
  | { found: true; path: string; raw: string }
  | { found: true; path: string; error: string };

/** Fetch the one variant of a config file that exists at `ref`. */
export async function readConfigFile(
  provider: Pick<GitProvider, 'getFileContents'>,
  repo: RepoRef,
  jsonPath: string,
  ref?: string,
): Promise<ConfigFileRead> {
  const hits: { path: string; raw: string }[] = [];
  for (const path of variantsOf(jsonPath)) {
    const raw = await provider.getFileContents(repo, path, ref);
    if (raw !== null) hits.push({ path, raw });
  }
  if (hits.length === 0) return { found: false };
  if (hits.length > 1) {
    return {
      found: true,
      path: hits[0]!.path,
      error: `Found ${hits.map((h) => h.path).join(' and ')}; keep exactly one.`,
    };
  }
  return { found: true, ...hits[0]! };
}
