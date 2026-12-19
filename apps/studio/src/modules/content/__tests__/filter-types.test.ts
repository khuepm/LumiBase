/** Type-aware filters, list search and filter columns (#1256 TB05). */
import { describe, expect, it } from 'vitest';
import type { FieldResource } from '@lumibase/sdk';
import { compileFilter } from '../filter-builder';
import { filterToConditions } from '../list-view';
import {
  andFilters,
  compileValue,
  filterFieldOptions,
  filterKindOf,
  opFor,
  searchFilter,
  searchableFields,
  syncFilterColumns,
} from '../filter-types';
import { pruneFilter } from '../filter-types';

const fld = (name: string, type: string, extra: Partial<FieldResource> = {}) =>
  ({ id: name, name, type, interface: 'input', hidden: false, ...extra }) as unknown as FieldResource;

describe('filter kinds', () => {
  it('maps field types to kinds, select choices to a choice list', () => {
    expect(filterKindOf(fld('n', 'integer')).kind).toBe('number');
    expect(filterKindOf(fld('b', 'boolean')).kind).toBe('boolean');
    expect(filterKindOf(fld('d', 'date')).kind).toBe('date');
    expect(filterKindOf(fld('t', 'timestamp')).kind).toBe('datetime');
    expect(filterKindOf(fld('s', 'string')).kind).toBe('text');
    const sel = filterKindOf(fld('c', 'string', { options: { choices: [{ value: 'a', text: 'Alpha' }, { value: 'b' }] } }));
    expect(sel).toEqual({ kind: 'choice', choices: [{ value: 'a', label: 'Alpha' }, { value: 'b', label: 'b' }] });
  });

  it('offers system columns and filterable fields only', () => {
    const names = filterFieldOptions(
      [fld('title', 'string'), fld('payload', 'json'), fld('secret', 'string', { encrypted: true }), fld('status', 'string')],
      'status',
    ).map((o) => o.name);
    expect(names).toEqual(['id', 'status', 'created_at', 'updated_at', 'title']);
  });

  it('keeps an operator that fits the new kind, else picks the first', () => {
    expect(opFor('number', '_eq')).toBe('_eq');
    expect(opFor('boolean', '_contains')).toBe('_eq');
    expect(opFor('text', '_gt')).toBe('_contains');
  });
});

describe('compiling values by kind', () => {
  it('sends numbers and booleans as JSON numbers and booleans', () => {
    expect(compileValue('number', '_gte', '10')).toBe(10);
    expect(compileValue('number', '_eq', 'ten')).toBeUndefined();
    expect(compileValue('number', '_in', '1, 2')).toEqual([1, 2]);
    expect(compileValue('boolean', '_eq', 'false')).toBe(false);
    expect(compileValue('text', '_eq', '0042')).toBe('0042');
    expect(compileValue('text', '_null', '')).toBe(true);
  });

  it('round-trips a typed filter through a saved view unchanged', () => {
    const kinds = new Map([['views', 'number' as const], ['done', 'boolean' as const]]);
    const rows = [
      { field: 'views', op: '_gte' as const, value: '10' },
      { field: 'done', op: '_eq' as const, value: 'true' },
    ];
    const payload = compileFilter(rows, kinds);
    expect(payload).toEqual({ _and: [{ views: { _gte: 10 } }, { done: { _eq: true } }] });
    expect(compileFilter(filterToConditions(payload)!, kinds)).toEqual(payload);
  });

  it('skips a row whose value does not parse', () => {
    expect(compileFilter([{ field: 'views', op: '_eq', value: 'x' }], new Map([['views', 'number']]))).toBeUndefined();
  });
});

describe('list search', () => {
  it('looks in readable, unencrypted text fields and the id', () => {
    const fields = [fld('title', 'string'), fld('body', 'text'), fld('n', 'integer'), fld('secret', 'string', { encrypted: true })];
    expect(searchableFields(fields)).toEqual(['title', 'body']);
    expect(searchFilter('  ', ['title'])).toBeUndefined();
    expect(searchFilter('cat', ['title'])).toEqual({ _or: [{ id: { _starts_with: 'cat' } }, { title: { _contains: 'cat' } }] });
  });

  it('is ANDed with the filters', () => {
    const f = { views: { _gt: 1 } };
    const s = searchFilter('cat', []);
    expect(andFilters(f, undefined)).toBe(f);
    expect(andFilters(undefined, undefined)).toBeUndefined();
    expect(andFilters(f, s)).toEqual({ _and: [f, s] });
  });
});

describe('filter columns (decision 3)', () => {
  const can = () => true;

  it('adds the column of a filtered field that is not shown, and removes it with the filter', () => {
    const added = syncFilterColumns({ columns: ['id', 'a'], added: [] }, [], ['b'], can);
    expect(added).toEqual({ columns: ['id', 'a', 'b'], added: ['b'] });
    expect(syncFilterColumns(added, ['b'], [], can)).toEqual({ columns: ['id', 'a'], added: [] });
  });

  it('never removes a column the filter did not add, or one still filtered', () => {
    expect(syncFilterColumns({ columns: ['id', 'a'], added: [] }, ['a'], [], can).columns).toEqual(['id', 'a']);
    const two = syncFilterColumns({ columns: ['id'], added: [] }, [], ['b', 'b'], can);
    expect(syncFilterColumns(two, ['b', 'b'], ['b'], can).columns).toEqual(['id', 'b']);
  });

  it('adds nothing the table cannot show', () => {
    expect(syncFilterColumns({ columns: ['id'], added: [] }, [], ['hidden'], (k) => k !== 'hidden').columns).toEqual(['id']);
  });
});

describe('search in the list URL', async () => {
  const { readListSearch, writeListSearch } = await import('../list-url-state');
  it('carries the search text as q and ignores a blank one', () => {
    const state = { page: 0, sort: { field: 'updated_at', dir: 'desc' as const }, filters: [], modifiedOnly: false };
    expect(writeListSearch({ ...state, search: 'cat' })).toEqual({ q: 'cat' });
    expect(writeListSearch({ ...state, search: '  ' })).toEqual({});
    expect(readListSearch({ q: 'cat' }).search).toBe('cat');
    expect(readListSearch({ q: ' ' }).search).toBeUndefined();
    expect(readListSearch({ q: 'x'.repeat(500) }).search).toHaveLength(200);
  });
});

describe('pruneFilter (#1256 TB07, AC10)', () => {
  const ok = (k: string) => k !== 'author.secret';
  it('drops refused keys through _and and drops an _or that lost a branch', () => {
    expect(pruneFilter({ 'author.secret': { _eq: 1 } }, ok)).toBeUndefined();
    expect(pruneFilter({ _and: [{ 'author.secret': { _eq: 1 } }, { title: { _eq: 'x' } }] }, ok)).toEqual({ _and: [{ title: { _eq: 'x' } }] });
    expect(pruneFilter({ _or: [{ 'author.secret': { _eq: 1 } }, { title: { _eq: 'x' } }], status: { _eq: 'draft' } }, ok)).toEqual({ status: { _eq: 'draft' } });
    expect(pruneFilter(undefined, ok)).toBeUndefined();
  });
});

