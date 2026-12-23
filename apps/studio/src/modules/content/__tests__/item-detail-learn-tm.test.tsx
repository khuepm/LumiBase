// @vitest-environment jsdom
/**
 * Learn-on-save without `lumibase_translation_memory:create` (round 3): the
 * editor is told once per open editor that their translations are not added
 * to translation memory, not again on every save.
 */
import { registryOf } from '@/test/language-registry';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { FieldResource } from '@lumibase/sdk';

const FIELDS = [
  { id: 'f_title', name: 'title', type: 'json', interface: 'translatable-text', translatable: true, sortOrder: 1 },
] as unknown as FieldResource[];

const ITEM = {
  id: 'item_1',
  siteId: 'site_1',
  collectionId: 'c1',
  status: 'draft',
  data: { title: { en: 'Hello', vi: 'Xin chào' } },
  sort: 0,
  version: 1,
  editorialState: null,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  publishAt: null,
  unpublishAt: null,
};

const rawRequest = vi.fn(async (path: string) => {
  if (path.startsWith('/api/v1/ai/reviews/rollout')) return { data: { collection: 'posts', mode: 'off' } };
  return { data: {} };
});

const grant = (collection: string, action: string) => ({ collection, action, rule: null, fields: ['*'], presets: {}, validation: {} });
const patch = vi.fn(async (_id: string, body: { data?: Record<string, unknown> }) => ({ data: { ...ITEM, data: { ...ITEM.data, ...body.data }, version: 2 } }));
const upsert = vi.fn();

const client = {
  rawRequest,
  request: rawRequest,
  schema: {
    listFields: async () => ({ data: FIELDS }),
    getCollection: async () => ({ data: { meta: { editorialWorkflow: false } } }),
  },
  // `translations.learnTm` unset: learning is on.
  settings: { get: async () => ({ data: null }) },
  languages: { get: async () => ({ data: registryOf(['en', 'vi']) }) },
  site: { get: async () => ({ data: {} }) },
  // May edit posts, may NOT add translation-memory entries.
  permissions: {
    me: async () => ({
      data: { admin: false, byKey: { 'posts::read': grant('posts', 'read'), 'posts::update': grant('posts', 'update') }, roles: [], policies: [] },
    }),
  },
  roles: { list: async () => ({ data: [] }) },
  tm: { upsert, suggest: vi.fn(async () => ({ data: [] })), lookup: vi.fn(async () => ({ data: { match: null } })) },
  items: () => ({
    detail: async () => ({ data: ITEM }),
    listPins: async () => ({ data: { pinnedFields: [] } }),
    listRevisions: async () => ({ data: [] }),
    releasePin: vi.fn(),
    patch,
    create: vi.fn(),
  }),
};

vi.mock('@/lib/api', () => ({ getApiClient: () => client, hasActiveToken: () => true }));
vi.mock('@/lib/extension-loader', () => ({ getExtension: () => undefined, useExtensionUpdates: () => 0 }));
vi.mock('@/hooks/use-presence', () => ({ useCoEditors: () => ({ coEditors: [], connected: false }) }));
vi.mock('@/hooks/use-realtime', () => ({ useRealtimeSubscription: () => {} }));
vi.mock('@tanstack/react-router', () => ({
  Link: ({ children }: { children: ReactNode }) => <a>{children}</a>,
  useNavigate: () => vi.fn(),
  useParams: () => ({ collection: 'posts', id: 'item_1' }),
  useSearch: () => ({ locale: 'vi', field: 'title' }),
}));

import { ItemDetailPage } from '../item-detail';

afterEach(() => cleanup());

const saveButton = () =>
  screen.getAllByRole('button').find((b) => b.getAttribute('aria-label') !== 'Save options' && /save/i.test(b.textContent ?? ''))!;

describe('ItemDetailPage — Learn-TM notice without permission', () => {
  it('says once that translations are not added to translation memory, not on every save', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <ItemDetailPage />
      </QueryClientProvider>,
    );
    const target = await screen.findByLabelText('title target (vi)');

    fireEvent.change(target, { target: { value: 'Xin chào bạn' } });
    fireEvent.click(saveButton());
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
    expect(await screen.findByTestId('learn-tm-notice')).toHaveTextContent(/do not have permission to add entries/);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByTestId('learn-tm-notice')).toBeNull();

    // A second save in the same editor: the notice does not come back.
    fireEvent.change(await screen.findByLabelText('title target (vi)'), { target: { value: 'Xin chào các bạn' } });
    await waitFor(() => expect(saveButton()).not.toBeDisabled());
    fireEvent.click(saveButton());
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(2));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByTestId('learn-tm-notice')).toBeNull();
    expect(upsert).not.toHaveBeenCalled();
  });
});
