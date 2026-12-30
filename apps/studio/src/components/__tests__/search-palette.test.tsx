// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const request = vi.fn();
vi.mock('@/lib/api', () => ({ getApiClient: () => ({ request }) }));
vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => vi.fn(),
  useRouterState: () => ({ location: { pathname: '/admin' } }),
}));

import { SearchPalette } from '../search-palette';

const answer = (meta: Record<string, unknown>) =>
  request.mockResolvedValue({
    data: [{ _collection: 'articles', id: 'a', _title: 'Ha Noi' }],
    meta: { query: 'ha', limit: 20, offset: 0, totalHits: 1, liveChecked: true, ...meta },
  });

async function searchFor(text: string) {
  Element.prototype.scrollIntoView ??= () => undefined;
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <SearchPalette open onClose={() => undefined} />
    </QueryClientProvider>,
  );
  fireEvent.change(screen.getByRole('textbox'), { target: { value: text } });
  await screen.findByText('Ha Noi');
}

afterEach(() => {
  cleanup();
  request.mockReset();
});

describe('SearchPalette', () => {
  it('says which collections are missing from the results', async () => {
    answer({ failedCollections: ['pages'] });
    await searchFor('ha');
    expect(screen.getByRole('status')).toHaveTextContent('pages');
  });

  it('says nothing when every collection answered', async () => {
    answer({});
    await searchFor('ha');
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });
});
