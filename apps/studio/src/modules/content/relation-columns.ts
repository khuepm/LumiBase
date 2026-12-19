import type { DeepRelationParams, RelationResource } from '@lumibase/sdk';

/**
 * Relation columns of the collection table (epic #1256, TB06).
 *
 * A column key `author.name` shows the related item's `name` through the
 * relation whose user-facing field is `author`. The data comes with the list
 * request (`deep[alias]`), so a page of rows costs one request whatever the
 * number of related items. One relation level only.
 */

export interface RelationSource {
  /** The field the user picks through: the m2o foreign-key field, or the to-many alias. */
  base: string;
  /** Key the API writes the expanded item(s) under in `row.data`. */
  alias: string;
  /** Collection the related items come from. */
  related: string;
  /** One-to-many / many-to-many: a list of related items. */
  many: boolean;
}

/** Most related items read per row for a to-many column (one more than counted exactly). */
export const TO_MANY_LIMIT = 26;
/** Related items named in a to-many cell; the rest is a count. */
export const TO_MANY_SHOWN = 3;

/**
 * Where the API puts an expanded relation — the same rule as the CMS's
 * `relationAlias()` (item-service.ts), which a test keeps in step.
 */
export function relationAlias(rel: Pick<RelationResource, 'aliasField' | 'manyField' | 'manyCollection' | 'oneCollection' | 'type'>): string {
  if (rel.aliasField) return rel.aliasField;
  if (rel.type === 'o2m') return rel.manyCollection ?? rel.manyField;
  if (rel.type === 'm2m') return rel.oneCollection;
  return rel.manyField.endsWith('_id') ? rel.manyField.slice(0, -3) : rel.oneCollection;
}

/** The relations a table of `collection` can show columns through (m2a is left out). */
export function relationSources(collection: string, relations: readonly RelationResource[]): RelationSource[] {
  const out: RelationSource[] = [];
  const seen = new Set<string>();
  for (const rel of relations) {
    const type = rel.type;
    let source: RelationSource | null = null;
    if (type === 'm2o' && rel.manyCollection === collection) {
      source = { base: rel.manyField, alias: relationAlias(rel), related: rel.oneCollection, many: false };
    } else if (type === 'o2m' && rel.oneCollection === collection) {
      const alias = relationAlias(rel);
      source = { base: alias, alias, related: rel.manyCollection, many: true };
    } else if (type === 'm2m' && rel.manyCollection === collection && rel.junctionCollection) {
      const alias = relationAlias(rel);
      source = { base: alias, alias, related: rel.oneCollection, many: true };
    }
    if (source && !seen.has(source.base)) {
      seen.add(source.base);
      out.push(source);
    }
  }
  return out;
}

/** `author.name` → `{ base: 'author', field: 'name' }`; a plain key → null. */
export function splitRelationKey(key: string): { base: string; field: string } | null {
  const dot = key.indexOf('.');
  if (dot <= 0 || dot === key.length - 1) return null;
  return { base: key.slice(0, dot), field: key.slice(dot + 1) };
}

/**
 * `deep` for the list request: every relation column shown, plus the
 * display field of each shown m2o field (`m2oDisplays`: base → field), so
 * its cell needs no request of its own. The related `id` is always read.
 */
export function relationDeep(
  columns: readonly string[],
  sources: readonly RelationSource[],
  m2oDisplays: ReadonlyMap<string, string> = new Map(),
): Record<string, DeepRelationParams> | undefined {
  const byBase = new Map(sources.map((s) => [s.base, s]));
  const fields = new Map<string, Set<string>>();
  const add = (source: RelationSource, field: string) => {
    const set = fields.get(source.alias) ?? new Set(['id']);
    set.add(field);
    fields.set(source.alias, set);
  };
  for (const key of columns) {
    const rel = splitRelationKey(key);
    if (rel) {
      const source = byBase.get(rel.base);
      if (source) add(source, rel.field);
      continue;
    }
    const display = m2oDisplays.get(key);
    const source = byBase.get(key);
    if (display && source && !source.many) add(source, display);
  }
  if (fields.size === 0) return undefined;
  const deep: Record<string, DeepRelationParams> = {};
  for (const source of sources) {
    const set = fields.get(source.alias);
    if (!set) continue;
    deep[source.alias] = { fields: [...set].sort(), ...(source.many ? { limit: TO_MANY_LIMIT } : {}) };
  }
  return deep;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** The expanded m2o item of a row, or undefined when the row has none (or it was not expanded). */
export function expandedOne(data: Record<string, unknown> | null | undefined, source: RelationSource): Record<string, unknown> | undefined {
  const value = data?.[source.alias];
  return isRecord(value) ? value : undefined;
}

/** The expanded to-many items of a row (an empty list when there are none). */
export function expandedMany(data: Record<string, unknown> | null | undefined, source: RelationSource): Record<string, unknown>[] {
  const value = data?.[source.alias];
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

/** "3" for an exact count, "25+" once the read limit was reached. */
export function toManyCount(n: number): string {
  return n >= TO_MANY_LIMIT ? `${TO_MANY_LIMIT - 1}+` : String(n);
}
