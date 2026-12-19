import { and, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import { collections, items, relations, type Database } from '@lumibase/database';
import type { CompiledField } from './schema-service';
import { isEmptyTranslation, isTranslatableField } from '@lumibase/contracts/schemas';

/**
 * Write-time data integrity for JSONB collections (B240–B242, epic #900).
 *
 * Collections store their values in `items.data` (jsonb), so the field
 * metadata a schema declares — `unique`, `defaultValue`, an m2o relation — had
 * no database constraint behind it: duplicates were accepted, a dangling or
 * cross-site reference was stored, and an API create left a defaulted field
 * empty. These helpers enforce the three rules in ItemService on every write
 * path (REST, MCP, flows, imports, template seeds), not only in the Studio form.
 *
 * - Defaults are literal JSON (the Studio inspector stores JSON) and are applied
 *   on CREATE only, to keys the payload does not send at all. An explicit
 *   `null` is kept: it is a value.
 * - Unique and reference checks run INSIDE the write transaction. Unique values
 *   take a transaction-scoped advisory lock per (site, collection, field,
 *   value), so two concurrent writers of the same value serialise and the
 *   second sees the first's committed row. A referenced item is read
 *   `FOR SHARE`, so it cannot be deleted (soft or hard) before the referencing
 *   write commits.
 * - Encrypted fields are skipped by the unique check: their stored ciphertext
 *   differs for equal plaintexts, so equality cannot be decided in the database.
 */

export class ItemIntegrityError extends Error {
  constructor(
    readonly code: 'RECORD_NOT_UNIQUE' | 'INVALID_FOREIGN_KEY',
    message: string,
    readonly status: 400 | 409,
    readonly field: string,
    /** Language of the clashing value, for a translatable field (#1164). */
    readonly locale?: string,
  ) {
    super(message);
    this.name = 'ItemIntegrityError';
  }
}

type Tx = Pick<Database, 'select' | 'execute'>;

const NO_DATA_SPECIALS = new Set(['alias', 'no-data', 'o2m', 'm2m', 'm2a', 'group']);

/** A field that stores a value in `items.data` (not an alias/group/relational view). */
function storesData(field: CompiledField): boolean {
  if (field.type === 'alias') return false;
  return !(field.special ?? []).some((s) => typeof s === 'string' && NO_DATA_SPECIALS.has(s));
}

/**
 * B242 — fills every absent key that has a `defaultValue`. Pure: returns a new
 * object; the default is deep-copied so one stored default is never shared.
 */
export function applyFieldDefaults(fields: readonly CompiledField[], data: Record<string, unknown>): Record<string, unknown> {
  let out: Record<string, unknown> | null = null;
  for (const field of fields) {
    if (!storesData(field)) continue;
    if (field.defaultValue === null || field.defaultValue === undefined) continue;
    if (Object.prototype.hasOwnProperty.call(data, field.name)) continue;
    out ??= { ...data };
    out[field.name] = structuredClone(field.defaultValue);
  }
  return out ?? data;
}

/** Stable text of a value for lock keys and messages. */
function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  return `{${Object.keys(value as object).sort().map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`).join(',')}}`;
}

export interface IntegrityScope {
  siteId: string;
  collectionId: string;
  collectionName: string;
  fields: readonly CompiledField[];
}

/** Unique fields that apply to this write: declared unique, stored, not encrypted, with a value. */
interface UniqueCandidate {
  field: string;
  value: unknown;
  /** Set for a translatable field: the value is unique among the values of this language. */
  locale?: string;
}

function uniqueCandidates(scope: IntegrityScope, data: Record<string, unknown>): UniqueCandidate[] {
  const out: UniqueCandidate[] = [];
  for (const field of scope.fields) {
    if (!field.unique || !storesData(field) || (field as { encrypted?: boolean }).encrypted) continue;
    if (!Object.prototype.hasOwnProperty.call(data, field.name)) continue;
    const value = data[field.name];
    if (value === null || value === undefined) continue;
    if (isTranslatableField(field)) {
      // Unique per language (ADR-1164): `/en/about` and `/vi/about` may share a slug.
      if (typeof value !== 'object' || Array.isArray(value)) continue;
      for (const [locale, one] of Object.entries(value as Record<string, unknown>)) {
        if (!isEmptyTranslation(one)) out.push({ field: field.name, value: one, locale });
      }
      continue;
    }
    out.push({ field: field.name, value });
  }
  return out;
}

function notUnique(scope: IntegrityScope, check: UniqueCandidate): ItemIntegrityError {
  const where = check.locale ? `${check.field}.${check.locale}` : check.field;
  const suffix = check.locale ? ` for language "${check.locale}"` : '';
  return new ItemIntegrityError(
    'RECORD_NOT_UNIQUE',
    `${where}: value must be unique in "${scope.collectionName}"${suffix}.`,
    409,
    check.field,
    check.locale,
  );
}

/**
 * B240 — refuses a value of a `unique` field that another live item of the
 * same site and collection already holds. Rows in `entries` are checked
 * against each other too (bulk create). Call inside the write transaction,
 * after the rows are written and before commit; `entries` ids are excluded.
 * Under READ COMMITTED the lookup runs after the lock is granted, so it sees
 * a concurrent writer's row as soon as that writer committed.
 */
export async function assertUniqueValues(
  tx: Tx,
  scope: IntegrityScope,
  entries: ReadonlyArray<{ id: string; data: Record<string, unknown> }>,
): Promise<void> {
  const checks = entries.flatMap((entry) => uniqueCandidates(scope, entry.data).map((c) => ({ ...c, id: entry.id })));
  if (checks.length === 0) return;

  // Inside the batch first: two new rows with the same value.
  const seen = new Map<string, string>();
  for (const check of checks) {
    const key = `${check.field}\u0000${check.locale ?? ''}\u0000${canonical(check.value)}`;
    const other = seen.get(key);
    if (other !== undefined && other !== check.id) throw notUnique(scope, check);
    seen.set(key, check.id);
  }

  // Lock every (field, value) in a stable order (no lock-order deadlocks), then look.
  const keys = [...new Set(checks.map((c) => `item-unique:${scope.siteId}:${scope.collectionId}:${c.field}:${c.locale ?? ''}:${canonical(c.value)}`))].sort();
  for (const key of keys) {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
  }
  const ids = entries.map((e) => e.id);
  for (const check of checks) {
    const [hit] = await tx
      .select({ id: items.id })
      .from(items)
      .where(and(
        eq(items.siteId, scope.siteId),
        eq(items.collectionId, scope.collectionId),
        isNull(items.deletedAt),
        ids.length === 1 ? ne(items.id, ids[0]!) : sql`${items.id} NOT IN (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})`,
        check.locale === undefined
          ? sql`${items.data} -> ${check.field} = ${JSON.stringify(check.value)}::jsonb`
          : sql`${items.data} -> ${check.field} -> ${check.locale} = ${JSON.stringify(check.value)}::jsonb`,
      ))
      .limit(1);
    if (hit) throw notUnique(scope, check);
  }
}

/**
 * B241 — every m2o value written must name a live item of the related
 * collection IN THE SAME SITE. Relations to a collection that is not a user
 * collection of this site (system tables such as users or files, or an
 * external collection) are not checked here. Call inside the write
 * transaction; the targets stay locked (`FOR SHARE`) until it ends.
 */
export async function assertManyToOneTargets(
  tx: Tx,
  scope: IntegrityScope,
  entries: ReadonlyArray<{ id: string; data: Record<string, unknown> }>,
): Promise<void> {
  const rels = await tx
    .select({ manyField: relations.manyField, oneCollection: relations.oneCollection, type: relations.type })
    .from(relations)
    .where(and(eq(relations.siteId, scope.siteId), eq(relations.manyCollection, scope.collectionName)));
  // Both an m2o and the many side of an o2m keep the foreign key in
  // `manyCollection.manyField`, pointing at `oneCollection`.
  const m2o = rels.filter((r) => ['m2o', 'o2m'].includes(r.type ?? 'm2o') && r.manyField && r.oneCollection);
  if (m2o.length === 0) return;

  const targets = new Map<string, { collection: string; field: string; ids: Set<string> }>();
  for (const rel of m2o) {
    for (const entry of entries) {
      if (!Object.prototype.hasOwnProperty.call(entry.data, rel.manyField)) continue;
      const raw = entry.data[rel.manyField];
      if (raw === null || raw === undefined || raw === '') continue;
      const id = typeof raw === 'object' && raw !== null && 'id' in raw ? (raw as { id: unknown }).id : raw;
      if (typeof id !== 'string' && typeof id !== 'number') {
        throw new ItemIntegrityError('INVALID_FOREIGN_KEY', `${rel.manyField}: must be the id of an item in "${rel.oneCollection}".`, 400, rel.manyField);
      }
      const key = `${rel.oneCollection}\u0000${rel.manyField}`;
      const bucket = targets.get(key) ?? { collection: rel.oneCollection, field: rel.manyField, ids: new Set<string>() };
      bucket.ids.add(String(id));
      targets.set(key, bucket);
    }
  }
  if (targets.size === 0) return;

  const names = [...new Set([...targets.values()].map((t) => t.collection))];
  const known = await tx
    .select({ id: collections.id, name: collections.name })
    .from(collections)
    .where(and(eq(collections.siteId, scope.siteId), inArray(collections.name, names)));
  const collectionIds = new Map(known.map((c) => [c.name, c.id]));

  for (const target of targets.values()) {
    const collectionId = collectionIds.get(target.collection);
    if (!collectionId) continue; // not an item collection of this site (system/external target)
    const wanted = [...target.ids];
    const found = await tx.execute(sql`
      SELECT ${items.id} AS id FROM ${items}
      WHERE ${items.siteId} = ${scope.siteId}
        AND ${items.collectionId} = ${collectionId}
        AND ${items.deletedAt} IS NULL
        AND ${items.id} IN (${sql.join(wanted.map((id) => sql`${id}`), sql`, `)})
      FOR SHARE`);
    const rows = (Array.isArray(found) ? found : (found as { rows?: unknown[] }).rows ?? []) as Array<{ id: string }>;
    const present = new Set(rows.map((r) => r.id));
    const missing = wanted.find((id) => !present.has(id));
    if (missing !== undefined) {
      throw new ItemIntegrityError(
        'INVALID_FOREIGN_KEY',
        `${target.field}: no item "${missing}" in "${target.collection}".`,
        400,
        target.field,
      );
    }
  }
}
