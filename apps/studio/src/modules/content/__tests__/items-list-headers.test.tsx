// @vitest-environment jsdom
/** Column headers: field labels, the system publication column and sort arrows. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';

const granted = new Set<string>();
const state = vi.hoisted(() => ({
  fields: [] as unknown[],
  unreadable: new Set<string>(),
  admin: false,
  relations: [] as unknown[],
  related: {} as Record<string, unknown[]>,
  deniedCollections: new Set<string>(),
}));
const detail = vi.fn();
const list = vi.fn();
const children = vi.fn();
const getCollection = vi.fn();
const reorder = vi.fn();

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ collection: 'tasks' }),
  // The list mirrors its view state into the URL (#694).
  useSearch: () => ({}),
  useNavigate: () => vi.fn(async () => undefined),
  Link: ({ children: kids, params, search: _s, to: _to, ...rest }: { children: ReactNode; params?: { id?: string }; search?: unknown; to?: string }) => (
    <a href={`/content/folders/${params?.id ?? ''}`} {...rest}>
      {kids}
    </a>
  ),
}));
vi.mock('@/lib/api', () => ({
  getApiClient: () => ({
    schema: {
      listFields: async (name: string) => ({ data: name === 'tasks' ? state.fields : (state.related[name] ?? []) }),
      listRelations: async () => ({ data: state.relations }),
      getCollection,
    },
    items: () => ({ list, reorder, detail, tree: { children, move: vi.fn() } }),
  }),
}));
vi.mock('@/lib/use-permissions', () => ({
  usePermissions: () => ({
    isLoading: false,
    isAdmin: state.admin,
    can: (c: string, action: string) => !state.deniedCollections.has(c) && granted.has(action),
    fieldAllowed: (_c: string, _a: string, name: string) => !state.unreadable.has(name),
  }),
}));
vi.mock('@/hooks/use-realtime', () => ({ useRealtimeSubscription: () => undefined }));
const presets = vi.hoisted(() => ({
  effective: null as unknown,
  saveUserView: vi.fn(async (_v: unknown) => ({ id: 'p_new' })),
  updateBookmark: vi.fn(async (_id: string, _v: unknown) => ({ id: 'p_own' })),
}));
vi.mock('@/modules/presets/api', async (orig) => ({
  ...(await orig<typeof import('@/modules/presets/api')>()),
  getEffectivePreset: async () => presets.effective,
  saveUserView: presets.saveUserView,
  updateBookmark: presets.updateBookmark,
  deleteBookmark: async () => null,
}));
vi.mock('@/modules/presets/bookmark-switcher', () => ({ BookmarkSwitcher: () => null }));
vi.mock('@/modules/presets/save-bookmark-dialog', () => ({ SaveBookmarkDialog: () => null }));
vi.mock('../bulk-raw-editor', () => ({ BulkRawEditor: () => null }));
vi.mock('../export-dialog', () => ({ ExportDialog: () => null }));
vi.mock('../import-dialog', () => ({ ImportDialog: () => null }));

import { ItemsListPage } from '../items-list';

const f = (id: string, name: string, label?: string, type = 'string') => ({ id, name, label, type, interface: 'input', hidden: false });

function renderPage(fields: unknown[]) {
  state.fields = fields;
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ItemsListPage />
    </QueryClientProvider>,
  );
}

const headers = () => screen.getAllByRole('columnheader').map((h) => h.textContent?.trim());

beforeEach(() => {
  presets.effective = null;
  state.unreadable.clear();
  state.admin = false;
  state.relations = [];
  state.related = {};
  state.deniedCollections.clear();
  granted.clear();
  granted.add('read');
  getCollection.mockResolvedValue({ data: { name: 'tasks', meta: {} } });
  list.mockResolvedValue({ data: [], meta: { total: 0 } });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('items list — column headers', () => {
  it('names the system column "status" and shows field labels, falling back to the name', async () => {
    renderPage([f('f1', 'title', 'Headline'), f('f2', 'slug')]);
    await waitFor(() => expect(headers().length).toBeGreaterThan(4));
    expect(headers()).toEqual(expect.arrayContaining(['status', 'Headline', 'slug']));
    expect(headers()).not.toContain('publication');
    expect(headers()).not.toContain('title');
  });

  it('relabels the system column "publication" when a field is named status', async () => {
    renderPage([f('f1', 'status')]);
    await waitFor(() => expect(headers().length).toBeGreaterThan(4));
    expect(headers().filter((h) => h === 'publication')).toHaveLength(1);
    expect(headers().filter((h) => h === 'status')).toHaveLength(1);
  });

  it('relabels it too when a field is merely labelled "Status"', async () => {
    renderPage([f('f1', 'workflow_status', ' Status ')]);
    await waitFor(() => expect(headers().length).toBeGreaterThan(4));
    expect(headers()).toContain('publication');
    expect(headers().filter((h) => h?.toLowerCase() === 'status')).toHaveLength(1);
  });

  it('shows the sort arrow on the system column only, not on a same-named field', async () => {
    renderPage([f('f1', 'status')]);
    await waitFor(() => expect(headers().length).toBeGreaterThan(4));
    fireEvent.click(screen.getByRole('button', { name: 'publication' }));
    await waitFor(() => expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ sort: ['status'] })));
    const arrows = document.querySelectorAll('thead [data-sort-icon="asc"], thead [data-sort-icon="desc"]');
    expect(arrows).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'publication' }).querySelector('svg')).not.toBeNull();
  });
});

describe('items list — sortable headers (#1256 TB02)', () => {
  const th = (name: string) => screen.getByRole('columnheader', { name });

  it('cycles ascending → descending → default and exposes aria-sort', async () => {
    renderPage([f('f1', 'title')]);
    await waitFor(() => expect(headers().length).toBeGreaterThan(4));
    expect(th('title').getAttribute('aria-sort')).toBe('none');
    expect(th('updated').getAttribute('aria-sort')).toBe('descending');
    // An inactive sortable header carries the neutral hover/focus icon.
    expect(th('title').querySelector('[data-sort-icon="idle"]')).not.toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'title' }));
    await waitFor(() => expect(th('title').getAttribute('aria-sort')).toBe('ascending'));
    fireEvent.click(screen.getByRole('button', { name: 'title' }));
    await waitFor(() => expect(th('title').getAttribute('aria-sort')).toBe('descending'));
    fireEvent.click(screen.getByRole('button', { name: 'title' }));
    await waitFor(() => expect(th('updated').getAttribute('aria-sort')).toBe('descending'));
    expect(th('title').getAttribute('aria-sort')).toBe('none');
    expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ sort: ['-updated_at'] }));
  });

  it('offers no sort control on a JSON or encrypted field', async () => {
    renderPage([f('f1', 'title'), f('f2', 'payload', undefined, 'json'), { ...f('f3', 'secret'), encrypted: true }]);
    await waitFor(() => expect(headers().length).toBeGreaterThan(5));
    expect(screen.queryByRole('button', { name: 'payload' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'secret' })).toBeNull();
    expect(th('payload').getAttribute('aria-sort')).toBeNull();
    expect(screen.getByRole('button', { name: 'title' })).toBeTruthy();
  });
});

describe('items list — saved views (#1256 TB01)', () => {
  const saved = (over: Record<string, unknown> = {}) => ({
    id: 'p_own',
    sourceScope: 'user',
    bookmark: null,
    collection: 'tasks',
    layoutQuery: { sort: { field: 'title', dir: 'asc' } },
    layoutOptions: { cards: { size: 2 } },
    filter: { title: { _contains: 'draft' } },
    ...over,
  });
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it('restores the saved filter and sort of the default view', async () => {
    presets.effective = saved();
    renderPage([f('f1', 'title')]);
    await waitFor(() =>
      expect(list).toHaveBeenLastCalledWith(
        expect.objectContaining({ sort: ['title'], filter: { title: { _contains: 'draft' } } }),
      ),
    );
    expect((screen.getByPlaceholderText('value') as HTMLInputElement).value).toBe('draft');
  });

  it('does not write the saved view back just because the list was opened', async () => {
    presets.effective = saved();
    renderPage([f('f1', 'title')]);
    await waitFor(() => expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ sort: ['title'] })));
    await pause(1000);
    expect(presets.saveUserView).not.toHaveBeenCalled();
    expect(presets.updateBookmark).not.toHaveBeenCalled();
  });

  it('updates the own default in place after a user change, keeping filter and foreign layout options', async () => {
    presets.effective = saved();
    renderPage([f('f1', 'title'), f('f2', 'slug')]);
    await waitFor(() => expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ sort: ['title'] })));
    fireEvent.click(screen.getByRole('button', { name: 'slug' }));
    await waitFor(() => expect(presets.updateBookmark).toHaveBeenCalledTimes(1), { timeout: 2500 });
    expect(presets.updateBookmark).toHaveBeenCalledWith('p_own', {
      layoutQuery: { sort: { field: 'slug', dir: 'asc' } },
      filter: { title: { _contains: 'draft' } },
      layoutOptions: { cards: { size: 2 } },
    });
    expect(presets.saveUserView).not.toHaveBeenCalled();
  });

  it('creates the user default once when the effective view is inherited', async () => {
    presets.effective = saved({ id: 'p_role', sourceScope: 'role' });
    renderPage([f('f1', 'title'), f('f2', 'slug')]);
    await waitFor(() => expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ sort: ['title'] })));
    fireEvent.click(screen.getByRole('button', { name: 'slug' }));
    await waitFor(() => expect(presets.saveUserView).toHaveBeenCalledTimes(1), { timeout: 2500 });
    fireEvent.click(screen.getByRole('button', { name: 'slug' }));
    await waitFor(() => expect(presets.updateBookmark).toHaveBeenCalledWith('p_new', expect.anything()), { timeout: 2500 });
    expect(presets.saveUserView).toHaveBeenCalledTimes(1);
  });

  it('opens a view whose sort and filter name a deleted field', async () => {
    presets.effective = saved({
      layoutQuery: { sort: { field: 'gone', dir: 'asc' } },
      filter: { gone: { _eq: 'x' } },
    });
    renderPage([f('f1', 'title')]);
    await waitFor(() => expect(list).toHaveBeenCalled());
    await pause(50);
    const last = list.mock.calls.at(-1)![0] as { sort: string[]; filter: unknown };
    expect(last.sort).toEqual(['-updated_at']);
    expect(last.filter).toBeUndefined();
  });

  it('keeps applying a filter the builder cannot show, and says so', async () => {
    const advanced = { _or: [{ title: { _eq: 'a' } }, { title: { _eq: 'b' } }] };
    presets.effective = saved({ filter: advanced });
    renderPage([f('f1', 'title')]);
    await waitFor(() => expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ filter: advanced })));
    expect(screen.getByTestId('opaque-filter-note')).toBeTruthy();
  });
});

describe('items list — columns (#1256 TB04)', () => {
  const six = () => ['a', 'b', 'c', 'd', 'e', 'g'].map((n, i) => f(`f${i}`, n));
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const openPicker = () => fireEvent.click(screen.getByRole('button', { name: 'Columns' }));
  const lastSaved = () =>
    (presets.saveUserView.mock.calls.at(-1)?.[0] as { layoutOptions?: { table?: unknown } } | undefined)?.layoutOptions;

  it('shows id, status, the first five visible fields and updated by default', async () => {
    renderPage(six());
    await waitFor(() => expect(headers().length).toBeGreaterThan(4));
    expect(headers()).toEqual(['', 'id', 'status', 'a', 'b', 'c', 'd', 'e', 'updated']);
  });

  it('adds a column from the picker and saves it in the view', async () => {
    renderPage(six());
    await waitFor(() => expect(headers().length).toBeGreaterThan(4));
    openPicker();
    fireEvent.click(screen.getByRole('button', { name: 'Show g' }));
    expect(headers()).toContain('g');
    await waitFor(() => expect(presets.saveUserView).toHaveBeenCalled(), { timeout: 2500 });
    expect(lastSaved()).toEqual({
      table: { version: 1, columns: ['id', 'status', 'a', 'b', 'c', 'd', 'e', 'updated_at', 'g'] },
    });
  });

  it('moves and hides columns with the keyboard-reachable buttons', async () => {
    renderPage(six());
    await waitFor(() => expect(headers().length).toBeGreaterThan(4));
    openPicker();
    fireEvent.click(screen.getByRole('button', { name: 'Move b up' }));
    expect(headers().slice(3, 5)).toEqual(['b', 'a']);
    fireEvent.click(screen.getByRole('button', { name: 'Hide c' }));
    expect(headers()).not.toContain('c');
    // The id column carries the row link: it can move but never be hidden.
    expect(screen.queryByRole('button', { name: 'Hide id' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Move id down' })).toBeTruthy();
  });

  it('restores saved columns and their order, dropping fields that are gone or unreadable', async () => {
    state.unreadable.add('b');
    presets.effective = {
      id: 'p_own',
      sourceScope: 'user',
      collection: 'tasks',
      layoutQuery: {},
      filter: {},
      layoutOptions: { table: { version: 1, columns: ['g', 'id', 'b', 'gone', 'updated_at'] } },
    };
    renderPage(six());
    await waitFor(() => expect(headers()).toEqual(['', 'g', 'id', 'updated']));
    await pause(1000);
    expect(presets.saveUserView).not.toHaveBeenCalled();
    expect(presets.updateBookmark).not.toHaveBeenCalled();
    // The unreadable field is not even offered.
    openPicker();
    expect(screen.queryByRole('button', { name: 'Show b' })).toBeNull();
  });

  it('resets to the default columns', async () => {
    presets.effective = {
      id: 'p_own',
      sourceScope: 'user',
      collection: 'tasks',
      layoutQuery: {},
      filter: {},
      layoutOptions: { table: { version: 1, columns: ['g', 'id'] } },
    };
    renderPage(six());
    await waitFor(() => expect(headers()).toEqual(['', 'g', 'id']));
    openPicker();
    fireEvent.click(screen.getByRole('button', { name: 'Reset to default columns' }));
    expect(headers()).toEqual(['', 'id', 'status', 'a', 'b', 'c', 'd', 'e', 'updated']);
    await waitFor(() => expect(presets.updateBookmark).toHaveBeenCalled(), { timeout: 2500 });
    expect(presets.updateBookmark.mock.calls.at(-1)![1]).toEqual(expect.objectContaining({ layoutOptions: {} }));
  });

  it('shows a designed empty state when every readable field is shown', async () => {
    renderPage([f('f1', 'title')]);
    await waitFor(() => expect(headers()).toContain('title'));
    openPicker();
    fireEvent.click(screen.getByRole('button', { name: 'Show created' }));
    expect(screen.getByTestId('columns-empty').textContent).toContain('Every field you can read is already shown.');
  });

  it('explains how to get fields when the collection has none the user can read', async () => {
    renderPage([]);
    await waitFor(() => expect(list).toHaveBeenCalled());
    openPicker();
    // Shown at once, while system columns are still there to add (TB-05).
    expect(screen.getByRole('button', { name: 'Show created' })).toBeTruthy();
    const empty = screen.getByTestId('columns-empty');
    expect(empty.textContent).toContain('no fields you can read');
    expect(empty.textContent).toContain('Ask an administrator');
  });

  it('links an admin to the data model from the empty state', async () => {
    state.admin = true;
    renderPage([]);
    await waitFor(() => expect(list).toHaveBeenCalled());
    openPicker();
    expect(screen.getByRole('link', { name: 'Add fields in Data model' })).toBeTruthy();
  });

  it('shows a field named like a system column next to it', async () => {
    renderPage([f('f1', 'status', 'Workflow')]);
    await waitFor(() => expect(headers()).toContain('Workflow'));
    expect(headers()).toEqual(['', 'id', 'publication', 'Workflow', 'updated']);
  });
});

describe('items list — manual order (#1256 TB03)', () => {
  const item = (id: string) => ({ id, status: 'draft', updatedAt: '2026-12-01T00:00:00Z', data: { title: id } });
  const order = () => [...document.querySelectorAll('tbody tr[data-row]')].map((r) => r.getAttribute('data-row'));

  beforeEach(() => {
    getCollection.mockResolvedValue({ data: { name: 'tasks', meta: { manualSort: true } } });
    list.mockResolvedValue({ data: [item('r1'), item('r2'), item('r3')], meta: { total: 3 } });
  });

  it('lists by the manual order with drag handles for a user who may update', async () => {
    granted.add('update');
    renderPage([f('f1', 'title')]);
    await waitFor(() => expect(screen.getAllByTestId('row-handle')).toHaveLength(3));
    expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ sort: ['sort'] }));
    expect(document.querySelector('th[data-column="sort"]')?.getAttribute('aria-sort')).toBe('ascending');
  });

  it('moves a row with Alt+Arrow and shows the new order at once', async () => {
    granted.add('update');
    let resolve: (v: unknown) => void = () => {};
    reorder.mockReturnValue(new Promise((r) => (resolve = r)));
    renderPage([f('f1', 'title')]);
    await waitFor(() => expect(screen.getAllByTestId('row-handle')).toHaveLength(3));
    fireEvent.keyDown(screen.getAllByTestId('row-handle')[0]!, { key: 'ArrowDown', altKey: true });
    await waitFor(() => expect(reorder).toHaveBeenCalledWith('r1', { after: 'r2' }));
    await waitFor(() => expect(order()).toEqual(['r2', 'r1', 'r3']));
    resolve({ data: item('r1') });
  });

  it('restores the previous order and says why when the move fails', async () => {
    granted.add('update');
    reorder.mockRejectedValue(new Error('Item is locked'));
    renderPage([f('f1', 'title')]);
    await waitFor(() => expect(screen.getAllByTestId('row-handle')).toHaveLength(3));
    fireEvent.keyDown(screen.getAllByTestId('row-handle')[2]!, { key: 'ArrowUp', altKey: true });
    await waitFor(() => expect(reorder).toHaveBeenCalledWith('r3', { before: 'r2' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Item is locked'));
    expect(order()).toEqual(['r1', 'r2', 'r3']);
  });

  it('offers no handles without update permission', async () => {
    renderPage([f('f1', 'title')]);
    await waitFor(() => expect(order()).toHaveLength(3));
    expect(screen.queryAllByTestId('row-handle')).toHaveLength(0);
    expect(document.querySelector('th[data-column="sort"] button')?.getAttribute('title')).toContain('update permission');
  });

  it('hides the handles under any other sort, and the order header brings them back', async () => {
    granted.add('update');
    renderPage([f('f1', 'title')]);
    await waitFor(() => expect(screen.getAllByTestId('row-handle')).toHaveLength(3));
    fireEvent.click(screen.getByRole('button', { name: 'title' }));
    await waitFor(() => expect(screen.queryAllByTestId('row-handle')).toHaveLength(0));
    fireEvent.click(screen.getByRole('button', { name: 'Order' }));
    await waitFor(() => expect(screen.getAllByTestId('row-handle')).toHaveLength(3));
    expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ sort: ['sort'] }));
  });

  it('shows no order column in a collection without manual order', async () => {
    getCollection.mockResolvedValue({ data: { name: 'tasks', meta: {} } });
    granted.add('update');
    renderPage([f('f1', 'title')]);
    await waitFor(() => expect(order()).toHaveLength(3));
    expect(document.querySelector('th[data-column="sort"]')).toBeNull();
  });
});

describe('items list — search and typed filters (#1256 TB05)', () => {
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const lastFilter = () => (list.mock.calls.at(-1)![0] as { filter?: unknown }).filter;
  const openFilters = () => fireEvent.click(screen.getByRole('button', { name: /^Filters/ }));
  const rows = () => screen.getAllByTestId('filter-row');
  const fieldSelect = (i = 0) => rows()[i]!.querySelector('select[aria-label="Field"]') as HTMLSelectElement;
  const opSelect = (i = 0) => rows()[i]!.querySelector('select[aria-label="Operator"]') as HTMLSelectElement;
  const six = () => [f('f0', 'a'), f('f1', 'b'), f('f2', 'c'), f('f3', 'd'), f('f4', 'e'), f('f5', 'views', 'Views', 'integer'), f('f6', 'done', undefined, 'boolean')];

  it('searches the text fields, ANDed with the filters, without saving the view', async () => {
    renderPage([f('f1', 'title'), f('f2', 'views', undefined, 'integer')]);
    await waitFor(() => expect(headers()).toContain('title'));
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search' }), { target: { value: 'cat' } });
    await waitFor(() =>
      expect(lastFilter()).toEqual({ _or: [{ id: { _starts_with: 'cat' } }, { title: { _contains: 'cat' } }] }),
    );
    await pause(1000);
    expect(presets.saveUserView).not.toHaveBeenCalled();
  });

  it('offers operators and a number input that fit a number field, and sends a number', async () => {
    renderPage(six());
    await waitFor(() => expect(headers()).toContain('a'));
    openFilters();
    fireEvent.click(screen.getByRole('button', { name: 'Add filter' }));
    fireEvent.change(fieldSelect(), { target: { value: 'views' } });
    expect([...opSelect().options].map((o) => o.value)).toContain('_gte');
    expect([...opSelect().options].map((o) => o.value)).not.toContain('_contains');
    fireEvent.change(opSelect(), { target: { value: '_gte' } });
    const input = screen.getByRole('spinbutton', { name: 'Value' });
    fireEvent.change(input, { target: { value: '10' } });
    await waitFor(() => expect(lastFilter()).toEqual({ views: { _gte: 10 } }));
  });

  it('uses a yes/no choice for a boolean field', async () => {
    renderPage(six());
    await waitFor(() => expect(headers()).toContain('a'));
    openFilters();
    fireEvent.click(screen.getByRole('button', { name: 'Add filter' }));
    fireEvent.change(fieldSelect(), { target: { value: 'done' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Value' }), { target: { value: 'false' } });
    await waitFor(() => expect(lastFilter()).toEqual({ done: { _eq: false } }));
  });

  it('shows the column of a filtered hidden field and removes it with the filter', async () => {
    renderPage(six());
    await waitFor(() => expect(headers()).toContain('a'));
    expect(headers()).not.toContain('Views');
    openFilters();
    fireEvent.click(screen.getByRole('button', { name: 'Add filter' }));
    fireEvent.change(fieldSelect(), { target: { value: 'views' } });
    expect(headers()).toContain('Views');
    fireEvent.click(screen.getByRole('button', { name: 'Remove filter' }));
    expect(headers()).not.toContain('Views');
  });

  it('keeps the column once the user edits the columns', async () => {
    renderPage(six());
    await waitFor(() => expect(headers()).toContain('a'));
    openFilters();
    fireEvent.click(screen.getByRole('button', { name: 'Add filter' }));
    fireEvent.change(fieldSelect(), { target: { value: 'views' } });
    fireEvent.click(screen.getByRole('button', { name: 'Columns' }));
    fireEvent.click(screen.getByRole('button', { name: 'Move Views up' }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove filter' }));
    expect(headers()).toContain('Views');
  });

  it('never offers an unreadable field to filter on', async () => {
    state.unreadable.add('b');
    renderPage(six());
    await waitFor(() => expect(headers()).toContain('a'));
    openFilters();
    fireEvent.click(screen.getByRole('button', { name: 'Add filter' }));
    const names = [...fieldSelect().options].map((o) => o.value);
    expect(names).toContain('a');
    expect(names).not.toContain('b');
  });
});

describe('items list — relation columns (#1256 TB06)', () => {
  const author = { id: 'rel1', manyCollection: 'tasks', manyField: 'author', oneCollection: 'people', type: 'm2o', aliasField: 'author' };
  const tags = { id: 'rel2', manyCollection: 'tasks', manyField: 'tags', oneCollection: 'tags', type: 'm2m', junctionCollection: 'tasks_tags', aliasField: 'tags' };
  const m2oField = { ...f('f1', 'author', 'Author'), interface: 'relation-m2o', display: 'relation', displayOptions: { collection: 'people', displayField: 'name' } };
  const lastParams = () => list.mock.calls.at(-1)![0] as { deep?: unknown };

  beforeEach(() => {
    state.relations = [author, tags];
    state.related = { people: [f('p1', 'name', 'Name'), f('p2', 'email')], tags: [f('t1', 'label', 'Label')] };
    list.mockResolvedValue({
      data: [
        { id: 'r1', status: 'draft', updatedAt: '2026-12-01T00:00:00Z', data: { title: 'x', author: { id: 'u1', name: 'Ada', email: 'a@x' }, tags: [{ id: 't1', label: 'red' }, { id: 't2', label: 'blue' }] } },
      ],
      meta: { total: 1 },
    });
  });

  it('reads an m2o label with the list request, without a request per row', async () => {
    renderPage([m2oField, f('f2', 'title')]);
    await waitFor(() => expect(lastParams().deep).toEqual({ author: { fields: ['id', 'name'] } }));
    await waitFor(() => expect(screen.getByText('Ada')).toBeTruthy());
    expect(detail).not.toHaveBeenCalled();
  });

  it('adds a field of a related collection as a column', async () => {
    renderPage([m2oField, f('f2', 'title')]);
    await waitFor(() => expect(lastParams().deep).toBeDefined());
    fireEvent.click(screen.getByRole('button', { name: 'Columns' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Show Author › email' }));
    expect(headers()).toContain('Author › email');
    await waitFor(() => expect(lastParams().deep).toEqual({ author: { fields: ['email', 'id', 'name'] } }));
    await waitFor(() => expect(screen.getByText('a@x')).toBeTruthy());
    // Sortable through the m2o relation (TB07).
    fireEvent.click(screen.getByRole('button', { name: 'Author › email' }));
    await waitFor(() => expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ sort: ['author.email'] })));
  });

  it('filters through an m2o relation and never offers a to-many one', async () => {
    renderPage([m2oField, f('f2', 'title')]);
    await waitFor(() => expect(lastParams().deep).toBeDefined());
    fireEvent.click(screen.getByRole('button', { name: /^Filters/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Add filter' }));
    const select = screen.getByRole('combobox', { name: 'Field' }) as HTMLSelectElement;
    await waitFor(() => expect([...select.options].map((o) => o.value)).toContain('author.name'));
    expect([...select.options].map((o) => o.value)).not.toContain('tags.label');
    fireEvent.change(select, { target: { value: 'author.name' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Value' }), { target: { value: 'Ad' } });
    await waitFor(() => expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ filter: { 'author.name': { _contains: 'Ad' } } })));
    // The filtered relation field gets its column (decision 3).
    expect(headers()).toContain('Author › Name');
  });

  it('shows a to-many relation as a short list with a count', async () => {
    renderPage([m2oField, f('f2', 'title')]);
    await waitFor(() => expect(lastParams().deep).toBeDefined());
    fireEvent.click(screen.getByRole('button', { name: 'Columns' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Show tags › Label' }));
    await waitFor(() => expect(lastParams().deep).toEqual(expect.objectContaining({ tags: { fields: ['id', 'label'], limit: 26 } })));
    await waitFor(() => expect(screen.getByTestId('to-many-count').textContent).toBe('(2)'));
    expect(screen.getByText('red')).toBeTruthy();
  });

  it('offers nothing through a related collection the user cannot read, or an unreadable field', async () => {
    state.deniedCollections.add('people');
    state.related.tags = [f('t1', 'label', 'Label'), f('t2', 'secret')];
    state.unreadable.add('secret');
    renderPage([m2oField, f('f2', 'title')]);
    await waitFor(() => expect(headers()).toContain('title'));
    fireEvent.click(screen.getByRole('button', { name: 'Columns' }));
    await screen.findByRole('button', { name: 'Show tags › Label' });
    expect(screen.queryByRole('button', { name: /Show Author ›/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Show tags › secret' })).toBeNull();
  });

  it('opens a saved relation column, and drops one whose relation is gone', async () => {
    presets.effective = {
      id: 'p_own',
      sourceScope: 'user',
      collection: 'tasks',
      layoutQuery: {},
      filter: {},
      layoutOptions: { table: { version: 1, columns: ['id', 'author.name', 'gone.name'] } },
    };
    renderPage([m2oField, f('f2', 'title')]);
    await waitFor(() => expect(headers()).toEqual(['', 'id', 'Author › Name']));
    await waitFor(() => expect(screen.getByText('Ada')).toBeTruthy());
  });

  it('opens a saved view that sorts and filters through a now unreadable relation field without them (AC10)', async () => {
    state.unreadable.add('email');
    presets.effective = {
      id: 'p_own',
      sourceScope: 'user',
      collection: 'tasks',
      layoutQuery: { sort: { field: 'author.email', dir: 'asc' } },
      filter: { _and: [{ 'author.email': { _contains: 'a@' } }, { 'author.name': { _eq: 'Ada' } }] },
      layoutOptions: {},
    };
    renderPage([m2oField, f('f2', 'title')]);
    await waitFor(() => expect(screen.getByText('Ada')).toBeTruthy());
    // Never sent through the unreadable related field, not even before the relations load.
    for (const [params] of list.mock.calls as Array<[{ sort?: string[]; filter?: unknown }]>) {
      expect(params.sort).not.toEqual(['author.email']);
      expect(JSON.stringify(params.filter ?? {})).not.toContain('author.email');
    }
    expect(lastParams()).toEqual(expect.objectContaining({ sort: ['-updated_at'], filter: { _and: [{ 'author.name': { _eq: 'Ada' } }] } }));
  });
});
