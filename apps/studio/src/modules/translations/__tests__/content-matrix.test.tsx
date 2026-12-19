// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { registryOf } from '@/test/language-registry';

/** Item × language matrix on the Translations page (#1164 LM8). */

const languagesGet = vi.fn();
const listCollections = vi.fn();
const listFields = vi.fn();
const list = vi.fn();
const items = vi.fn(() => ({ list }));

vi.mock('@/lib/api', () => ({
  getApiClient: () => ({ languages: { get: languagesGet }, schema: { listCollections, listFields }, items }),
}));
vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, params, search, to: _to, ...rest }: { children: ReactNode; params: { collection: string; id: string }; search: { locale: string }; to: string }) => (
    <a href={`/content/${params.collection}/${params.id}?locale=${search.locale}`} {...rest}>
      {children}
    </a>
  ),
}));

import { ContentMatrix } from '../content-matrix';

function renderMatrix() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ContentMatrix />
    </QueryClientProvider>,
  );
}

const translatable = (name: string) => ({ id: name, name, type: 'string', interface: 'input', translatable: true });

beforeEach(() => {
  for (const mock of [languagesGet, listCollections, listFields, list]) mock.mockReset();
  languagesGet.mockResolvedValue({ data: registryOf(['en', 'vi']) });
  listCollections.mockResolvedValue({ data: [{ name: 'posts' }, { name: 'tags' }] });
  listFields.mockImplementation(async (collection: string) => ({
    data: collection === 'posts' ? [translatable('title'), translatable('summary')] : [{ id: 'n', name: 'name', type: 'string', interface: 'input' }],
  }));
  list.mockResolvedValue({
    data: [
      { id: 'p1', data: { title: { en: 'Hello', vi: 'Xin chào' }, summary: { en: 'Short' } } },
      { id: 'p2', data: { title: { en: 'Second' } } },
    ],
    meta: { total: 2, limit: 25, offset: 0 },
  });
});
afterEach(cleanup);

describe('ContentMatrix', () => {
  it('shows one row per item and the share filled per language', async () => {
    renderMatrix();
    const cell = await screen.findByRole('link', { name: 'Hello, vi: 50%' });
    expect(cell.textContent).toBe('50%');
    expect(screen.getByRole('link', { name: 'Hello, en: 100%' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Second, en: 50%' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Second, vi: 0%' })).toBeTruthy();
    expect(screen.getByText('Showing 2 of 2 items.')).toBeTruthy();
  });

  it('a cell opens the item editor on that language', async () => {
    renderMatrix();
    const cell = await screen.findByRole('link', { name: 'Hello, vi: 50%' });
    expect(cell.getAttribute('href')).toBe('/content/posts/p1?locale=vi');
  });

  it('explains a collection with nothing to translate instead of an empty table', async () => {
    renderMatrix();
    await screen.findByRole('link', { name: 'Hello, vi: 50%' });
    fireEvent.change(screen.getByLabelText('Collection'), { target: { value: 'tags' } });
    expect(await screen.findByText('This collection has no translatable fields.')).toBeTruthy();
    expect(screen.queryByRole('table')).toBeNull();
    expect(items).not.toHaveBeenCalledWith('tags');
  });

  it('never shows an empty collection picker', async () => {
    listCollections.mockResolvedValue({ data: [] });
    renderMatrix();
    await waitFor(() => expect(screen.getByRole('option', { name: 'No collection' })).toBeTruthy());
    expect((screen.getByRole('option', { name: 'No collection' }) as HTMLOptionElement).disabled).toBe(true);
  });

  it('says so when the site has no languages', async () => {
    languagesGet.mockResolvedValue({ data: registryOf([]) });
    renderMatrix();
    expect(await screen.findByText('This site has no languages yet. Add one in Settings → Languages.')).toBeTruthy();
  });

  it('reports a failed load', async () => {
    list.mockRejectedValue(new Error('boom'));
    renderMatrix();
    expect((await screen.findByRole('alert')).textContent).toBe('Could not load the items.');
  });
});
