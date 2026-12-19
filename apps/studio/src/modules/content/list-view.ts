import type { FieldResource } from '@lumibase/sdk';
import type { FilterCondition } from './filter-builder';

/**
 * Saved list views (epic #1256, TB01/TB02): the pure half of the collection
 * table's view state — what a preset or bookmark stores, how it is read back,
 * and how a header click moves the sort. Kept free of React so every rule here
 * is unit-tested without rendering the list.
 */

export interface SortState {
  field: string;
  dir: 'asc' | 'desc';
}

/** Sort of a collection nobody has sorted yet. */
export function defaultSort(manualSort: boolean): SortState {
  return manualSort ? { field: 'sort', dir: 'asc' } : { field: 'updated_at', dir: 'desc' };
}

/** Columns the API sorts and filters on that are not schema fields. */
export const SYSTEM_SORT_FIELDS = ['id', 'status', 'sort', 'created_at', 'updated_at'] as const;

const UNSORTABLE_TYPES = new Set(['json', 'alias', 'blocks', 'richtext', 'geopoint', 'geometry']);

/**
 * Whether a header offers sorting. Types with no meaningful order are left
 * out, and so is an encrypted field: its stored value is ciphertext, so the
 * order would be noise. A field named `status` is shadowed by the system
 * column (the API resolves that key to it).
 */
export function isSortableField(field: Pick<FieldResource, 'name' | 'type' | 'encrypted'>): boolean {
  if (field.encrypted) return false;
  if (field.name === 'status') return false;
  return !UNSORTABLE_TYPES.has(field.type.toLowerCase());
}

/**
 * Header click: ascending → descending → the collection's default order.
 * Clicking the default column itself just flips it, so the cycle never gets
 * stuck on a state that looks identical to the previous one.
 */
export function nextSort(prev: SortState, field: string, fallback: SortState): SortState {
  if (prev.field !== field) return { field, dir: 'asc' };
  if (prev.dir === 'asc') return { field, dir: 'desc' };
  return fallback.field === field ? { field, dir: 'asc' } : fallback;
}

/** `aria-sort` of a header (`undefined` for a header that cannot sort). */
export function ariaSort(sort: SortState, field: string): 'ascending' | 'descending' | 'none' {
  if (sort.field !== field) return 'none';
  return sort.dir === 'asc' ? 'ascending' : 'descending';
}

// ── Filter payload ⇄ builder rows ────────────────────────────────────────────

const ROW_OPS = new Set([
  '_eq', '_neq', '_contains', '_starts_with', '_ends_with',
  '_in', '_nin', '_gt', '_gte', '_lt', '_lte', '_null', '_nnull',
]);

function scalarText(v: unknown): string | null {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return null;
}

function clauseToRows(clause: unknown): FilterCondition[] | null {
  if (!clause || typeof clause !== 'object' || Array.isArray(clause)) return null;
  const rows: FilterCondition[] = [];
  for (const [field, ops] of Object.entries(clause as Record<string, unknown>)) {
    if (field.startsWith('_')) return null; // nested _and / _or / _not
    if (!ops || typeof ops !== 'object' || Array.isArray(ops)) return null;
    for (const [op, raw] of Object.entries(ops as Record<string, unknown>)) {
      if (!ROW_OPS.has(op)) return null;
      let value: string | null;
      if (op === '_null' || op === '_nnull') {
        if (raw !== true) return null;
        value = '';
      } else if (op === '_in' || op === '_nin') {
        if (!Array.isArray(raw)) return null;
        const parts = raw.map(scalarText);
        // A comma inside a value cannot survive the builder's comma-split.
        if (parts.some((p) => p === null || p.includes(','))) return null;
        value = parts.join(', ');
      } else {
        value = scalarText(raw);
      }
      if (value === null) return null;
      rows.push({ field, op: op as FilterCondition['op'], value });
    }
  }
  return rows;
}

/**
 * Read a saved filter payload back into filter-builder rows — the inverse of
 * `compileFilter`. Returns `null` when the payload uses something the builder
 * cannot show (`_or`, nesting, JSON operators): the caller then leaves the
 * builder empty rather than showing — and later saving — half a filter.
 */
export function filterToConditions(filter: unknown): FilterCondition[] | null {
  if (filter === undefined || filter === null) return [];
  if (typeof filter !== 'object' || Array.isArray(filter)) return null;
  const keys = Object.keys(filter as object);
  if (keys.length === 0) return [];
  if (keys.length === 1 && keys[0] === '_and') {
    const list = (filter as { _and: unknown })._and;
    if (!Array.isArray(list)) return null;
    const rows: FilterCondition[] = [];
    for (const clause of list) {
      const part = clauseToRows(clause);
      if (!part) return null;
      rows.push(...part);
    }
    return rows;
  }
  return clauseToRows(filter);
}

// ── Column layout (`presets.layout_options`) ─────────────────────────────────

/**
 * Column layout of the table, stored under `layoutOptions.table`. Versioned so
 * a later shape can be told apart; a preset without it (every preset written
 * before this epic) means "default columns".
 *
 * `columns` is the ordered list of column keys: a field name, a system column
 * (`id`, `status`, `updated_at`, …) or — once relation columns land — a
 * one-level path such as `author.name`.
 */
export interface TableLayoutV1 {
  version: 1;
  columns: string[];
}

const COLUMN_KEY = /^(field:)?[A-Za-z0-9_]{1,64}(\.[A-Za-z0-9_]{1,64})?$/;
const MAX_COLUMNS = 60;

/** Read a table layout from stored `layoutOptions`; anything malformed → null. */
export function readTableLayout(layoutOptions: unknown): TableLayoutV1 | null {
  if (!layoutOptions || typeof layoutOptions !== 'object') return null;
  const table = (layoutOptions as { table?: unknown }).table;
  if (!table || typeof table !== 'object') return null;
  const t = table as { version?: unknown; columns?: unknown };
  if (t.version !== 1 || !Array.isArray(t.columns)) return null;
  const columns = [...new Set(t.columns.filter((c): c is string => typeof c === 'string' && COLUMN_KEY.test(c)))];
  return { version: 1, columns: columns.slice(0, MAX_COLUMNS) };
}

/**
 * `layoutOptions` to store for a layout. Other keys already in the stored
 * options (other layouts, newer versions' extras) are carried over untouched;
 * `null` removes the table layout (back to default columns).
 */
export function writeTableLayout(
  existing: Record<string, unknown> | null | undefined,
  layout: TableLayoutV1 | null,
): Record<string, unknown> {
  const { table: _dropped, ...rest } = existing ?? {};
  return layout ? { ...rest, table: { version: 1, columns: layout.columns } } : rest;
}

// ── Applying a saved view ────────────────────────────────────────────────────

export interface SavedViewInput {
  layoutQuery?: unknown;
  layoutOptions?: unknown;
  filter?: unknown;
}

export interface AppliedView {
  /** `null`: the view names no usable sort — keep the collection default. */
  sort: SortState | null;
  filters: FilterCondition[];
  layout: TableLayoutV1 | null;
  /** The saved filter could not be shown in the builder and was not applied. */
  filterUnsupported: boolean;
}

/**
 * Turn a stored preset into the state the list applies. `usable` says whether
 * a field may be used (exists and is readable); a sort, filter row or column
 * on a field that is gone or no longer readable is dropped, so an old view
 * still opens (AC10). Pass `null` while the field list is unknown to keep
 * everything.
 */
export function resolveSavedView(view: SavedViewInput, usable: ((field: string) => boolean) | null): AppliedView {
  const ok = (key: string) => usable === null || usable(columnFieldName(key).split('.')[0]!);

  const rawSort = (view.layoutQuery as { sort?: Partial<SortState> } | null | undefined)?.sort;
  const sort: SortState | null =
    rawSort && typeof rawSort.field === 'string' && rawSort.field.length > 0 && ok(rawSort.field)
      ? { field: rawSort.field, dir: rawSort.dir === 'asc' ? 'asc' : 'desc' }
      : null;

  const rows = filterToConditions(view.filter);
  const layout = readTableLayout(view.layoutOptions);

  return {
    sort,
    filters: (rows ?? []).filter((r) => ok(r.field)),
    // A relation column (`author.name`) is checked when the table knows the
    // relation and the related fields (`effectiveColumns`); here only plain keys.
    layout: layout ? { version: 1, columns: layout.columns.filter((c) => c.includes('.') || ok(c)) } : null,
    filterUnsupported: rows === null,
  };
}

/** `usable` predicate for {@link resolveSavedView} from the readable fields. */
export function usableFieldCheck(readableFieldNames: Iterable<string>): (field: string) => boolean {
  const known = new Set<string>([...SYSTEM_SORT_FIELDS, 'user_created', 'user_updated', ...readableFieldNames]);
  return (field) => known.has(field);
}

// ── Columns (TB04) ───────────────────────────────────────────────────────────

/** System columns the table can show besides schema fields. */
export const SYSTEM_COLUMNS = ['id', 'status', 'created_at', 'updated_at'] as const;

/**
 * The row's link to its item lives in the `id` cell, so that column can be
 * moved but never hidden.
 */
export const PINNED_COLUMN = 'id';

/** Fields shown by default (before anyone picks columns). */
const DEFAULT_FIELD_COLUMNS = 5;

const SHADOW_PREFIX = 'field:';

/**
 * Column key of a schema field. A field whose name is also a system column
 * (a field called `status`) is keyed `field:<name>`, so both columns can be
 * shown side by side.
 */
export function fieldColumnKey(name: string): string {
  return (SYSTEM_COLUMNS as readonly string[]).includes(name) ? `${SHADOW_PREFIX}${name}` : name;
}

/** Field name (or one-level path) a column key refers to: `field:status` → `status`. */
export function columnFieldName(key: string): string {
  return key.startsWith(SHADOW_PREFIX) ? key.slice(SHADOW_PREFIX.length) : key;
}

/** Whether a column key is a system column (not a schema field). */
export function isSystemColumn(key: string): boolean {
  return (SYSTEM_COLUMNS as readonly string[]).includes(key);
}

/** Schema types that hold no value of their own (UI-only aliases). */
const NON_DATA_TYPES = new Set(['alias']);

/** Whether a field can be offered as a column at all (before permissions). */
export function isColumnField(field: Pick<FieldResource, 'type'>): boolean {
  return !NON_DATA_TYPES.has(field.type.toLowerCase());
}

/**
 * Default columns: id, status, the first five visible fields, updated —
 * the table as it looked before columns could be chosen.
 */
export function defaultColumns(readableFields: ReadonlyArray<Pick<FieldResource, 'name' | 'type' | 'hidden'>>): string[] {
  const shown = readableFields
    .filter((f) => !f.hidden && isColumnField(f))
    .slice(0, DEFAULT_FIELD_COLUMNS)
    .map((f) => fieldColumnKey(f.name));
  return ['id', 'status', ...shown, 'updated_at'];
}

/**
 * Columns to render: the saved layout restricted to what can be shown now
 * (`available`), with the pinned `id` column put back if a layout lost it.
 * No layout — or a layout left with nothing usable — means the defaults.
 */
export function effectiveColumns(
  layout: TableLayoutV1 | null,
  available: ReadonlySet<string>,
  defaults: readonly string[],
): string[] {
  if (!layout) return [...defaults];
  const cols = layout.columns.filter((c) => available.has(c));
  if (cols.length === 0) return [...defaults];
  return cols.includes(PINNED_COLUMN) ? cols : [PINNED_COLUMN, ...cols];
}

/** Move `key` to position `to` (clamped). Unknown key → unchanged copy. */
export function moveColumn(columns: readonly string[], key: string, to: number): string[] {
  const from = columns.indexOf(key);
  if (from < 0) return [...columns];
  const next = columns.filter((c) => c !== key);
  const at = Math.max(0, Math.min(to, next.length));
  next.splice(at, 0, key);
  return next;
}

/** Show (append) or hide a column. The pinned column is never hidden. */
export function toggleColumn(columns: readonly string[], key: string, show: boolean): string[] {
  if (show) return columns.includes(key) ? [...columns] : [...columns, key];
  if (key === PINNED_COLUMN) return [...columns];
  return columns.filter((c) => c !== key);
}

/**
 * Layout to store for a column list: `null` when it equals the defaults, so a
 * view that never chose columns keeps following the schema (new fields show up).
 */
export function layoutFor(columns: readonly string[], defaults: readonly string[]): TableLayoutV1 | null {
  const same = columns.length === defaults.length && columns.every((c, i) => c === defaults[i]);
  return same ? null : { version: 1, columns: [...columns] };
}
