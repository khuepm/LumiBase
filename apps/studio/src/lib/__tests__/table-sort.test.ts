import { describe, expect, it } from 'vitest';
import { ariaSort, compareValues, nextSort, sortRows, type SortState } from '../table-sort';

describe('shared table sort (#1256 TB08)', () => {
  it('compares numbers, dates, booleans and text by type', () => {
    expect(compareValues(2, 10)).toBeLessThan(0);
    expect(compareValues('2026-01-02T00:00:00Z', '2025-12-31T00:00:00Z')).toBeGreaterThan(0);
    expect(compareValues(new Date(1), new Date(2))).toBeLessThan(0);
    expect(compareValues(false, true)).toBeLessThan(0);
    expect(compareValues('item 2', 'item 10')).toBeLessThan(0);
    expect(compareValues('apple', 'Banana')).toBeLessThan(0);
  });

  it('keeps empty values last in both directions and ties in API order', () => {
    const rows = [
      { id: 'a', v: 'b' },
      { id: 'b', v: null },
      { id: 'c', v: 'a' },
      { id: 'd', v: 'b' },
      { id: 'e', v: '' },
    ];
    const by = (sort: SortState) => sortRows(rows, sort, (r) => r.v).map((r) => r.id);
    expect(by({ field: 'v', dir: 'asc' })).toEqual(['c', 'a', 'd', 'b', 'e']);
    expect(by({ field: 'v', dir: 'desc' })).toEqual(['a', 'd', 'c', 'b', 'e']);
  });

  it('cycles ascending → descending → default and reports aria-sort', () => {
    const fallback: SortState = { field: 'name', dir: 'asc' };
    let s = nextSort(fallback, 'role', fallback);
    expect(s).toEqual({ field: 'role', dir: 'asc' });
    s = nextSort(s, 'role', fallback);
    expect(s).toEqual({ field: 'role', dir: 'desc' });
    expect(ariaSort(s, 'role')).toBe('descending');
    expect(ariaSort(s, 'name')).toBe('none');
    expect(nextSort(s, 'role', fallback)).toEqual(fallback);
  });
});
