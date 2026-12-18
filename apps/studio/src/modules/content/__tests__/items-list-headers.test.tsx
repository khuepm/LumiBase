// @vitest-environment jsdom
/** Column headers: field labels, the system publication column and sort arrows. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';

const granted = new Set<string>();
const state = vi.hoisted(() => ({ fields: [] as unknown[] }));
const list = vi.fn();
const children = vi.fn();
const getCollection = vi.fn();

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
      listFields: async () => ({ data: state.fields }),
      getCollection,
    },
    items: () => ({ list, tree: { children, move: vi.fn() } }),
  }),
}));
vi.mock('@/lib/use-permissions', () => ({
  usePermissions: () => ({
    isLoading: false,
    isAdmin: false,
    can: (_c: string, action: string) => granted.has(action),
    fieldAllowed: () => true,
  }),
}));
vi.mock('@/hooks/use-realtime', () => ({ useRealtimeSubscription: () => undefined }));
vi.mock('@/modules/presets/api', () => ({
  getEffectivePreset: async () => null,
  saveUserView: async () => null,
  deleteBookmark: async () => null,
  viewDiffers: () => false,
}));
vi.mock('@/modules/presets/bookmark-switcher', () => ({ BookmarkSwitcher: () => null }));
vi.mock('@/modules/presets/save-bookmark-dialog', () => ({ SaveBookmarkDialog: () => null }));
vi.mock('../bulk-raw-editor', () => ({ BulkRawEditor: () => null }));
vi.mock('../export-dialog', () => ({ ExportDialog: () => null }));
vi.mock('../import-dialog', () => ({ ImportDialog: () => null }));

import { ItemsListPage } from '../items-list';

const f = (id: string, name: string, label?: string) => ({ id, name, label, type: 'string', interface: 'input', hidden: false });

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
    const arrows = document.querySelectorAll('thead svg');
    expect(arrows).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'publication' }).querySelector('svg')).not.toBeNull();
  });
});
