import type { FieldResource, ItemFilter, ItemFilterOp } from '@lumibase/sdk';
import { readOptions } from './interfaces/types';

/**
 * Type-aware filters and list search (epic #1256, TB05).
 *
 * Each field gets operators and an input that fit its type; a value is sent
 * as the JSON type the API's cast expects (a number for a number field, a
 * boolean for a boolean). Kept free of React so the rules are unit-tested.
 */

export type FilterKind = 'text' | 'number' | 'boolean' | 'date' | 'datetime' | 'choice';

export interface FilterChoice {
  value: string;
  label: string;
}

/** A field as the filter builder offers it (schema field or system column). */
export interface FilterFieldOption {
  name: string;
  label: string;
  kind: FilterKind;
  choices?: FilterChoice[];
}

const NUMBER_TYPES = new Set(['integer', 'biginteger', 'decimal', 'float', 'double', 'number', 'numeric']);
const DATETIME_TYPES = new Set(['datetime', 'timestamp']);
/** Types a filter cannot meaningfully compare (or that hold no value). */
const UNFILTERABLE_TYPES = new Set(['json', 'alias', 'blocks', 'geopoint', 'geometry']);

export const OPS_BY_KIND: Record<FilterKind, ItemFilterOp[]> = {
  text: ['_contains', '_eq', '_neq', '_starts_with', '_ends_with', '_in', '_nin', '_null', '_nnull'],
  number: ['_eq', '_neq', '_gt', '_gte', '_lt', '_lte', '_in', '_nin', '_null', '_nnull'],
  boolean: ['_eq', '_null', '_nnull'],
  date: ['_eq', '_gt', '_gte', '_lt', '_lte', '_null', '_nnull'],
  datetime: ['_gt', '_gte', '_lt', '_lte', '_null', '_nnull'],
  choice: ['_eq', '_neq', '_in', '_nin', '_null', '_nnull'],
};

/** A field can be filtered: it holds a comparable value and is not encrypted (ciphertext). */
export function isFilterableField(field: Pick<FieldResource, 'type' | 'encrypted'>): boolean {
  if (field.encrypted) return false;
  return !UNFILTERABLE_TYPES.has(field.type.toLowerCase());
}

function choicesOf(field: FieldResource): FilterChoice[] | undefined {
  const choices = readOptions<{ choices?: Array<{ value?: unknown; text?: unknown }> }>(field).choices;
  if (!Array.isArray(choices)) return undefined;
  const out = choices
    .filter((c) => c && (typeof c.value === 'string' || typeof c.value === 'number'))
    .map((c) => ({ value: String(c.value), label: typeof c.text === 'string' && c.text ? c.text : String(c.value) }));
  return out.length > 0 ? out : undefined;
}

export function filterKindOf(field: FieldResource): { kind: FilterKind; choices?: FilterChoice[] } {
  const t = field.type.toLowerCase();
  if (NUMBER_TYPES.has(t)) return { kind: 'number' };
  if (t === 'boolean') return { kind: 'boolean' };
  if (t === 'date') return { kind: 'date' };
  if (DATETIME_TYPES.has(t)) return { kind: 'datetime' };
  const choices = choicesOf(field);
  if (choices) return { kind: 'choice', choices };
  return { kind: 'text' };
}

/** System columns, as filters see them. `status` is the publication status. */
export function systemFilterFields(statusLabel: string): FilterFieldOption[] {
  return [
    { name: 'id', label: 'id', kind: 'text' },
    {
      name: 'status',
      label: statusLabel,
      kind: 'choice',
      choices: ['draft', 'published', 'archived'].map((v) => ({ value: v, label: v })),
    },
    { name: 'created_at', label: 'created', kind: 'datetime' },
    { name: 'updated_at', label: 'updated', kind: 'datetime' },
  ];
}

/**
 * Options for the builder: the system columns, then every readable field that
 * can be filtered. A field named like a system column is left out: the API
 * resolves that key to the system column.
 */
export function filterFieldOptions(readableFields: FieldResource[], statusLabel: string): FilterFieldOption[] {
  const system = systemFilterFields(statusLabel);
  const taken = new Set(system.map((s) => s.name));
  return [
    ...system,
    ...readableFields
      .filter((f) => isFilterableField(f) && !taken.has(f.name))
      .map((f) => ({ name: f.name, label: f.label || f.name, ...filterKindOf(f) })),
  ];
}

/** Operator to keep when a row's field changes: the same one if it fits, else the kind's first. */
export function opFor(kind: FilterKind, current: ItemFilterOp): ItemFilterOp {
  return OPS_BY_KIND[kind].includes(current) ? current : OPS_BY_KIND[kind][0]!;
}

function scalar(kind: FilterKind, raw: string): unknown {
  const v = raw.trim();
  if (kind === 'number') {
    const n = Number(v);
    return v !== '' && Number.isFinite(n) ? n : undefined;
  }
  if (kind === 'boolean') return v === 'true' ? true : v === 'false' ? false : undefined;
  return v === '' ? undefined : raw;
}

/**
 * Value to send for one row, or `undefined` when the row is incomplete (an
 * empty input or a number that does not parse) — such a row filters nothing.
 */
export function compileValue(kind: FilterKind, op: ItemFilterOp, raw: string): unknown {
  if (op === '_null' || op === '_nnull') return true;
  if (op === '_in' || op === '_nin') {
    const parts = raw.split(',').map((s) => s.trim()).filter(Boolean).map((p) => scalar(kind, p));
    if (parts.length === 0 || parts.some((p) => p === undefined)) return undefined;
    return parts;
  }
  return scalar(kind, raw);
}

// ── Search ───────────────────────────────────────────────────────────────────

/** Fields one search may look in (each is one `_contains` clause). */
export const MAX_SEARCH_FIELDS = 20;
const SEARCH_TYPES = new Set(['string', 'text', 'richtext', 'uuid', 'slug', 'email', 'url', 'csv']);

/**
 * Fields the list search looks in: readable, unencrypted text fields (in
 * schema order), at most {@link MAX_SEARCH_FIELDS}. Select fields count when
 * their value is text.
 */
export function searchableFields(readableFields: ReadonlyArray<Pick<FieldResource, 'name' | 'type' | 'encrypted'>>): string[] {
  return readableFields
    .filter((f) => !f.encrypted && SEARCH_TYPES.has(f.type.toLowerCase()))
    .map((f) => f.name)
    .slice(0, MAX_SEARCH_FIELDS);
}

/**
 * The search box as a filter: any searchable field contains the text, or the
 * id starts with it. It is ANDed with the builder's filters by the caller, so
 * search, filters, sort, paging and the exact total all come from the one
 * list query — and the API's readable-field guard sees every field it names.
 */
export function searchFilter(text: string, fields: readonly string[]): ItemFilter | undefined {
  const q = text.trim();
  if (!q) return undefined;
  const clauses: ItemFilter[] = [
    { id: { _starts_with: q } } as ItemFilter,
    ...fields.map((name) => ({ [name]: { _contains: q } }) as ItemFilter),
  ];
  return { _or: clauses };
}

/** AND of the parts that are set (`undefined` when none is). */
export function andFilters(...parts: Array<ItemFilter | undefined>): ItemFilter | undefined {
  const set = parts.filter((p): p is ItemFilter => p !== undefined && Object.keys(p).length > 0);
  if (set.length === 0) return undefined;
  if (set.length === 1) return set[0];
  return { _and: set };
}

/**
 * Drops every condition on a field key `usable` refuses, walking `_and`/`_or`
 * (`undefined` when nothing is left). A saved view that filters through a
 * relation the user can no longer read then opens without that condition
 * (AC10), instead of the API refusing the whole list.
 */
export function pruneFilter(filter: ItemFilter | undefined, usable: (key: string) => boolean): ItemFilter | undefined {
  if (!filter) return undefined;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(filter)) {
    if (key === '_and' || key === '_or') {
      if (!Array.isArray(value)) continue;
      const parts = value
        .map((p) => (p && typeof p === 'object' ? pruneFilter(p as ItemFilter, usable) : undefined))
        .filter((p): p is ItemFilter => p !== undefined);
      // An `_or` that lost a branch would match more than it did: drop it whole.
      if (key === '_or' && parts.length !== value.length) continue;
      if (parts.length > 0) out[key] = parts;
    } else if (key.startsWith('_') || usable(key)) {
      out[key] = value;
    }
  }
  return Object.keys(out).length > 0 ? (out as ItemFilter) : undefined;
}

// ── Filter → column (decision 3) ─────────────────────────────────────────────

export interface FilterColumnState {
  columns: string[];
  /** Columns a filter added that the user has not kept by editing the columns. */
  added: string[];
}

/**
 * Adding a filter on a field that is not shown adds its column; removing the
 * last filter on it removes the column again — only when the filter added it
 * and the user has not kept it. `canShow` says whether a key is a column the
 * table can show (readable field or system column).
 */
export function syncFilterColumns(
  state: FilterColumnState,
  before: readonly string[],
  after: readonly string[],
  canShow: (key: string) => boolean,
): FilterColumnState {
  const nowFiltered = new Set(after);
  let columns = [...state.columns];
  let added = state.added.filter((k) => columns.includes(k));
  for (const key of new Set(after)) {
    if (before.includes(key) || columns.includes(key) || !canShow(key)) continue;
    columns = [...columns, key];
    added = [...added, key];
  }
  for (const key of new Set(before)) {
    if (nowFiltered.has(key) || !added.includes(key)) continue;
    columns = columns.filter((c) => c !== key);
    added = added.filter((a) => a !== key);
  }
  return { columns, added };
}
