/**
 * Header sorting shared by every Studio list table (epic #1256, TB02/TB08).
 *
 * The collection table sorts on the server; the smaller lists (users, roles,
 * API keys, collections…) load every row and sort here with the same header
 * cycle, the same `aria-sort` and the same type rules, so a column behaves
 * alike wherever it appears.
 */

export interface SortState {
  field: string;
  dir: 'asc' | 'desc';
}

/**
 * Header click: ascending → descending → the list's default order.
 * Clicking the default column itself just flips it, so the cycle never gets
 * stuck on a state that looks identical to the previous one.
 */
export function nextSort(prev: SortState, field: string, fallback: SortState): SortState {
  if (prev.field !== field) return { field, dir: 'asc' };
  if (prev.dir === 'asc') return { field, dir: 'desc' };
  return fallback.field === field ? { field, dir: 'asc' } : fallback;
}

/** `aria-sort` of a sortable header. */
export function ariaSort(sort: SortState, field: string): 'ascending' | 'descending' | 'none' {
  if (sort.field !== field) return 'none';
  return sort.dir === 'asc' ? 'ascending' : 'descending';
}

/** A value a column sorts by; `null`/`undefined` always sort last. */
export type SortValue = string | number | boolean | Date | null | undefined;

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const ISO_DATE = /^\d{4}-\d{2}-\d{2}(T|$)/;

function rank(v: Exclude<SortValue, null | undefined>): number | string {
  if (v instanceof Date) return v.getTime();
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'string' && ISO_DATE.test(v)) {
    const t = Date.parse(v);
    if (!Number.isNaN(t)) return t;
  }
  return v;
}

/**
 * Compares two values by type: numbers and dates (also ISO date strings)
 * numerically, booleans false before true, text by the user's collation with
 * numeric runs compared as numbers ("item 2" before "item 10").
 */
export function compareValues(a: SortValue, b: SortValue): number {
  const aNil = a === null || a === undefined || a === '';
  const bNil = b === null || b === undefined || b === '';
  if (aNil || bNil) return aNil === bNil ? 0 : aNil ? 1 : -1;
  const x = rank(a as Exclude<SortValue, null | undefined>);
  const y = rank(b as Exclude<SortValue, null | undefined>);
  if (typeof x === 'number' && typeof y === 'number') return x - y;
  return collator.compare(String(x), String(y));
}

/**
 * Sorts a fully loaded list. Empty values stay last in both directions, and
 * ties keep the order the API returned, so equal rows never swap on a re-sort.
 */
export function sortRows<T>(rows: readonly T[], sort: SortState, value: (row: T, field: string) => SortValue): T[] {
  const sign = sort.dir === 'asc' ? 1 : -1;
  return rows
    .map((row, i) => ({ row, i, v: value(row, sort.field) }))
    .sort((a, b) => {
      const aNil = a.v === null || a.v === undefined || a.v === '';
      const bNil = b.v === null || b.v === undefined || b.v === '';
      if (aNil !== bNil) return aNil ? 1 : -1;
      return sign * compareValues(a.v, b.v) || a.i - b.i;
    })
    .map((e) => e.row);
}
