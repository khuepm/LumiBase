// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const create = vi.fn();

vi.mock('@/lib/api', () => ({
  getApiClient: () => ({
    apiKeys: { list: vi.fn(async () => ({ data: [] })), create },
    roles: { list: vi.fn(async () => ({ data: [] })), detail: vi.fn() },
    policies: { list: vi.fn(async () => ({ data: [] })), detail: vi.fn() },
  }),
}));

import { ApiKeysPage } from '../api-keys-page';

async function openDialog() {
  // A rejected create keeps the dialog open and needs no key detail.
  create.mockRejectedValue(new Error('stop'));
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <ApiKeysPage />
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByRole('button', { name: 'New API key' }));
  fireEvent.change(screen.getByPlaceholderText('production-sync'), { target: { value: 'ci' } });
  return {
    expires: screen.getByLabelText('Expires'),
    submit: screen.getByRole('button', { name: 'Create' }),
  };
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('site key expiry', () => {
  it.each([
    [undefined, 90],
    ['365', 365],
  ])('sends a preset lifetime (%s → %i days)', async (choice, days) => {
    const { expires, submit } = await openDialog();
    if (choice) fireEvent.change(expires, { target: { value: choice } });
    fireEvent.click(submit);
    await waitFor(() => expect(create).toHaveBeenCalledOnce());
    const sent = (Date.parse(create.mock.calls[0]![0].expiresAt) - Date.now()) / 86_400_000;
    expect(sent).toBeGreaterThan(days - 0.1);
    expect(sent).toBeLessThanOrEqual(days);
  });

  it('blocks a custom expiry until a future date is chosen', async () => {
    const { expires, submit } = await openDialog();
    expect(screen.queryByLabelText('Expiration date (required)')).toBeNull();
    fireEvent.change(expires, { target: { value: 'custom' } });
    expect(submit).toBeDisabled();
    const date = screen.getByLabelText('Expiration date (required)');
    fireEvent.change(date, { target: { value: '2020-01-15' } });
    expect(submit).toBeDisabled();
    fireEvent.change(date, { target: { value: '2099-01-15' } });
    expect(submit).toBeEnabled();
    fireEvent.click(submit);
    await waitFor(() =>
      expect(create).toHaveBeenCalledWith(
        expect.objectContaining({
          expiresAt: new Date(2099, 0, 15, 23, 59, 59, 999).toISOString(),
        }),
      ),
    );
  });

  it('sends null only for the explicit permanent choice', async () => {
    const { expires, submit } = await openDialog();
    fireEvent.change(expires, { target: { value: 'never' } });
    expect(screen.getByText(/works until someone revokes it/)).toBeInTheDocument();
    fireEvent.click(submit);
    await waitFor(() =>
      expect(create).toHaveBeenCalledWith(expect.objectContaining({ expiresAt: null })),
    );
  });
});
