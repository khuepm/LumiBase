// @vitest-environment jsdom
/**
 * Feature slots in the app shell (#1107).
 *
 * The acceptance is that Studio looks exactly as before unless a deployment
 * both registers a slot and lists its feature. The real `AppShell` is mounted
 * twice — once as shipped, once with the slot outlets taken out — and the two
 * documents are compared, on the desktop sidebar and inside the mobile "More"
 * sheet. Every outgoing request is recorded, so "no extra request" is checked
 * the same way.
 *
 * The desktop and mobile shells (`apps/shell`) wrap this same SPA, so the
 * comparison covers them as far as markup goes; the feature list itself is
 * read through the API client, which is what carries their bearer token and
 * API base URL.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

const requests: string[] = [];
const server = { features: [] as unknown, failFeatures: false };
const outlets = { removed: false };

function stubClient(): unknown {
  const make = (trail: string[]): unknown =>
    new Proxy(() => undefined, {
      get(_t, prop) {
        if (prop === 'then') return undefined;
        return make([...trail, String(prop)]);
      },
      apply(_t, _this, args: unknown[]) {
        const name = trail.join('.');
        if (name === 'rawRequest') {
          const path = String(args[0]).split('?')[0] ?? '';
          requests.push(path);
          if (path === '/api/v1/system/features') {
            return server.failFeatures
              ? Promise.reject(new Error('503'))
              : Promise.resolve({ data: { features: server.features } });
          }
          return Promise.resolve({ data: {} });
        }
        if (name === 'permissions.me') return Promise.resolve({ data: { admin: true, byKey: {} } });
        if (name.startsWith('orgs.')) return Promise.resolve([]);
        return Promise.resolve({ data: [] });
      },
    });
  return make([]);
}

vi.mock('@/lib/api', () => {
  const client = stubClient();
  return {
    getApiClient: () => client,
    ACTIVE_SITE_EVENT: 'lumibase:active-site',
    hasActiveToken: () => true,
    getActiveToken: () => 'token',
    getActiveSite: () => 'site_boot',
    getSessionSite: () => 'site_boot',
    getSessionGeneration: () => 0,
    subscribeActiveSite: () => () => undefined,
    setActiveSite: vi.fn(),
    clearActiveToken: vi.fn(),
    logout: vi.fn(async () => undefined),
  };
});

// The real module, with a switch that takes the outlets out of the shell.
vi.mock('@/lib/feature-slots', async (importActual) => {
  const actual = await importActual<typeof import('@/lib/feature-slots')>();
  return {
    ...actual,
    FeatureSlot: (props: Parameters<typeof actual.FeatureSlot>[0]) =>
      outlets.removed ? null : <actual.FeatureSlot {...props} />,
  };
});

import { AppShell } from '@/components/app-shell';
import { registerFeatureSlot, resetFeatureSlotsForTests, type FeatureSlotProps } from '@/lib/feature-slots';

const FEATURES_PATH = '/api/v1/system/features';

function ReportsLink({ slot, expanded, close }: FeatureSlotProps) {
  return (
    <a href="/reports" data-testid={`reports-${slot}`} onClick={close}>
      {slot === 'nav.sidebar' && !expanded ? 'R' : 'Reports'}
    </a>
  );
}

function registerReports() {
  registerFeatureSlot({ id: 'reports.sidebar', feature: 'reports', slot: 'nav.sidebar', component: ReportsLink });
  registerFeatureSlot({ id: 'reports.more', feature: 'reports', slot: 'nav.more', component: ReportsLink });
}

async function renderShell() {
  const rootRoute = createRootRoute({
    component: () => (
      <AppShell>
        <Outlet />
      </AppShell>
    ),
  });
  const index = createRoute({ getParentRoute: () => rootRoute, path: '/', component: () => <h1>Content</h1> });
  const router = createRouter({
    routeTree: rootRoute.addChildren([index]),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  await screen.findByRole('heading', { name: 'Content' });
  // Loaded lazily by the shell: absent from a document read too early.
  await waitFor(() => expect(document.querySelector('[data-text-direction-picker]')).not.toBeNull(), { timeout: 10_000 });
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  return view;
}

/** Markup of the desktop sidebar and of the open mobile "More" sheet. */
async function shellMarkup() {
  const view = await renderShell();
  const sidebar = screen.getByRole('navigation', { name: 'Module navigation' }).outerHTML;
  fireEvent.click(screen.getByRole('button', { name: 'More modules' }));
  const sheet = (await screen.findByRole('dialog', { name: 'More modules' })).outerHTML;
  const whole = view.container.innerHTML;
  cleanup();
  return { sidebar, sheet, whole };
}

beforeEach(() => {
  requests.length = 0;
  server.features = [];
  server.failFeatures = false;
  outlets.removed = false;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      requests.push(new URL(url, 'http://localhost').pathname);
      return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }),
  );
});

afterEach(() => {
  cleanup();
  resetFeatureSlotsForTests();
  vi.unstubAllGlobals();
});

describe('Studio shell — unchanged with the default feature gate', () => {
  it('renders the same document as a shell without the slot outlets (sidebar, mobile sheet, whole page)', async () => {
    const shipped = await shellMarkup();
    outlets.removed = true;
    const without = await shellMarkup();
    expect(shipped.sidebar).toBe(without.sidebar);
    expect(shipped.sheet).toBe(without.sheet);
    expect(shipped.whole).toBe(without.whole);
    expect(shipped.whole).not.toContain('data-feature-slot');
  });

  it('makes no feature request, and no request the shell without outlets does not make', async () => {
    await shellMarkup();
    const shipped = [...requests].sort();
    requests.length = 0;
    outlets.removed = true;
    await shellMarkup();
    expect(shipped).toEqual([...requests].sort());
    expect(shipped).not.toContain(FEATURES_PATH);
  });

  it('stays unchanged when a slot is registered but the site lists no feature', async () => {
    outlets.removed = true;
    const without = await shellMarkup();
    outlets.removed = false;
    registerReports();
    for (const listed of [[], ['other-feature'], 'not-a-list', null]) {
      server.features = listed;
      const shipped = await shellMarkup();
      expect(shipped.whole, JSON.stringify(listed)).toBe(without.whole);
      expect(shipped.sheet).toBe(without.sheet);
    }
    expect(requests).toContain(FEATURES_PATH);
  });

  it('stays unchanged when the feature list cannot be loaded', async () => {
    outlets.removed = true;
    const without = await shellMarkup();
    outlets.removed = false;
    registerReports();
    server.failFeatures = true;
    const shipped = await shellMarkup();
    expect(shipped.whole).toBe(without.whole);
    expect(shipped.sheet).toBe(without.sheet);
  });
});

describe('Studio shell — a listed feature with a registered slot', () => {
  it('shows the optional surface in the sidebar and in the mobile sheet, in a labelled group', async () => {
    registerReports();
    server.features = ['reports'];
    await renderShell();
    const sidebar = screen.getByRole('navigation', { name: 'Module navigation' });
    const group = await within(sidebar).findByRole('group', { name: 'Additional modules' });
    expect(within(group).getByTestId('reports-nav.sidebar')).toBeTruthy();
    expect(requests.filter((path) => path === FEATURES_PATH)).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: 'More modules' }));
    const sheet = await screen.findByRole('dialog', { name: 'More modules' });
    const sheetGroup = within(sheet).getByRole('group', { name: 'Additional modules' });
    fireEvent.click(within(sheetGroup).getByTestId('reports-nav.more'));
    // The contribution was handed the sheet's `close`.
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'More modules' })).toBeNull());
  });

  it('keeps every built-in module link in place next to the optional group', async () => {
    outlets.removed = true;
    const without = await shellMarkup();
    outlets.removed = false;
    registerReports();
    server.features = ['reports'];
    await renderShell();
    const sidebar = screen.getByRole('navigation', { name: 'Module navigation' });
    const group = await within(sidebar).findByRole('group', { name: 'Additional modules' });
    // Taking the group out gives back exactly the stock sidebar.
    group.remove();
    expect(sidebar.outerHTML).toBe(without.sidebar);
  });
});
