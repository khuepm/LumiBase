// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { FieldResource } from '@lumibase/sdk';

const detail = vi.fn();
const list = vi.fn();
vi.mock('@/lib/api', () => ({ getApiClient: () => ({ items: () => ({ detail, list }) }) }));

import { RelationM2OInterface } from '../interfaces/relation-m2o';

const field = {
  id: 'f1', collectionId: 'c', name: 'workflow_status', type: 'string', interface: 'relation-m2o',
  options: { collection: 'statuses', displayField: 'name' },
} as unknown as FieldResource;

function mount(value: string | null) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <RelationM2OInterface field={field} value={value} onChange={() => {}} />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  detail.mockReset();
  list.mockReset();
});

describe('relation-m2o picker', () => {
  it('shows the name of the saved value without opening the picker', async () => {
    detail.mockResolvedValue({ data: { id: 'st_review_0001', data: { name: 'In review' } } });
    mount('st_review_0001');
    await waitFor(() => expect(screen.getByRole('button').textContent).toContain('In review'));
    expect(detail).toHaveBeenCalledWith('st_review_0001');
    expect(list).not.toHaveBeenCalled();
  });

  it('keeps the name when the saved value is not on the first page of options', async () => {
    detail.mockResolvedValue({ data: { id: 'st_review_0001', data: { name: 'In review' } } });
    list.mockResolvedValue({ data: [{ id: 'st_todo_0001', data: { name: 'To do' } }] });
    mount('st_review_0001');
    await waitFor(() => expect(screen.getAllByRole('button')[0]!.textContent).toContain('In review'));
    fireEvent.click(screen.getAllByRole('button')[0]!);
    await waitFor(() => expect(screen.getByText('To do')).toBeTruthy());
    expect(screen.getAllByRole('button')[0]!.textContent).toContain('In review');
  });

  it('falls back to the short id when the related item cannot be read', async () => {
    detail.mockRejectedValue(new Error('forbidden'));
    mount('st_review_0001');
    await waitFor(() => expect(detail).toHaveBeenCalled());
    expect(screen.getByRole('button').textContent).toContain('st_revie…');
  });

  it('reads nothing while no value is set', () => {
    mount(null);
    expect(screen.getByRole('button').textContent).toContain('Pick a statuses…');
    expect(detail).not.toHaveBeenCalled();
  });

  it('survives `collection` going from empty to set and back (hooks order)', () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const withCollection = (collection: string | undefined) =>
      ({ ...field, options: { collection, displayField: 'name' } }) as unknown as FieldResource;
    const ui = (f: FieldResource) => (
      <QueryClientProvider client={client}>
        <RelationM2OInterface field={f} value={null} onChange={() => {}} />
      </QueryClientProvider>
    );
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { rerender } = render(ui(withCollection(undefined)));
    expect(screen.getByText(/Missing `meta.options.collection`/)).toBeTruthy();
    rerender(ui(withCollection('statuses')));
    expect(screen.getByRole('button').textContent).toContain('Pick a statuses…');
    rerender(ui(withCollection(undefined)));
    expect(screen.getByText(/Missing `meta.options.collection`/)).toBeTruthy();
    errors.mockRestore();
  });
});
