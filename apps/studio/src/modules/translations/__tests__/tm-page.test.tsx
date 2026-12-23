// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

/**
 * Translation memory manager tests (studio-ops-ui task 2.2; translation-memory-ui Req 1–2).
 *
 * **Validates: Requirements 2.2, 2.3, 2.4**
 */

const tm = {
  list: vi.fn(),
  upsert: vi.fn(),
  update: vi.fn(),
  delete: vi.fn(),
  lookupWithMeta: vi.fn(),
  translate: vi.fn(),
};
/** Grants of the signed-in principal (round 2: the page asks the permission bundle). */
const granted = new Set<string>();
const grantAll = () => {
  granted.clear();
  for (const key of ['lumibase_translation_memory::read', 'lumibase_translation_memory::create', 'lumibase_translation_memory::update', 'lumibase_translation_memory::delete', 'lumibase_machine_translation::create']) granted.add(key);
};

vi.mock('@/lib/api', () => ({
  getApiClient: () => ({ tm }),
}));
vi.mock('@/lib/use-permissions', () => ({
  usePermissions: () => ({ isLoading: false, isAdmin: false, can: (collection: string, action: string) => granted.has(`${collection}::${action}`) }),
}));

import { TranslationMemoryPage } from '../tm-page';

function renderPage() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <TranslationMemoryPage />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  tm.list.mockResolvedValue({ data: [], meta: { total: 0, limit: 25, offset: 0 } });
  tm.upsert.mockResolvedValue({ data: { id: 'tm_1' } });
  tm.lookupWithMeta.mockResolvedValue({ match: { targetText: 'Xin chào', similarity: 92, source: 'human' }, limited: false, threshold: 75 });
  grantAll();
  tm.translate.mockResolvedValue({ data: { translated: '[echo:vi] Hello', provider: 'echo' } });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('TranslationMemoryPage', () => {
  it('upserts an entry with the form payload (Req 2.2)', async () => {
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /add entry/i }));

    fireEvent.change(screen.getByLabelText('Entry source text'), { target: { value: 'Hello' } });
    fireEvent.change(screen.getByLabelText('Entry target text'), { target: { value: 'Xin chào' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save entry' }));

    await waitFor(() => {
      expect(tm.upsert).toHaveBeenCalledWith({
        sourceLang: 'en',
        targetLang: 'vi',
        sourceText: 'Hello',
        targetText: 'Xin chào',
        source: 'human',
      });
    });
  });

  it('renders the fuzzy lookup match (Req 2.3)', async () => {
    renderPage();
    fireEvent.change(await screen.findByLabelText('Lookup query'), {
      target: { value: 'Hello' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Lookup' }));

    expect(await screen.findByText('Xin chào')).toBeInTheDocument();
    expect(screen.getByText('similarity 92%')).toBeInTheDocument();
    expect(tm.lookupWithMeta).toHaveBeenCalledWith({ query: 'Hello', sourceLang: 'en', targetLang: 'vi' });
  });

  it('renders the translate pipeline result (Req 2.4)', async () => {
    renderPage();
    fireEvent.change(await screen.findByLabelText('Translate text'), {
      target: { value: 'Hello' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Translate' }));

    expect(await screen.findByText(/\[echo:vi\] Hello/)).toBeInTheDocument();
    expect(tm.translate).toHaveBeenCalledWith({ text: 'Hello', from: 'en', to: 'vi' });
  });

  it('says when the lookup searched only part of the memory (round 2)', async () => {
    tm.lookupWithMeta.mockResolvedValue({ match: null, limited: true, threshold: 75 });
    renderPage();
    fireEvent.change(await screen.findByLabelText('Lookup query'), { target: { value: 'Hello' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lookup' }));
    expect(await screen.findByTestId('tm-lookup-limited')).toBeInTheDocument();
  });

  it('without the read grant: a permission message and no request (round 2)', async () => {
    granted.clear();
    renderPage();
    expect(await screen.findByTestId('tm-page-forbidden')).toBeInTheDocument();
    expect(tm.list).not.toHaveBeenCalled();
  });

  it('read-only: no add, edit, delete or translate controls (round 2)', async () => {
    granted.clear();
    granted.add('lumibase_translation_memory::read');
    tm.list.mockResolvedValue({ data: [{ id: 'tm_1', sourceLang: 'en', targetLang: 'vi', sourceText: 'Hi', targetText: 'Chào', quality: 100, source: 'human', provider: null }], meta: { total: 1 } });
    renderPage();
    expect(await screen.findByText('Chào')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /add entry/i })).toBeNull();
    expect(screen.queryByLabelText('Translate text')).toBeNull();
    expect(screen.queryByLabelText('Edit TM entry tm_1')).toBeNull();
    expect(screen.queryByLabelText('Delete TM entry tm_1')).toBeNull();
    expect(screen.getByLabelText('Lookup query')).toBeInTheDocument();
  });
});
