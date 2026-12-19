// @vitest-environment jsdom
/** Collection setting for manual order (#1256 TB03, AC03). */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const getCollection = vi.fn();
const updateCollection = vi.fn(async (_name: string, _patch: unknown) => ({ data: {} }));
vi.mock('@/lib/api', () => ({
  getApiClient: () => ({ schema: { getCollection, updateCollection } }),
}));

import { ManualSortToggle } from '../manual-sort-toggle';

function renderToggle() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ManualSortToggle collectionName="tasks" />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('ManualSortToggle', () => {
  it('turns manual order on, keeping the other meta keys', async () => {
    getCollection.mockResolvedValue({ data: { name: 'tasks', meta: { pageBlock: true } } });
    renderToggle();
    const box = screen.getByRole('checkbox', { name: 'Manual order' }) as HTMLInputElement;
    await waitFor(() => expect(box.disabled).toBe(false));
    expect(box.checked).toBe(false);
    fireEvent.click(box);
    await waitFor(() =>
      expect(updateCollection).toHaveBeenCalledWith('tasks', { meta: { pageBlock: true, manualSort: true } }),
    );
  });

  it('shows the current setting and can turn it off', async () => {
    getCollection.mockResolvedValue({ data: { name: 'tasks', meta: { manualSort: true } } });
    renderToggle();
    const box = screen.getByRole('checkbox', { name: 'Manual order' }) as HTMLInputElement;
    await waitFor(() => expect(box.checked).toBe(true));
    fireEvent.click(box);
    await waitFor(() => expect(updateCollection).toHaveBeenCalledWith('tasks', { meta: { manualSort: false } }));
  });

  it('says so when saving fails', async () => {
    getCollection.mockResolvedValue({ data: { name: 'tasks', meta: {} } });
    updateCollection.mockRejectedValueOnce(new Error('nope'));
    renderToggle();
    const box = screen.getByRole('checkbox', { name: 'Manual order' }) as HTMLInputElement;
    await waitFor(() => expect(box.disabled).toBe(false));
    fireEvent.click(box);
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Saving failed.'));
  });
});
