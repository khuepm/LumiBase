// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

/**
 * Marketplace publish dialog tests (studio-ops-ui task 3.2).
 *
 * **Validates: Requirements 3.1, 3.2**
 */

const rawRequest = vi.hoisted(() => vi.fn());

vi.mock('@/lib/api', () => ({
  getApiClient: () => ({
    extensions: {
      list: vi.fn().mockResolvedValue({ data: [{ id: 'installed_1', name: 'Installed Hook' }] }),
    },
    rawRequest,
  }),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (_k: string, fallback?: string) => fallback ?? _k }),
}));

import { MarketplacePage } from '../marketplace-page';

const SHA = 'a'.repeat(64);
const row = { version: '1.0.0', marketplaceSlug: 'my-hook', publisher: 'acme', bundleSha256: SHA, publishedAt: null };
const APPROVED = [
  { ...row, id: 'ext_1', name: 'My Hook' },
  { ...row, id: 'ext_2', name: 'Live Hook', publishedAt: '2026-12-01T00:00:00.000Z' },
];
const respond = (path: string) =>
  Promise.resolve({ data: path === '/api/v1/marketplace/submissions?status=approved&published=false&perPage=100' ? APPROVED : [] });

function renderPage() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <MarketplacePage />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  rawRequest.mockImplementation(respond);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('Marketplace publish', () => {
  it('submits the publish payload (Req 3.1)', async () => {
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /publish extension/i }));

    await screen.findByRole('option', { name: 'My Hook 1.0.0' });
    fireEvent.change(screen.getByLabelText('Extension to publish'), {
      target: { value: 'ext_1' },
    });
    fireEvent.change(screen.getByPlaceholderText('my-extension'), {
      target: { value: 'my-hook' },
    });
    fireEvent.change(screen.getByLabelText(/^Publisher \*/), { target: { value: 'acme' } });
    fireEvent.change(screen.getByLabelText(/Publisher key id/), { target: { value: 'key_1' } });
    fireEvent.change(screen.getByLabelText(/Bundle signature/), { target: { value: 'sig==' } });
    fireEvent.change(screen.getByLabelText(/Bundle SHA-256/), { target: { value: SHA } });
    fireEvent.click(screen.getByRole('button', { name: 'Publish to catalog' }));

    await waitFor(() => {
      const call = rawRequest.mock.calls.find(([path]) => path === '/api/v1/marketplace/publish');
      expect(call).toBeDefined();
      expect(JSON.parse((call![1] as RequestInit).body as string)).toEqual({
        extensionId: 'ext_1',
        marketplaceSlug: 'my-hook',
        publisher: 'acme',
        signature: 'sig==',
        signatureAlg: 'ed25519',
        publisherKeyId: 'key_1',
        bundleSha256: SHA,
      });
    });
  });

  it('offers approved, unpublished catalog rows and fills in what they carry', async () => {
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /publish extension/i }));
    await screen.findByRole('option', { name: 'My Hook 1.0.0' });
    expect(screen.queryByRole('option', { name: /Live Hook|Installed Hook/ })).toBeNull();

    fireEvent.change(screen.getByLabelText('Extension to publish'), { target: { value: 'ext_1' } });
    expect(screen.getByPlaceholderText('my-extension')).toHaveValue('my-hook');
    expect(screen.getByLabelText(/^Publisher \*/)).toHaveValue('acme');
    expect(screen.getByLabelText(/Bundle SHA-256/)).toHaveValue(SHA);
  });

  it('shows the backend error inline (Req 3.2)', async () => {
    rawRequest.mockImplementation((path: string) =>
      path === '/api/v1/marketplace/publish'
        ? Promise.reject(new Error('Extension not found'))
        : respond(path),
    );
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /publish extension/i }));

    await screen.findByRole('option', { name: 'My Hook 1.0.0' });
    fireEvent.change(screen.getByLabelText('Extension to publish'), {
      target: { value: 'ext_1' },
    });
    fireEvent.change(screen.getByPlaceholderText('my-extension'), {
      target: { value: 'my-hook' },
    });
    fireEvent.change(screen.getByLabelText(/^Publisher \*/), { target: { value: 'acme' } });
    fireEvent.change(screen.getByLabelText(/Publisher key id/), { target: { value: 'key_1' } });
    fireEvent.change(screen.getByLabelText(/Bundle signature/), { target: { value: 'sig==' } });
    fireEvent.change(screen.getByLabelText(/Bundle SHA-256/), { target: { value: SHA } });
    fireEvent.click(screen.getByRole('button', { name: 'Publish to catalog' }));

    expect(await screen.findByText('Extension not found')).toBeInTheDocument();
  });
});
