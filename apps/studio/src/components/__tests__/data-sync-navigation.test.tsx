// @vitest-environment jsdom
/**
 * Data sync left the primary navigation for Settings → Integrations (#1254):
 * no module entry on desktop or mobile, even for a user whose saved sidebar
 * order still names it, while the command palette finds it by its old words.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

vi.mock('@/lib/api', () => {
  const make = (trail: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop) => (prop === 'then' ? undefined : make([...trail, String(prop)])),
      apply: (_t, _this, args: unknown[]) => {
        const name = trail.join('.');
        if (name === 'permissions.me') return Promise.resolve({ data: { admin: true, byKey: {} } });
        if (name === 'rawRequest' && args[0] === '/api/v1/me/preferences') {
          return Promise.resolve({ data: { navigationOrder: ['cdc', 'insights', 'content'] } });
        }
        if (name.startsWith('orgs.')) return Promise.resolve([]);
        return Promise.resolve({ data: [] });
      },
    });
  const client = make([]);
  return {
    getApiClient: () => client,
    ACTIVE_SITE_EVENT: 'lumibase:active-site',
    hasActiveToken: () => true,
    getActiveToken: () => 'token',
    getActiveSite: () => 'site_nav',
    subscribeActiveSite: () => () => undefined,
    getSessionSite: () => 'site_nav',
    getSessionGeneration: () => 0,
    setActiveSite: vi.fn(),
    clearActiveToken: vi.fn(),
    logout: vi.fn(async () => undefined),
  };
});

import { AppShell } from '@/components/app-shell';
import { CommandPalette } from '@/components/command-palette';

function renderAt(path: string, element = <AppShell><Outlet /></AppShell>) {
  const rootRoute = createRootRoute({ component: () => element });
  const any = createRoute({ getParentRoute: () => rootRoute, path: '$', component: () => null });
  const router = createRouter({
    routeTree: rootRoute.addChildren([any]),
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      {/* eslint-disable-next-line @typescript-eslint/no-explicit-any */}
      <RouterProvider router={router as any} />
    </QueryClientProvider>,
  );
  return router;
}

afterEach(cleanup);

describe('primary navigation', () => {
  it('has no CDC entry on desktop or mobile, whatever order was saved', async () => {
    renderAt('/settings/data-sync');
    const sidebar = await screen.findByRole('navigation', { name: 'Module navigation' });
    // The saved order has been applied: Insights now comes first.
    await waitFor(() => expect(within(sidebar).getAllByRole('link')[0]).toHaveAccessibleName('Insights'));
    expect(within(sidebar).getByRole('link', { name: 'Settings' })).toHaveAttribute('aria-current', 'page');

    fireEvent.click(screen.getByRole('button', { name: 'More modules' }));
    expect(within(screen.getByRole('dialog', { name: 'More modules' })).getByRole('link', { name: 'Insights' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /cdc/i })).toBeNull();
  });
});

describe('command palette', () => {
  it.each(['cdc', 'pipeline', 'clickhouse', 'data sync', 'đồng bộ'])('finds Data sync by "%s"', async (search) => {
    // cmdk needs both, and jsdom has neither.
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    Element.prototype.scrollIntoView = () => {};
    const router = renderAt('/', <CommandPalette open onClose={() => {}} adminBase="/my-admin" />);
    fireEvent.change(await screen.findByPlaceholderText('Jump to a screen…'), { target: { value: search } });
    fireEvent.click(await screen.findByText('Settings · Data sync'));
    await waitFor(() => expect(router.state.location.pathname).toBe('/my-admin/settings/data-sync'));
  });
});
