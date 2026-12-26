// @vitest-environment jsdom
/** Translation completeness badges in the collection list (#1362). */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';

const granted = new Set<string>();
const langs = vi.hoisted(() => ({ list: [] as Array<{ code: string; name: string; direction: string; enabled: boolean; fallback: string[] }> }));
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
    languages: { get: async () => ({ data: { version: 1, defaultLanguage: 'en', languages: langs.list, supported: langs.list.filter((l) => l.enabled).map((l) => l.code) } }) },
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

const lang = (code: string, name: string, enabled = true) => ({ code, name, direction: 'ltr', enabled, fallback: [] });
const field = (name: string, translatable: boolean) => ({ id: `f_${name}`, name, label: name, type: translatable ? 'json' : 'string', interface: 'input', hidden: false, translatable });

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
  granted.clear();
  granted.add('read');
  langs.list = [lang('en', 'English'), lang('vi', 'Vietnamese'), lang('fr', 'French', false)];
  getCollection.mockResolvedValue({ data: { name: 'tasks', meta: {} } });
  list.mockResolvedValue({
    data: [
      { id: 'item_one_x', status: 'draft', updatedAt: '2026-12-01T00:00:00Z', data: { title: { en: 'Hello', vi: 'Xin chào' }, body: { en: 'Body' }, code: 'A1' } },
    ],
    meta: { total: 1 },
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('items list — translation badges', () => {
  it('shows one badge per enabled language, by default, before "updated"', async () => {
    renderPage([field('title', true), field('body', true), field('code', false)]);
    const en = await screen.findByRole('link', { name: 'English: 100% of translatable fields filled' });
    const vi_ = screen.getByRole('link', { name: 'Vietnamese: 50% of translatable fields filled' });
    expect(en.textContent).toBe('en 100%');
    expect(en.className).toContain('text-emerald-600');
    expect(vi_.className).toContain('text-amber-600');
    // A disabled language is not served, so it gets no badge.
    expect(screen.queryByRole('link', { name: /French/ })).toBeNull();
    const h = headers();
    expect(h.indexOf('translations')).toBe(h.indexOf('updated') - 1);
  });

  it('counts only the translatable fields the caller can read', async () => {
    state.unreadable.add('body');
    renderPage([field('title', true), field('body', true)]);
    expect(await screen.findByRole('link', { name: 'Vietnamese: 100% of translatable fields filled' })).toBeTruthy();
  });

  it('is not offered without a translatable field, or with one language', async () => {
    renderPage([field('code', false)]);
    await waitFor(() => expect(headers()).toContain('updated'));
    expect(headers()).not.toContain('translations');
    cleanup();
    langs.list = [lang('en', 'English'), lang('vi', 'Vietnamese', false)];
    renderPage([field('title', true)]);
    await waitFor(() => expect(headers()).toContain('updated'));
    expect(headers()).not.toContain('translations');
  });

  it('collapses languages past the fourth into "+N"', async () => {
    langs.list = ['en', 'vi', 'fr', 'de', 'ja', 'ko'].map((c) => lang(c, c.toUpperCase()));
    renderPage([field('title', true)]);
    await screen.findByRole('link', { name: 'EN: 100% of translatable fields filled' });
    expect(screen.queryByRole('link', { name: /^JA:/ })).toBeNull();
    expect(screen.getByText('+2').getAttribute('title')).toBe('JA: 0% of translatable fields filled\nKO: 0% of translatable fields filled');
  });
});
