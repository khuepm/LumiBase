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
  useTranslation: () => ({
    t: (_k: string, fallback?: string, vars?: Record<string, unknown>) =>
      (fallback ?? _k).replace(/\{\{(\w+)\}\}/g, (_m, name: string) => String(vars?.[name] ?? '')),
  }),
}));

import { MarketplacePage } from '../marketplace-page';

const SHA = 'a'.repeat(64);
const row = { version: '1.0.0', marketplaceSlug: 'my-hook', publisher: 'acme', bundleSha256: SHA, publishedAt: null };
const APPROVED = [
  { ...row, id: 'ext_1', name: 'My Hook' },
  { ...row, id: 'ext_2', name: 'Live Hook', publishedAt: '2026-12-01T00:00:00.000Z' },
];
const LIST = '/api/v1/marketplace/submissions?status=approved&published=false&perPage=100&page=';
const respond = (path: string) =>
  Promise.resolve({ data: path === `${LIST}1` ? APPROVED : [], meta: { page: 1, perPage: 100, total: 2, totalPages: 1 } });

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

    // Free until a row is picked; then locked to the slug the row was submitted with.
    expect(screen.getByPlaceholderText('my-extension')).not.toHaveAttribute('readonly');
    fireEvent.change(screen.getByLabelText('Extension to publish'), { target: { value: 'ext_1' } });
    expect(screen.getByPlaceholderText('my-extension')).toHaveValue('my-hook');
    expect(screen.getByPlaceholderText('my-extension')).toHaveAttribute('readonly');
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

  // No empty dropdown (AGENTS.md, UI rules): each case with nothing to pick.
  describe('with nothing to pick', () => {
    const open = async () => {
      renderPage();
      fireEvent.click(await screen.findByRole('button', { name: /publish extension/i }));
      return screen.findByLabelText('Extension to publish');
    };
    const onlyOption = (select: HTMLElement) => {
      const options = Array.from(select.querySelectorAll('option'));
      expect(options).toHaveLength(1);
      expect(options[0]).toBeDisabled();
      return options[0]!.textContent;
    };

    it('shows a disabled "No item" entry and says how to get one when nothing is approved', async () => {
      rawRequest.mockImplementation(() => Promise.resolve({ data: [], meta: { total: 0, totalPages: 0 } }));
      const select = await open();
      await screen.findByText(/No approved submissions are waiting to be published/);
      expect(select).toBeDisabled();
      expect(onlyOption(select)).toBe('No item');
      expect(screen.getByText(/submissions\/:id\/review/)).toBeInTheDocument();
    });

    it('shows a disabled "Loading…" entry while the list loads', async () => {
      rawRequest.mockImplementation((path: string) => (path.startsWith(LIST) ? new Promise(() => undefined) : respond(path)));
      const select = await open();
      expect(select).toBeDisabled();
      expect(onlyOption(select)).toBe('Loading…');
    });

    it('shows a disabled "No item" entry next to the error when the list fails', async () => {
      rawRequest.mockImplementation((path: string) => (path.startsWith(LIST) ? Promise.reject(new Error('Forbidden')) : respond(path)));
      const select = await open();
      expect(await screen.findByRole('alert')).toHaveTextContent('Forbidden');
      expect(select).toBeDisabled();
      expect(onlyOption(select)).toBe('No item');
    });
  });

  it('reads every page of approved submissions', async () => {
    const page = (n: number) => ({
      data: [{ ...row, id: `ext_p${n}`, name: `Page ${n} Hook` }],
      meta: { page: n, perPage: 100, total: 3, totalPages: 3 },
    });
    rawRequest.mockImplementation((path: string) =>
      Promise.resolve(path.startsWith(LIST) ? page(Number(path.slice(LIST.length))) : { data: [] }),
    );
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /publish extension/i }));
    for (const n of [1, 2, 3]) await screen.findByRole('option', { name: `Page ${n} Hook 1.0.0` });
    expect(rawRequest.mock.calls.filter(([path]) => String(path).startsWith(LIST))).toHaveLength(3);
  });

  it('says how many approved submissions are past the pages it reads', async () => {
    rawRequest.mockImplementation((path: string) =>
      Promise.resolve(
        path.startsWith(LIST)
          ? { data: [{ ...row, id: `ext_${path.slice(LIST.length)}`, name: 'Hook' }], meta: { total: 1500, totalPages: 15 } }
          : { data: [] },
      ),
    );
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /publish extension/i }));
    expect(await screen.findByText(/1490 more approved submissions are not listed here/)).toBeInTheDocument();
    expect(rawRequest.mock.calls.filter(([path]) => String(path).startsWith(LIST))).toHaveLength(10);
  });
});
