// @vitest-environment jsdom
/** The editor labels a field by `label`, falling back to `name`. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import type { FieldResource } from '@lumibase/sdk';

const state = vi.hoisted(() => ({
  search: {} as Record<string, unknown>,
  locales: ['en', 'vi'] as string[],
}));

const FIELDS = [
  { id: 'f_a', name: 'workflow_status', label: 'Workflow state', type: 'string', interface: 'input', sortOrder: 1 },
  { id: 'f_b', name: 'slug', type: 'string', interface: 'input', sortOrder: 2 },
] as unknown as FieldResource[];

const ITEM = {
  id: 'item_1',
  siteId: 'site_1',
  collectionId: 'c1',
  status: 'draft',
  data: { slug: 'hello', workflow_status: 'open' },
  sort: 0,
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

const client = {
  rawRequest,
  request: rawRequest,
  schema: {
    listFields: async () => ({ data: FIELDS }),
    getCollection: async () => ({ data: { meta: { editorialWorkflow: false } } }),
  },
  settings: {
    get: async (key: string) =>
      key === 'locales' ? { data: { value: { supported: state.locales } } } : { data: null },
  },
  site: { get: async () => ({ data: {} }) },
  permissions: { me: async () => ({ data: { admin: true, byKey: {} } }) },
  roles: { list: async () => ({ data: [] }) },
  tm: { upsert: vi.fn(), suggest: vi.fn(async () => ({ data: [] })) },
  items: () => ({
    detail: async () => ({ data: ITEM }),
    listPins: async () => ({ data: { pinnedFields: [] } }),
    listRevisions: async () => ({ data: [] }),
    releasePin: vi.fn(),
    patch: vi.fn(),
    create: vi.fn(),
  }),
};

vi.mock('@/lib/api', () => ({ getApiClient: () => client, hasActiveToken: () => true }));
vi.mock('@/lib/extension-loader', () => ({ getExtension: () => undefined, useExtensionUpdates: () => 0 }));
vi.mock('@/hooks/use-presence', () => ({ useCoEditors: () => ({ coEditors: [], connected: false }) }));
// The editor watches realtime updates of its item (#685).
vi.mock('@/hooks/use-realtime', () => ({ useRealtimeSubscription: () => {} }));
vi.mock('@tanstack/react-router', () => ({
  Link: ({ children }: { children: ReactNode }) => <a>{children}</a>,
  useNavigate: () => vi.fn(),
  useParams: () => ({ collection: 'posts', id: 'item_1' }),
  useSearch: () => state.search,
}));

import { ItemDetailPage } from '../item-detail';

afterEach(() => cleanup());

describe('ItemDetailPage — field labels', () => {
  it('shows the label, keeps the name as a tooltip, and falls back to the name', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <ItemDetailPage />
      </QueryClientProvider>,
    );
    const labelled = await screen.findByText('Workflow state');
    expect(labelled.getAttribute('title')).toBe('workflow_status');
    expect(screen.queryByText('workflow_status')).toBeNull();
    const plain = await screen.findByText('slug');
    expect(plain.getAttribute('title')).toBeNull();
  });
});
