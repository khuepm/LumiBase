/** Saved list views (#1256 TB01/TB02): sort cycle, filter round-trip, column layout, stale fields. */
import { describe, expect, it } from 'vitest';
import { compileFilter, type FilterCondition } from '../filter-builder';
import {
  ariaSort,
  columnFieldName,
  defaultColumns,
  defaultSort,
  effectiveColumns,
  fieldColumnKey,
  layoutFor,
  moveColumn,
  toggleColumn,
  filterToConditions,
  isSortableField,
  nextSort,
  readTableLayout,
  resolveSavedView,
  usableFieldCheck,
  writeTableLayout,
} from '../list-view';

describe('nextSort', () => {
  const fallback = defaultSort(false);

  it('cycles ascending → descending → collection default', () => {
    const a = nextSort(fallback, 'title', fallback);
    expect(a).toEqual({ field: 'title', dir: 'asc' });
    const d = nextSort(a, 'title', fallback);
    expect(d).toEqual({ field: 'title', dir: 'desc' });
    expect(nextSort(d, 'title', fallback)).toEqual({ field: 'updated_at', dir: 'desc' });
  });

  it('returns to the manual order in a manual-sort collection', () => {
    const manual = defaultSort(true);
    expect(nextSort({ field: 'title', dir: 'desc' }, 'title', manual)).toEqual({ field: 'sort', dir: 'asc' });
  });

  it('flips the default column instead of getting stuck on it', () => {
    expect(nextSort({ field: 'updated_at', dir: 'desc' }, 'updated_at', fallback)).toEqual({ field: 'updated_at', dir: 'asc' });
    expect(nextSort({ field: 'updated_at', dir: 'asc' }, 'updated_at', fallback)).toEqual({ field: 'updated_at', dir: 'desc' });
  });

  it('reports aria-sort for the active column only', () => {
    expect(ariaSort({ field: 'title', dir: 'asc' }, 'title')).toBe('ascending');
    expect(ariaSort({ field: 'title', dir: 'desc' }, 'title')).toBe('descending');
    expect(ariaSort({ field: 'title', dir: 'desc' }, 'slug')).toBe('none');
  });
});

describe('isSortableField', () => {
  it('offers no sort on types without a meaningful order, encrypted fields or a shadowed status', () => {
    for (const type of ['json', 'richtext', 'geopoint', 'blocks', 'alias', 'JSON']) {
      expect(isSortableField({ name: 'x', type })).toBe(false);
    }
    expect(isSortableField({ name: 'secret', type: 'string', encrypted: true })).toBe(false);
    expect(isSortableField({ name: 'status', type: 'string' })).toBe(false);
    for (const type of ['string', 'integer', 'boolean', 'datetime', 'text']) {
      expect(isSortableField({ name: 'x', type })).toBe(true);
    }
  });
});

describe('filterToConditions', () => {
  const roundTrip = (rows: FilterCondition[]) => filterToConditions(compileFilter(rows));

  it('is the inverse of compileFilter for builder rows', () => {
    const one: FilterCondition[] = [{ field: 'title', op: '_contains', value: 'hello' }];
    expect(roundTrip(one)).toEqual(one);
    const many: FilterCondition[] = [
      { field: 'status', op: '_eq', value: 'published' },
      { field: 'views', op: '_gte', value: '10' },
      { field: 'tag', op: '_in', value: 'a, b' },
      { field: 'deleted_at', op: '_null', value: '' },
    ];
    expect(roundTrip(many)).toEqual(many);
    // …and compiles back to the same payload, so restoring is not a change.
    expect(compileFilter(roundTrip(many)!)).toEqual(compileFilter(many));
  });

  it('reads an empty or missing filter as no rows', () => {
    expect(filterToConditions({})).toEqual([]);
    expect(filterToConditions(undefined)).toEqual([]);
  });

  it('refuses what the builder cannot show, rather than dropping part of it', () => {
    expect(filterToConditions({ _or: [{ a: { _eq: 1 } }] })).toBeNull();
    expect(filterToConditions({ _and: [{ _or: [] }] })).toBeNull();
    expect(filterToConditions({ meta: { _json_contains: { a: 1 } } })).toBeNull();
    expect(filterToConditions({ tag: { _in: ['a,b'] } })).toBeNull();
    expect(filterToConditions({ a: { _eq: { nested: true } } })).toBeNull();
  });
});

describe('table layout', () => {
  it('reads version 1 and ignores anything else', () => {
    expect(readTableLayout({ table: { version: 1, columns: ['id', 'title', 'author.name', 'title', 7, 'bad key!'] } })).toEqual({
      version: 1,
      columns: ['id', 'title', 'author.name'],
    });
    expect(readTableLayout({})).toBeNull();
    expect(readTableLayout({ table: { version: 2, columns: ['id'] } })).toBeNull();
    expect(readTableLayout(null)).toBeNull();
  });

  it('keeps keys it does not own when writing', () => {
    expect(writeTableLayout({ cards: { size: 2 } }, { version: 1, columns: ['title'] })).toEqual({
      cards: { size: 2 },
      table: { version: 1, columns: ['title'] },
    });
    expect(writeTableLayout({ cards: { size: 2 }, table: { version: 1, columns: ['x'] } }, null)).toEqual({ cards: { size: 2 } });
    expect(writeTableLayout(undefined, null)).toEqual({});
  });
});

describe('resolveSavedView', () => {
  const usable = usableFieldCheck(['title', 'author']);

  it('restores sort, filter rows and columns', () => {
    const v = resolveSavedView(
      {
        layoutQuery: { sort: { field: 'title', dir: 'asc' } },
        filter: { title: { _contains: 'a' } },
        layoutOptions: { table: { version: 1, columns: ['title', 'author.name', 'updated_at'] } },
      },
      usable,
    );
    expect(v).toEqual({
      sort: { field: 'title', dir: 'asc' },
      filters: [{ field: 'title', op: '_contains', value: 'a' }],
      layout: { version: 1, columns: ['title', 'author.name', 'updated_at'] },
      filterUnsupported: false,
    });
  });

  it('opens a view that names a deleted or unreadable field, without it', () => {
    const v = resolveSavedView(
      {
        layoutQuery: { sort: { field: 'gone', dir: 'asc' } },
        filter: { _and: [{ gone: { _eq: 'x' } }, { title: { _eq: 'y' } }] },
        layoutOptions: { table: { version: 1, columns: ['gone', 'title', 'gone_rel.name'] } },
      },
      usable,
    );
    expect(v.sort).toBeNull();
    expect(v.filters).toEqual([{ field: 'title', op: '_eq', value: 'y' }]);
    // A relation column is kept here and dropped by `effectiveColumns` when
    // the relation or related field is not available (TB06).
    expect(v.layout?.columns).toEqual(['title', 'gone_rel.name']);
    expect(effectiveColumns(v.layout, new Set(['id', 'title']), ['id'])).toEqual(['id', 'title']);
  });

  it('a preset from before this epic (no layout, sort only) still applies', () => {
    const v = resolveSavedView({ layoutQuery: { sort: { field: 'updated_at', dir: 'desc' } }, filter: {}, layoutOptions: {} }, usable);
    expect(v).toEqual({ sort: { field: 'updated_at', dir: 'desc' }, filters: [], layout: null, filterUnsupported: false });
  });

  it('flags a filter the builder cannot show', () => {
    expect(resolveSavedView({ filter: { _or: [] } }, usable).filterUnsupported).toBe(true);
  });
});

describe('columns (TB04)', () => {
  const fld = (name: string, hidden = false, type = 'string') => ({ name, hidden, type });

  it('defaults to id, status, five visible data fields and updated', () => {
    const fields = [fld('a'), fld('h', true), fld('alias', false, 'alias'), fld('b'), fld('c'), fld('d'), fld('e'), fld('g')];
    expect(defaultColumns(fields)).toEqual(['id', 'status', 'a', 'b', 'c', 'd', 'e', 'updated_at']);
  });

  it('adds the translations column before updated when asked (#1362)', () => {
    expect(defaultColumns([fld('a')], { translations: true })).toEqual(['id', 'status', 'a', 'system:translations', 'updated_at']);
    expect(defaultColumns([fld('a')], { translations: false })).toEqual(['id', 'status', 'a', 'updated_at']);
    expect(readTableLayout({ table: { version: 1, columns: ['id', 'system:translations', 'system:other x'] } })?.columns).toEqual([
      'id',
      'system:translations',
    ]);
  });

  it('keys a field that shadows a system column apart from it', () => {
    expect(fieldColumnKey('status')).toBe('field:status');
    expect(fieldColumnKey('title')).toBe('title');
    expect(columnFieldName('field:status')).toBe('status');
    expect(readTableLayout({ table: { version: 1, columns: ['field:status', 'author.name'] } })?.columns).toEqual([
      'field:status',
      'author.name',
    ]);
  });

  it('restricts a layout to available columns and keeps the pinned id', () => {
    const avail = new Set(['id', 'status', 'a', 'b']);
    const defaults = ['id', 'status', 'a'];
    expect(effectiveColumns({ version: 1, columns: ['b', 'gone', 'a'] }, avail, defaults)).toEqual(['id', 'b', 'a']);
    expect(effectiveColumns({ version: 1, columns: ['gone'] }, avail, defaults)).toEqual(defaults);
    expect(effectiveColumns(null, avail, defaults)).toEqual(defaults);
  });

  it('moves, shows and hides columns', () => {
    expect(moveColumn(['a', 'b', 'c'], 'c', 0)).toEqual(['c', 'a', 'b']);
    expect(moveColumn(['a', 'b', 'c'], 'a', 99)).toEqual(['b', 'c', 'a']);
    expect(moveColumn(['a', 'b'], 'x', 0)).toEqual(['a', 'b']);
    expect(toggleColumn(['id', 'a'], 'b', true)).toEqual(['id', 'a', 'b']);
    expect(toggleColumn(['id', 'a'], 'a', false)).toEqual(['id']);
    expect(toggleColumn(['id', 'a'], 'id', false)).toEqual(['id', 'a']);
  });

  it('stores no layout while the columns equal the defaults', () => {
    expect(layoutFor(['id', 'a'], ['id', 'a'])).toBeNull();
    expect(layoutFor(['a', 'id'], ['id', 'a'])).toEqual({ version: 1, columns: ['a', 'id'] });
  });
});
