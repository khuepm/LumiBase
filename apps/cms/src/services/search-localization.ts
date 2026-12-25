/**
 * What per-language search needs to know about a collection (#1164 LM7):
 * which fields are translatable, and the site's enabled languages with their
 * fallback chains. Computed at write time and carried in the index job, so the
 * worker builds the document without a database.
 */

import type { Database } from '@lumibase/database';
import { isTranslatableField, resolveFallbackChain } from '@lumibase/contracts/schemas';
import { readLanguageRegistry } from './language-registry';
import { isBlocksField, readBlocksOptions } from './blocks';
import type { CompiledCollection, CompiledField } from './schema-service';
import type { SearchLocalization } from './search-document';

type GetCompiled = (name: string) => Promise<Pick<CompiledCollection, 'fields'> | null>;

/** Block templates reachable from `fields`, each with its translatable field names. */
async function translatableTemplates(fields: readonly CompiledField[], getCompiled: GetCompiled): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  const queue = fields.filter(isBlocksField).flatMap((f) => readBlocksOptions(f.options).allowedBlocks);
  while (queue.length > 0) {
    const name = queue.shift()!;
    if (name in out) continue;
    const template = await getCompiled(name);
    out[name] = (template?.fields ?? []).filter((f) => isTranslatableField(f)).map((f) => f.name);
    for (const f of template?.fields ?? []) {
      if (isBlocksField(f)) queue.push(...readBlocksOptions(f.options).allowedBlocks);
    }
  }
  return out;
}

/**
 * The localization of one collection, or `null` when it has no translatable
 * content (its documents then stay exactly as before).
 */
export async function searchLocalizationFor(
  db: Database,
  siteId: string,
  fields: readonly CompiledField[],
  getCompiled: GetCompiled,
): Promise<SearchLocalization | null> {
  // A field with `searchable: false` is left out of per-language search too, and
  // an encrypted field is not part of the search document at all.
  const searchable = fields.filter((f) => f.searchable !== false && !f.encrypted);
  const translatable = searchable.filter((f) => isTranslatableField(f)).map((f) => f.name);
  const blocks = searchable.filter(isBlocksField).map((f) => f.name);
  const templates = blocks.length > 0 ? await translatableTemplates(fields, getCompiled) : {};
  const blocksTranslate = Object.values(templates).some((names) => names.length > 0);
  if (translatable.length === 0 && !blocksTranslate) return null;
  const registry = await readLanguageRegistry(db, siteId);
  const enabled = new Set(registry.languages.filter((l) => l.enabled).map((l) => l.code));
  return {
    defaultLanguage: registry.defaultLanguage,
    languages: [...enabled].map((code) => ({
      code,
      chain: [code, ...resolveFallbackChain(registry, code).filter((c) => enabled.has(c))],
    })),
    fields: translatable,
    blocks,
    templates,
    plain: searchable.filter((f) => !isTranslatableField(f) && !isBlocksField(f)).map((f) => f.name),
  };
}
