// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import i18next from 'i18next';
import { I18nextProvider } from 'react-i18next';
import enFeatures from '@/locales/en/features.json';
import viFeatures from '@/locales/vi/features.json';

const api = vi.hoisted(() => ({
  rawRequest: vi.fn(async (_path: string) => ({ data: { features: [] as unknown } })),
  hasToken: true,
  site: 'site_a',
  session: 0,
  listeners: new Set<() => void>(),
}));

vi.mock('@/lib/api', () => ({
  getApiClient: () => ({ rawRequest: api.rawRequest }),
  hasActiveToken: () => api.hasToken,
  getActiveSite: () => api.site,
  getSessionGeneration: () => api.session,
  subscribeActiveSite: (notify: () => void) => {
    api.listeners.add(notify);
    return () => api.listeners.delete(notify);
  },
}));

/** What `setActiveSite` does, without a reload. */
function switchSite(site: string) {
  api.site = site;
  for (const notify of api.listeners) notify();
}

import {
  FeatureSlot,
  registerFeatureSlot,
  resetFeatureSlotsForTests,
  type FeatureSlotName,
  type FeatureSlotProps,
} from '@/lib/feature-slots';

const SLOTS: FeatureSlotName[] = ['nav.sidebar', 'nav.more'];

function Surface({ slot }: FeatureSlotProps) {
  return <span data-testid="surface">{slot}</span>;
}

function renderSlot(name: FeatureSlotName) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <FeatureSlot name={name} adminBase="" expanded />
    </QueryClientProvider>,
  );
  return { ...view, queryClient };
}

afterEach(() => {
  cleanup();
  resetFeatureSlotsForTests();
  api.rawRequest.mockClear();
  api.rawRequest.mockImplementation(async () => ({ data: { features: [] } }));
  api.hasToken = true;
  api.site = 'site_a';
  api.session = 0;
});

describe('FeatureSlot', () => {
  it('renders nothing and requests nothing while no slot is registered', async () => {
    for (const name of SLOTS) {
      const { container, queryClient } = renderSlot(name);
      await waitFor(() => expect(queryClient.isFetching()).toBe(0));
      expect(container.innerHTML).toBe('');
      cleanup();
    }
    expect(api.rawRequest).not.toHaveBeenCalled();
  });

  it('renders nothing for a registered slot whose feature is not listed', async () => {
    registerFeatureSlot({ id: 'a', feature: 'reports', slot: 'nav.sidebar', component: Surface });
    const { container, queryClient } = renderSlot('nav.sidebar');
    await waitFor(() => expect(api.rawRequest).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    expect(container.innerHTML).toBe('');
    expect(api.rawRequest).toHaveBeenCalledWith('/api/v1/system/features');
  });

  it('renders nothing while signed out, without asking', async () => {
    api.hasToken = false;
    registerFeatureSlot({ id: 'a', feature: 'reports', slot: 'nav.sidebar', component: Surface });
    const { container } = renderSlot('nav.sidebar');
    await Promise.resolve();
    expect(container.innerHTML).toBe('');
    expect(api.rawRequest).not.toHaveBeenCalled();
  });

  it('renders nothing when the list fails to load or is malformed', async () => {
    registerFeatureSlot({ id: 'a', feature: 'reports', slot: 'nav.sidebar', component: Surface });
    for (const answer of [
      () => Promise.reject(new Error('offline')),
      async () => ({ data: { features: 'reports' } }),
      async () => ({ data: null }),
      async () => ({ data: { features: [{ name: 'reports' }, 7] } }),
    ]) {
      api.rawRequest.mockImplementation(answer as never);
      const { container, queryClient } = renderSlot('nav.sidebar');
      await waitFor(() => expect(queryClient.isFetching()).toBe(0));
      expect(container.innerHTML).toBe('');
      cleanup();
    }
  });

  it('shows a listed feature only in the slot it registered for', async () => {
    api.rawRequest.mockImplementation(async () => ({ data: { features: ['reports'] } }));
    registerFeatureSlot({ id: 'a', feature: 'reports', slot: 'nav.sidebar', component: Surface });
    registerFeatureSlot({ id: 'b', feature: 'forms', slot: 'nav.sidebar', component: Surface });
    renderSlot('nav.sidebar');
    const group = await screen.findByRole('group', { name: 'Additional modules' });
    expect(group.getAttribute('data-feature-slot')).toBe('nav.sidebar');
    expect(screen.getAllByTestId('surface')).toHaveLength(1);
    cleanup();

    const other = renderSlot('nav.more');
    await waitFor(() => expect(other.queryClient.isFetching()).toBe(0));
    expect(other.container.innerHTML).toBe('');
  });

  it('follows registration and removal after mount', async () => {
    api.rawRequest.mockImplementation(async () => ({ data: { features: ['reports'] } }));
    const { container } = renderSlot('nav.more');
    expect(container.innerHTML).toBe('');
    let remove: () => void = () => undefined;
    act(() => {
      remove = registerFeatureSlot({ id: 'a', feature: 'reports', slot: 'nav.more', component: Surface });
    });
    expect(await screen.findByTestId('surface')).toBeTruthy();
    act(() => remove());
    expect(container.innerHTML).toBe('');
  });

  it('switching site without a reload asks again and never shows the previous site\'s list', async () => {
    const lists: Record<string, string[]> = { site_a: ['reports'], site_b: [] };
    api.rawRequest.mockImplementation(async () => ({ data: { features: lists[api.site] ?? [] } }));
    registerFeatureSlot({ id: 'a', feature: 'reports', slot: 'nav.sidebar', component: Surface });
    const { container, queryClient } = renderSlot('nav.sidebar');
    expect(await screen.findByTestId('surface')).toBeTruthy();

    act(() => switchSite('site_b'));
    await waitFor(() => expect(api.rawRequest).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    expect(container.innerHTML).toBe('');
    // One cache entry per site: the first site's list is kept under its own key.
    const keys = queryClient.getQueryCache().getAll().map((q) => q.queryKey);
    expect(keys).toEqual([
      ['system-features', 'site_a', 0],
      ['system-features', 'site_b', 0],
    ]);
  });

  it('a new session in the same tab does not reuse the previous session\'s list', async () => {
    api.rawRequest.mockImplementation(async () => ({ data: { features: ['reports'] } }));
    registerFeatureSlot({ id: 'a', feature: 'reports', slot: 'nav.sidebar', component: Surface });
    const first = renderSlot('nav.sidebar');
    await screen.findByTestId('surface');
    const { queryClient } = first;
    first.unmount();
    api.session = 1;
    api.rawRequest.mockImplementation(async () => ({ data: { features: [] } }));
    const second = render(
      <QueryClientProvider client={queryClient}>
        <FeatureSlot name="nav.sidebar" adminBase="" expanded />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(api.rawRequest).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    expect(second.container.innerHTML).toBe('');
  });

  it('registering the same id again replaces the earlier contribution', async () => {
    api.rawRequest.mockImplementation(async () => ({ data: { features: ['reports'] } }));
    registerFeatureSlot({ id: 'a', feature: 'reports', slot: 'nav.sidebar', component: Surface });
    registerFeatureSlot({ id: 'a', feature: 'reports', slot: 'nav.sidebar', component: Surface });
    renderSlot('nav.sidebar');
    await screen.findByRole('group');
    expect(screen.getAllByTestId('surface')).toHaveLength(1);
  });
});

describe('feature slot copy and shell contracts', () => {
  it('has an English and a Vietnamese label for every slot', () => {
    for (const bundle of [enFeatures, viFeatures]) {
      expect(Object.keys(bundle.slot).sort()).toEqual([...SLOTS].sort());
      for (const name of SLOTS) expect(bundle.slot[name].trim().length).toBeGreaterThan(0);
    }
    for (const name of SLOTS) expect(viFeatures.slot[name]).not.toBe(enFeatures.slot[name]);
  });

  it('labels the group in the UI language, and follows a language switch', async () => {
    const i18n = i18next.createInstance();
    await i18n.init({ lng: 'vi', fallbackLng: 'en', resources: {}, interpolation: { escapeValue: false } });
    api.rawRequest.mockImplementation(async () => ({ data: { features: ['reports'] } }));
    registerFeatureSlot({ id: 'a', feature: 'reports', slot: 'nav.sidebar', component: Surface });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <I18nextProvider i18n={i18n}>
        <QueryClientProvider client={queryClient}>
          <FeatureSlot name="nav.sidebar" adminBase="" expanded />
        </QueryClientProvider>
      </I18nextProvider>,
    );
    const group = await screen.findByRole('group', { name: 'Mô-đun bổ sung' });
    expect(group.textContent).toContain('Mô-đun bổ sung');
    await act(async () => { await i18n.changeLanguage('en'); });
    expect(await screen.findByRole('group', { name: 'Additional modules' })).toBeTruthy();
    // A language with no bundle falls back to English rather than a raw key.
    await act(async () => { await i18n.changeLanguage('fr'); });
    expect(await screen.findByRole('group', { name: 'Additional modules' })).toBeTruthy();
  });

  it('reads the list through the API client only: no bare fetch, no storage, no hard-coded origin', () => {
    const source = readFileSync(resolve(__dirname, '../feature-slots.tsx'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
    expect(source).toContain("getApiClient().rawRequest");
    expect(source).not.toMatch(/\bfetch\(|localStorage|sessionStorage|import\.meta\.env|https?:\/\//);
  });
});
