// @vitest-environment jsdom
/**
 * Data sync (#1254) over the real route tree: canonical and old URLs, the
 * first-run / list / detail states, the guided setup and its payload, and site
 * switching. Only the app chrome and the HTTP client are stubbed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory, createRouter } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';

const state = vi.hoisted(() => ({
  site: 'site_a',
  admin: true,
  requests: [] as { site: string; method: string; path: string; body?: unknown }[],
  respond: (_req: { site: string; method: string; path: string }): unknown => ({ pipelines: [] }),
}));

vi.mock('@/modules/setup/admin-ready-gate', () => ({
  AdminReadyGate: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock('@/components/app-shell', () => ({
  AppShell: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

vi.mock('@/lib/api', () => {
  const client = {
    permissions: { me: async () => ({ data: { admin: state.admin, byKey: {} } }) },
    orgs: { list: async () => [] },
    rawRequest: async (path: string, init?: { method?: string; body?: string }) => {
      if (!path.startsWith('/api/v1/cdc')) return { data: [] };
      const req = {
        site: state.site,
        method: init?.method ?? 'GET',
        path: path.replace('/api/v1/cdc', ''),
        ...(init?.body ? { body: JSON.parse(init.body) as unknown } : {}),
      };
      state.requests.push(req);
      return { data: await state.respond(req) };
    },
  };
  return {
    ACTIVE_SITE_EVENT: 'lumibase:active-site',
    getApiClient: () => client,
    getActiveSite: () => state.site,
    subscribeActiveSite: (notify: () => void) => {
      window.addEventListener('lumibase:active-site', notify);
      window.addEventListener('storage', notify);
      return () => {
        window.removeEventListener('lumibase:active-site', notify);
        window.removeEventListener('storage', notify);
      };
    },
    getActiveToken: () => 'token',
    getSessionGeneration: () => 0,
    getApiBaseUrl: () => 'http://localhost:1989',
    hasActiveToken: () => true,
    clearActiveToken: vi.fn(),
    logout: vi.fn(),
  };
});

import { createResilientQueryClient, getRequestProblem, reportRequestProblem } from '@/lib/request-resilience';
import { router as appRouter } from '@/router';

const apiError = (status: number, code: string, extra: object = {}) =>
  Object.assign(new Error(`${code} postgresql://u:hunter2@db`), { status, body: { errors: [{ code, ...extra }] } });

const sync = (overrides: object = {}) => ({
  id: 'p1',
  siteId: 'site_a',
  pipelineName: 'Orders',
  connectorType: 'materialized_engine',
  status: 'provisioning',
  statusMessage: null,
  replicationTables: ['public.orders'],
  config: {},
  lastSyncAt: null,
  lastSyncRecordCount: null,
  createdAt: '2026-12-15T00:00:00.000Z',
  updatedAt: '2026-12-15T00:00:00.000Z',
  ...overrides,
});

function renderAt(path: string) {
  const router = createRouter({
    routeTree: appRouter.routeTree,
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  render(
    <QueryClientProvider client={createResilientQueryClient()}>
      {/* eslint-disable-next-line @typescript-eslint/no-explicit-any */}
      <RouterProvider router={router as any} />
    </QueryClientProvider>,
  );
  return router;
}

const slow = { timeout: 10_000 };
const field = (name: RegExp) => screen.getByLabelText(name, { selector: 'input' });
const type = (name: RegExp, value: string) => fireEvent.change(field(name), { target: { value } });
const press = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const writes = () => state.requests.filter((r) => r.method !== 'GET');

function switchSite(site: string) {
  act(() => {
    state.site = site;
    window.dispatchEvent(new StorageEvent('storage', { key: 'lumibase.dev.site', newValue: site }));
  });
}

beforeEach(() => {
  state.site = 'site_a';
  state.admin = true;
  state.requests = [];
  reportRequestProblem(null);
  state.respond = () => ({ pipelines: [] });
  // jsdom has no modal dialogs.
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
});
afterEach(cleanup);

describe('old CDC links', () => {
  it.each([
    ['/cdc', '/settings/data-sync'],
    ['/cdc/new', '/settings/data-sync/new'],
    ['/cdc/abc_123', '/settings/data-sync/abc_123'],
    ['/my-admin/cdc', '/my-admin/settings/data-sync'],
    ['/my-admin/cdc/new', '/my-admin/settings/data-sync/new'],
    ['/my-admin/cdc/abc_123', '/my-admin/settings/data-sync/abc_123'],
  ])('%s opens %s', async (from, to) => {
    const router = renderAt(from);
    await waitFor(() => expect(router.state.location.pathname).toBe(to), slow);
    expect(await screen.findByRole('complementary', { name: 'Settings navigation' }, slow)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Data sync' })).toHaveAttribute('aria-current', 'page');
  });
});

describe('list', () => {
  it('shows one setup action for a confirmed empty list', async () => {
    renderAt('/settings/data-sync');
    const action = await screen.findByRole('link', { name: 'Set up data sync' }, slow);
    expect(action).toHaveAttribute('href', '/settings/data-sync/new');
    expect(screen.queryByRole('link', { name: 'Add sync' })).toBeNull();
    expect(screen.getByText('One-way sync — PostgreSQL → ClickHouse')).toBeInTheDocument();
  });

  it('does not present a failed read as an empty list, and recovers on Retry', async () => {
    state.respond = () => { throw apiError(500, 'INTERNAL'); };
    renderAt('/settings/data-sync');
    expect(await screen.findByRole('alert', undefined, slow)).toHaveTextContent('could not be loaded');
    expect(screen.queryByRole('link', { name: 'Set up data sync' })).toBeNull();

    state.respond = () => ({ pipelines: [sync()] });
    press('Retry');
    expect(await screen.findByRole('link', { name: 'Orders' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('names a missing encryption key at once instead of retrying', async () => {
    state.respond = () => { throw apiError(503, 'ENCRYPTION_KEY_MISSING'); };
    renderAt('/settings/data-sync');
    expect(await screen.findByRole('alert', undefined, slow)).toHaveTextContent('ENCRYPTION_KEY');
    expect(state.requests).toHaveLength(1);
    expect(getRequestProblem()).toBeNull();
  });

  it('shows name, tables, destination, status and an unreported last sync', async () => {
    state.respond = () => ({ pipelines: [sync(), sync({ id: 'p2', pipelineName: 'Odd', status: 'mystery' })] });
    renderAt('/settings/data-sync');
    const row = (await screen.findByRole('link', { name: 'Orders' }, slow)).closest('tr')!;
    expect(row).toHaveTextContent('public.orders');
    expect(row).toHaveTextContent('ClickHouse');
    expect(row).toHaveTextContent('Setup pending');
    expect(row).toHaveTextContent('Not reported');
    expect(screen.getByRole('link', { name: 'Odd' }).closest('tr')).toHaveTextContent('Unknown');
    expect(screen.getByRole('link', { name: 'Add sync' })).toBeInTheDocument();
  });

  it('sends nothing for a user who is not an admin', async () => {
    state.admin = false;
    renderAt('/settings/data-sync');
    expect(await screen.findByText('You need admin access', undefined, slow)).toBeInTheDocument();
    expect(state.requests).toEqual([]);
  });

  it("never shows one site's syncs on another", async () => {
    state.respond = ({ site }) => ({ pipelines: site === 'site_a' ? [sync()] : [] });
    renderAt('/settings/data-sync');
    await screen.findByRole('link', { name: 'Orders' }, slow);
    switchSite('site_b');
    expect(await screen.findByRole('link', { name: 'Set up data sync' })).toBeInTheDocument();
    expect(screen.queryByText('Orders')).toBeNull();
  });
});

describe('detail', () => {
  const open = async (overrides: object = {}) => {
    const current = sync(overrides);
    state.respond = ({ path }) =>
      path.endsWith('/metrics')
        ? { replicationLagMs: 0, eventsPerSecond: 4, errorCount: 0, collectedAt: '' }
        : current;
    renderAt('/settings/data-sync/p1');
    await screen.findByRole('heading', { name: 'Orders', level: 1 }, slow);
  };

  it('says a saved sync has not started, and starts it', async () => {
    await open();
    expect(screen.getByText(/No data has been confirmed as copied yet/)).toBeInTheDocument();
    state.respond = ({ path }) =>
      path.endsWith('/metrics')
        ? { replicationLagMs: 0, eventsPerSecond: 4, errorCount: 0, collectedAt: '' }
        : sync({ status: 'active' });
    press('Start sync');
    expect(await screen.findByRole('button', { name: 'Pause sync' })).toBeInTheDocument();
    expect(writes()).toEqual([{ site: 'site_a', method: 'POST', path: '/pipelines/p1/start' }]);
    // The Materialized Engine does not measure delay, so none is claimed.
    expect(await screen.findByText('Average changes per second')).toBeInTheDocument();
    expect(screen.queryByText('Time since last sync')).toBeNull();
  });

  it('keeps the status and explains when the engine refuses', async () => {
    await open();
    const current = sync();
    state.respond = ({ method }) => {
      if (method === 'POST') throw apiError(502, 'CONNECTOR_ERROR');
      return current;
    };
    press('Start sync');
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('this server has no working replication engine for this sync');
    expect(alert).not.toHaveTextContent('hunter2');
    // Not an outage: Studio must not offer to send the same request again.
    expect(getRequestProblem()).toBeNull();
    expect(screen.getByText('Setup pending')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Start sync' })).toBeEnabled();
  });

  it('confirms deletion with what it removes, and keeps the sync when cleanup fails', async () => {
    await open();
    press('Delete');
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent('PostgreSQL replication slot(s)');
    expect(writes()).toEqual([]);
    state.respond = ({ method }) => {
      if (method === 'DELETE') throw apiError(409, 'REPLICATION_SLOT_CLEANUP_FAILED');
      return sync();
    };
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete sync' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('the sync was kept');
  });

  it('returns to the list after deleting', async () => {
    await open();
    press('Delete');
    state.respond = () => ({ pipelines: [] });
    fireEvent.click(screen.getByRole('button', { name: 'Delete sync' }));
    expect(await screen.findByRole('link', { name: 'Set up data sync' })).toBeInTheDocument();
  });

  it('does not list a deleted sync while the list is being refreshed', async () => {
    state.respond = () => ({ pipelines: [sync(), sync({ id: 'p2', pipelineName: 'Refunds' })] });
    renderAt('/settings/data-sync');
    const link = await screen.findByRole('link', { name: 'Orders' }, slow);
    state.respond = () => sync();
    fireEvent.click(link);
    await screen.findByRole('button', { name: 'Delete' }, slow);
    press('Delete');
    // The refresh never answers, as with a slow or failing server.
    state.respond = ({ method }) => (method === 'DELETE' ? { deleted: true } : new Promise(() => {}));
    fireEvent.click(screen.getByRole('button', { name: 'Delete sync' }));
    expect(await screen.findByRole('link', { name: 'Refunds' }, slow)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Orders' })).not.toBeInTheDocument();
  });

  it('reports a sync of another site as not found', async () => {
    state.respond = () => { throw apiError(404, 'PIPELINE_NOT_FOUND'); };
    renderAt('/settings/data-sync/p1');
    expect(await screen.findByRole('heading', { name: 'Sync not found' }, slow)).toBeInTheDocument();
  });
});

describe('guided setup', () => {
  const toDestination = async () => {
    const router = renderAt('/settings/data-sync/new');
    await screen.findByRole('button', { name: 'Continue to destination' }, slow);
    type(/^Sync name/, 'Orders');
    type(/^PostgreSQL connection string/, 'postgresql://u:hunter2@db.internal:5432/app');
    type(/^Table 1/, ' public.orders ');
    press('Add table');
    type(/^Table 2/, 'public.customers');
    press('Add table'); // left blank on purpose
    press('Continue to destination');
    return router;
  };
  const toReview = async () => {
    const router = await toDestination();
    type(/^ClickHouse connection string/, 'clickhouse://u:hunter2@ch.internal:8123/dw');
    press('Continue to review');
    return router;
  };

  it('stops on the first invalid field and keeps what was typed', async () => {
    renderAt('/settings/data-sync/new');
    await screen.findByRole('button', { name: 'Continue to destination' }, slow);
    type(/^Sync name/, 'Orders');
    press('Continue to destination');
    expect(field(/^PostgreSQL connection string/)).toHaveFocus();
    expect(screen.getByText('Enter the PostgreSQL connection string.')).toBeInTheDocument();
    expect(screen.getByText('Enter at least one table.')).toBeInTheDocument();
    expect(field(/^Sync name/)).toHaveValue('Orders');
  });

  it('reviews exactly what it submits, without showing a password', async () => {
    const router = await toReview();
    expect(screen.getByText('db.internal:5432/app')).toBeInTheDocument();
    expect(screen.getByText('ch.internal:8123/dw')).toBeInTheDocument();
    expect(document.body.innerHTML).not.toContain('hunter2');
    const reviewed = screen.getAllByRole('listitem').map((li) => li.textContent).filter((s) => s?.startsWith('public.'));
    expect(writes()).toEqual([]);

    state.respond = () => sync();
    press('Save sync');
    press(/Checking connections|Save sync/);
    await waitFor(() => expect(router.state.location.pathname).toBe('/settings/data-sync/p1'), slow);
    expect(writes()).toEqual([
      {
        site: 'site_a',
        method: 'POST',
        path: '/pipelines',
        body: {
          pipeline_name: 'Orders',
          cdc_connector_type: 'materialized_engine',
          source_database_connection: 'postgresql://u:hunter2@db.internal:5432/app',
          clickhouse_sink_connection: 'clickhouse://u:hunter2@ch.internal:8123/dw',
          replication_tables: reviewed,
        },
      },
    ]);
    expect(reviewed).toEqual(['public.orders', 'public.customers']);
    expect(localStorage.length + sessionStorage.length).toBe(0);
  });

  it('keeps values when going back, and asks for Airbyte settings on a schedule', async () => {
    await toDestination();
    press('Back');
    expect(field(/^Sync name/)).toHaveValue('Orders');
    press('Continue to destination');
    type(/^ClickHouse connection string/, 'clickhouse://ch:8123/dw');
    fireEvent.click(screen.getByLabelText(/^On a schedule/));
    press('Continue to review');
    expect(screen.getByText('Enter the Airbyte API address.')).toBeInTheDocument();
    type(/^Airbyte API address/, 'https://airbyte.internal/api');
    type(/^Interval in seconds/, '600');
    press('Continue to review');
    expect(screen.getByText('On a schedule, every 10 minutes')).toBeInTheDocument();
    state.respond = () => sync();
    press('Save sync');
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0]!.body).toMatchObject({
      cdc_connector_type: 'airbyte',
      intermediary_connection: 'https://airbyte.internal/api',
      config: { sync_schedule: { interval_seconds: 600, sync_mode: 'incremental_cdc' } },
    });
  });

  it('keeps Advanced settings closed until opened or rejected by the server', async () => {
    await toDestination();
    const toggle = () => screen.getByRole('button', { name: 'Advanced settings' });
    expect(toggle()).toHaveAttribute('aria-expanded', 'false');
    type(/^ClickHouse connection string/, 'clickhouse://ch:8123/dw');
    press('Continue to review');
    state.respond = () => { throw apiError(400, 'VALIDATION_ERROR', { fields: ['cdc_connector_type'] }); };
    press('Save sync');
    await screen.findByText('The server did not accept this value.');
    expect(toggle()).toHaveAttribute('aria-expanded', 'true');
  });

  it('returns to the field an unreachable database belongs to', async () => {
    await toReview();
    state.respond = () => { throw apiError(400, 'CONNECTIVITY_CHECK_FAILED', { endpoint: 'source' }); };
    press('Save sync');
    expect(await screen.findByText(/could not connect with this connection string/)).toBeInTheDocument();
    expect(field(/^PostgreSQL connection string/)).toHaveFocus();
    expect(field(/^PostgreSQL connection string/)).toHaveValue('postgresql://u:hunter2@db.internal:5432/app');
  });

  it('explains a failure that belongs to no field and allows another try', async () => {
    await toReview();
    state.respond = () => { throw apiError(503, 'ENCRYPTION_KEY_MISSING'); };
    press('Save sync');
    expect(await screen.findByRole('alert')).toHaveTextContent('ENCRYPTION_KEY');
    expect(screen.getByRole('button', { name: 'Save sync' })).toBeEnabled();
  });

  it('drops the form when the active site changes', async () => {
    await toReview();
    switchSite('site_b');
    expect(await screen.findByRole('button', { name: 'Continue to destination' })).toBeInTheDocument();
    expect(field(/^Sync name/)).toHaveValue('');
    expect(field(/^PostgreSQL connection string/)).toHaveValue('');
  });

  it('refuses to save when the site changed without this page noticing yet', async () => {
    await toReview();
    state.site = 'site_b';
    press('Save sync');
    expect(await screen.findByRole('alert')).toHaveTextContent('The active site changed');
    expect(writes()).toEqual([]);
  });
});
