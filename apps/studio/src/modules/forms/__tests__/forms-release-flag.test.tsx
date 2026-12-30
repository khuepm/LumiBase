// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory, createRouter } from '@tanstack/react-router';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';

/** Forms in Studio follow the release flag of the site (E07 R8.1), on the real route tree. */

vi.mock('@/modules/setup/admin-ready-gate', () => ({ AdminReadyGate: ({ children }: { children: ReactNode }) => <>{children}</> }));
vi.mock('@/components/app-shell', () => ({ AppShell: ({ children }: { children: ReactNode }) => <>{children}</> }));

const flags = vi.hoisted(() => ({ value: [] as Array<{ key: string; enabled: boolean }> | 'loading' | 'error', paths: [] as string[] }));
const rawRequest = vi.hoisted(() => vi.fn());
vi.mock('@/lib/api', () => ({
  getApiClient: () =>
    new Proxy({ rawRequest, orgs: { list: async () => [] } } as Record<string, unknown>, {
      get: (target, prop) => target[prop as string] ?? new Proxy(vi.fn().mockResolvedValue({ data: [] }), { get: (t, p) => (p in t ? Reflect.get(t, p) : vi.fn().mockResolvedValue({ data: [] })) }),
    }),
  getActiveToken: () => 'token',
  getSessionGeneration: () => 0,
  getActiveSite: () => 'site_1',
  hasActiveToken: () => true,
  clearActiveToken: vi.fn(),
  logout: vi.fn(),
  getApiBaseUrl: () => 'http://localhost:1989',
}));

import { router as appRouter } from '@/router';
import { FormTriggerSelect } from '@/modules/automation/form-trigger-select';

beforeEach(() => {
  flags.paths = [];
  rawRequest.mockReset().mockImplementation(async (path: string) => {
    flags.paths.push(path);
    if (path !== '/api/v1/release-flags') return { data: [] };
    if (flags.value === 'loading') return new Promise(() => undefined);
    if (flags.value === 'error') throw new Error('offline');
    return { data: flags.value };
  });
});
afterEach(cleanup);

const client = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });
function renderAt(path: string) {
  const router = createRouter({ routeTree: appRouter.routeTree, history: createMemoryHistory({ initialEntries: [path] }) });
  render(
    <QueryClientProvider client={client()}>
      {/* eslint-disable-next-line @typescript-eslint/no-explicit-any */}
      <RouterProvider router={router as any} />
    </QueryClientProvider>,
  );
}
const ON = [{ key: 'forms', enabled: true }];
const OFF = [{ key: 'forms', enabled: false }];
const asked = () => flags.paths.filter((p) => p.startsWith('/api/v1/forms'));

describe.each(['/settings/forms', '/my-admin/settings/forms'])('%s', (path) => {
  it('shows Forms and its navigation entry while the flag is on', async () => {
    flags.value = ON;
    renderAt(path);
    expect(await screen.findByRole('heading', { name: 'Forms', level: 1 }, { timeout: 10_000 })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Forms' })).toHaveAttribute('aria-current', 'page');
  }, 15_000);

  it.each([['off', OFF], ['unreleased', []], ['unreadable', 'error' as const]])('is not found and not linked while the flag is %s', async (_label, value) => {
    flags.value = value;
    renderAt(path);
    expect(await screen.findByText('Not Found', {}, { timeout: 10_000 })).toBeInTheDocument();
    expect(await screen.findByRole('link', { name: 'Members & newsletters' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Forms' })).toBeNull();
    expect(asked()).toEqual([]);
  }, 15_000);
});

it('does not call the address missing while the flags are still loading', async () => {
  flags.value = 'loading';
  renderAt('/settings/forms');
  expect(await screen.findByRole('status', { name: 'Loading page' }, { timeout: 10_000 })).toBeInTheDocument();
  expect(screen.queryByText('Not Found')).toBeNull();
}, 15_000);

describe('the form trigger of a flow', () => {
  const show = (value: unknown, onChange = vi.fn()) => {
    render(
      <QueryClientProvider client={client()}>
        <FormTriggerSelect value={value} onChange={onChange} />
      </QueryClientProvider>,
    );
    return onChange;
  };

  it('is offered while the flag is on', async () => {
    flags.value = ON;
    show(undefined);
    expect(await screen.findByLabelText('Form submission')).toBeInTheDocument();
  });

  it('is not offered while the flag is off', async () => {
    flags.value = OFF;
    show(undefined);
    await waitFor(() => expect(flags.paths).toContain('/api/v1/release-flags'));
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByLabelText('Form submission')).toBeNull();
    expect(asked()).toEqual([]);
  });

  it('can still be removed from a flow that has it while the flag is off', async () => {
    flags.value = OFF;
    const onChange = show('contact');
    const select = await screen.findByLabelText('Form submission');
    expect(select).toHaveValue('contact');
    fireEvent.change(select, { target: { value: '' } });
    expect(onChange).toHaveBeenCalledWith(undefined);
  });
});
