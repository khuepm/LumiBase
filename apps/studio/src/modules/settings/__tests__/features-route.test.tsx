// @vitest-environment jsdom
/** `/settings/features` resolves in both route trees, and only admins get the navigation entry. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory, createRouter } from '@tanstack/react-router';
import { cleanup, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/modules/setup/admin-ready-gate', () => ({ AdminReadyGate: ({ children }: { children: ReactNode }) => <>{children}</> }));
vi.mock('@/components/app-shell', () => ({ AppShell: ({ children }: { children: ReactNode }) => <>{children}</> }));
const permissions = vi.hoisted(() => ({ isAdmin: true }));
vi.mock('@/lib/use-permissions', () => ({ usePermissions: () => ({ isAdmin: permissions.isAdmin, can: () => true }) }));
vi.mock('@/lib/api', async (original) => ({
  ...(await original<typeof import('@/lib/api')>()),
  getApiClient: () => ({ rawRequest: async () => ({ data: [] }), orgs: { list: async () => [] } }),
  getActiveSite: () => 'site_1',
  hasActiveToken: () => true,
}));

import { router as appRouter } from '@/router';

function renderAt(path: string) {
  const router = createRouter({ routeTree: appRouter.routeTree, history: createMemoryHistory({ initialEntries: [path] }) });
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      {/* eslint-disable-next-line @typescript-eslint/no-explicit-any */}
      <RouterProvider router={router as any} />
    </QueryClientProvider>,
  );
}
afterEach(cleanup);

describe('/settings/features', () => {
  it.each(['/settings/features', '/my-admin/settings/features'])('%s shows the page', async (path) => {
    permissions.isAdmin = true;
    renderAt(path);
    expect(await screen.findByRole('heading', { name: 'Features', level: 1 }, { timeout: 5000 })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Features' })).toBeTruthy();
  });

  it('is not in the navigation of a member', async () => {
    permissions.isAdmin = false;
    renderAt('/settings/features');
    expect(await screen.findByRole('link', { name: 'Release flags' }, { timeout: 5000 })).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Features' })).toBeNull();
  });
});
