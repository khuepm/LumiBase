// @vitest-environment jsdom
/**
 * The "newer version saved by someone else" banner: publishing bumps the item
 * version without touching its content, and must not read as a conflict; a
 * content change made elsewhere still must.
 */
import { registryOf } from '@/test/language-registry';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import type { FieldResource } from '@lumibase/sdk';

const FIELDS = [
  { id: 'f_title', name: 'title', type: 'json', interface: 'translatable-text', translatable: true, sortOrder: 1 },
] as unknown as FieldResource[];

const BASE = {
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

let current: Record<string, unknown> = BASE;

const rawRequest = vi.fn(async (path: string) => {
  if (path.startsWith('/api/v1/ai/reviews/rollout')) return { data: { collection: 'posts', mode: 'off' } };
  return { data: {} };
});

const grant = (collection: string, action: string) => ({ collection, action, rule: null, fields: ['*'], presets: {}, validation: {} });
const patch = vi.fn(async (_id: string, body: { data?: Record<string, unknown> }) => ({ data: { ...BASE, data: { ...BASE.data, ...body.data }, version: 2 } }));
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
  permissions: {
    me: async () => ({
      data: { admin: false, byKey: { 'posts::read': grant('posts', 'read'), 'posts::update': grant('posts', 'update') }, roles: [], policies: [] },
    }),
  },
  roles: { list: async () => ({ data: [] }) },
  tm: { upsert, suggest: vi.fn(async () => ({ data: [] })), lookup: vi.fn(async () => ({ data: { match: null } })) },
  items: () => ({
    detail: async () => ({ data: current }),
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

const BANNER = /newer version of this item was saved by someone else/;

async function openThenReceive(next: Record<string, unknown>) {
  current = BASE;
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <ItemDetailPage />
    </QueryClientProvider>,
  );
  await screen.findByLabelText('title target (vi)');
  current = next;
  await act(async () => {
    await qc.invalidateQueries({ queryKey: ['item', 'posts', 'item_1'] });
  });
}

describe('ItemDetailPage — stale draft banner', () => {
  it('stays away when only the publication state moved', async () => {
    await openThenReceive({ ...BASE, version: 2, status: 'published', publishedAt: '2026-01-02T00:00:00Z' });
    expect(await screen.findByRole('button', { name: 'Unpublish' })).toBeInTheDocument();
    expect(screen.queryByText(BANNER)).toBeNull();
  });

  it('shows when someone else changed the content', async () => {
    await openThenReceive({ ...BASE, version: 2, data: { title: { en: 'Hello there', vi: 'Xin chào' } } });
    await waitFor(() => expect(screen.getByText(BANNER)).toBeInTheDocument());
  });
});
