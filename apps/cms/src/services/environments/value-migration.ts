/**
 * Value conversion for a promoted field type change (#853 gate GC, Req 7.5).
 *
 * SchemaService checks that a type change names a `migrationPlan` but does not
 * execute it (B213). A Schema_Promote does: inside the same origin
 * transaction as the field update, every origin item of the collection that
 * holds the field — including items created in the origin AFTER the fork —
 * has its value converted by the plan's `strategy`, and its `version` moves
 * (an `If-Match` taken before the promote then fails, as it should).
 *
 * Strategies:
 *   `cast`          convert to the new field type (below); same as the typed ones
 *   `cast-integer`  integers; numeric strings and integral numbers only
 *   `cast-float`    numbers; numeric strings and numbers
 *   `cast-string`   strings; numbers and booleans are stringified
 *   `cast-boolean`  booleans; true/false, 1/0, "true"/"false"/"1"/"0"/"yes"/"no"
 *   `keep`          leave stored values as they are (an explicit choice)
 *   `clear`         drop the value (`null`)
 * `null` stays `null`. A value that cannot be converted fails the whole
 * promote (422 `MIGRATION_FAILED`, nothing written) and names the items, so
 * nothing is half converted. Encrypted fields only accept `keep` / `clear`:
 * the stored value is ciphertext.
 */

import { and, eq, gt, sql } from 'drizzle-orm';
import { collections, items, type Database } from '@lumibase/database';

export const MIGRATION_STRATEGIES = ['cast', 'cast-integer', 'cast-float', 'cast-string', 'cast-boolean', 'keep', 'clear'] as const;
export type MigrationStrategy = (typeof MIGRATION_STRATEGIES)[number];

export function isMigrationStrategy(value: unknown): value is MigrationStrategy {
  return typeof value === 'string' && (MIGRATION_STRATEGIES as readonly string[]).includes(value);
}

const INTEGER_TYPES = new Set(['integer', 'bigInteger']);
const FLOAT_TYPES = new Set(['float', 'decimal']);
const STRING_TYPES = new Set(['string', 'text', 'uuid', 'hash', 'csv']);

/** The concrete cast a strategy means for a target type, or null when it has none. */
export function castFor(strategy: MigrationStrategy, targetType: string): 'integer' | 'float' | 'string' | 'boolean' | 'keep' | 'clear' | null {
  switch (strategy) {
    case 'keep':
      return 'keep';
    case 'clear':
      return 'clear';
    case 'cast-integer':
      return 'integer';
    case 'cast-float':
      return 'float';
    case 'cast-string':
      return 'string';
    case 'cast-boolean':
      return 'boolean';
    case 'cast':
      if (INTEGER_TYPES.has(targetType)) return 'integer';
      if (FLOAT_TYPES.has(targetType)) return 'float';
      if (STRING_TYPES.has(targetType)) return 'string';
      if (targetType === 'boolean') return 'boolean';
      return null;
  }
}

const NO = Symbol('unconvertible');

/** Convert one value; returns {@link NO} when it cannot be. */
export function convertValue(value: unknown, cast: NonNullable<ReturnType<typeof castFor>>): unknown {
  if (value === null || value === undefined) return null;
  switch (cast) {
    case 'keep':
      return value;
    case 'clear':
      return null;
    case 'integer': {
      const n = typeof value === 'number' ? value : typeof value === 'string' && /^\s*[-+]?\d+\s*$/.test(value) ? Number(value) : NaN;
      return Number.isSafeInteger(n) ? n : NO;
    }
    case 'float': {
      const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
      return Number.isFinite(n) ? n : NO;
    }
    case 'string':
      return typeof value === 'string' ? value : typeof value === 'number' || typeof value === 'boolean' ? String(value) : NO;
    case 'boolean': {
      if (typeof value === 'boolean') return value;
      if (value === 1 || value === 0) return value === 1;
      if (typeof value === 'string') {
        const v = value.trim().toLowerCase();
        if (['true', '1', 'yes'].includes(v)) return true;
        if (['false', '0', 'no'].includes(v)) return false;
      }
      return NO;
    }
  }
}

export class ValueMigrationError extends Error {
  constructor(
    readonly field: string,
    readonly itemIds: string[],
  ) {
    super(`${itemIds.length} value(s) of "${field}" cannot be converted (${itemIds.slice(0, 5).join(', ')}${itemIds.length > 5 ? ', …' : ''}).`);
  }
}

const BATCH = 500;

/**
 * Convert `field` in every live and deleted origin item of `collection`
 * (deleted ones too: a restore must not bring back an old-typed value).
 * Runs on the caller's transaction; throws {@link ValueMigrationError} before
 * writing anything when a value does not convert.
 */
export async function migrateFieldValues(
  tx: Database,
  siteId: string,
  collection: string,
  field: string,
  cast: NonNullable<ReturnType<typeof castFor>>,
): Promise<number> {
  if (cast === 'keep') return 0;
  const [coll] = await tx.select({ id: collections.id }).from(collections).where(and(eq(collections.siteId, siteId), eq(collections.name, collection))).limit(1);
  if (!coll) return 0;
  const pending: Array<{ id: string; value: unknown }> = [];
  const failed: string[] = [];
  let after = '';
  for (;;) {
    const rows = await tx
      .select({ id: items.id, value: sql<unknown>`${items.data} -> ${field}::text` })
      .from(items)
      .where(and(eq(items.siteId, siteId), eq(items.collectionId, coll.id), sql`${items.data} ? ${field}::text`, gt(items.id, after)))
      .orderBy(items.id)
      .limit(BATCH);
    for (const r of rows) {
      const next = convertValue(r.value, cast);
      if (next === NO) failed.push(r.id);
      else if (JSON.stringify(next) !== JSON.stringify(r.value)) pending.push({ id: r.id, value: next });
    }
    if (rows.length < BATCH) break;
    after = rows[rows.length - 1]!.id;
  }
  if (failed.length > 0) throw new ValueMigrationError(field, failed);
  for (const p of pending) {
    await tx
      .update(items)
      .set({
        data: sql`jsonb_set(${items.data}, ARRAY[${field}::text], ${JSON.stringify(p.value)}::jsonb, true)`,
        version: sql`${items.version} + 1`,
      })
      .where(and(eq(items.siteId, siteId), eq(items.collectionId, coll.id), eq(items.id, p.id)));
  }
  return pending.length;
}
