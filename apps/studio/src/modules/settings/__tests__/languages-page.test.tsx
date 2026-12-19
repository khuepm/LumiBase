// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { LanguageRegistryResource } from '@lumibase/sdk';
import { registryOf } from '@/test/language-registry';

/** Settings → Languages (#1164, LM3): the site language registry. */

const api = {
  get: vi.fn(),
  catalog: vi.fn(),
  completeness: vi.fn(),
  add: vi.fn(),
  update: vi.fn(),
  reorder: vi.fn(),
  setDefault: vi.fn(),
  usage: vi.fn(),
  remove: vi.fn(),
};
const me = vi.fn();
vi.mock('@/lib/api', () => ({ getApiClient: () => ({ languages: api, permissions: { me } }) }));
vi.mock('@tanstack/react-router', () => ({ useRouterState: () => ({ location: { pathname: '/settings/languages' } }) }));

import { LanguagesSettingsPage, matchCatalog } from '../languages-page';

const CATALOG = [
  { code: 'en', name: 'English', nativeName: 'English' },
  { code: 'fr', name: 'French', nativeName: 'Français' },
  { code: 'fr-CA', name: 'French (Canada)', nativeName: 'Français (Canada)' },
  { code: 'vi', name: 'Vietnamese', nativeName: 'Tiếng Việt' },
];

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <LanguagesSettingsPage />
    </QueryClientProvider>,
  );
}

let registry: LanguageRegistryResource;

beforeEach(() => {
  registry = registryOf(['en', 'vi', 'ar']);
  registry.languages[1]!.name = 'Tiếng Việt';
  registry.languages[2]!.fallback = ['vi'];
  api.get.mockImplementation(async () => ({ data: registry }));
  api.catalog.mockResolvedValue({ data: CATALOG });
  api.completeness.mockResolvedValue({
    data: [
      { code: 'en', filled: 10, total: 10, percent: 100 },
      { code: 'vi', filled: 4, total: 10, percent: 40 },
      { code: 'ar', filled: 0, total: 10, percent: 0 },
    ],
  });
  me.mockResolvedValue({ data: { admin: true } });
  for (const fn of [api.add, api.update, api.reorder, api.setDefault, api.remove]) {
    fn.mockImplementation(async () => ({ data: registry }));
  }
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const row = (code: string) => within(screen.getByTestId(`language-row-${code}`));

describe('matchCatalog', () => {
  const registered = new Set(['en']);
  it('hides registered languages and ranks code matches first', () => {
    expect(matchCatalog(CATALOG, registered, '').map((e) => e.code)).toEqual(['fr', 'fr-CA', 'vi']);
    expect(matchCatalog(CATALOG, registered, 'fr').map((e) => e.code)).toEqual(['fr', 'fr-CA']);
    expect(matchCatalog(CATALOG, registered, 'viet').map((e) => e.code)).toEqual(['vi']);
    expect(matchCatalog(CATALOG, registered, 'english')).toEqual([]);
  });
});

describe('LanguagesSettingsPage', () => {
  it('lists the registry in order with default, direction, fallback and completeness', async () => {
    renderPage();
    await screen.findByTestId('language-row-en');
    expect(screen.getAllByRole('listitem').slice(0, 3).map((li) => li.getAttribute('data-testid'))).toEqual([
      'language-row-en',
      'language-row-vi',
      'language-row-ar',
    ]);
    expect(row('en').getByText('Default')).toBeTruthy();
    expect((row('ar').getByLabelText('Direction of ar') as HTMLSelectElement).value).toBe('rtl');
    expect(row('ar').getByText('vi')).toBeTruthy();
    expect(row('ar').getByText('then en')).toBeTruthy();
    expect(await row('vi').findByText('40% (4 of 10)')).toBeTruthy();
    // The default language cannot be disabled or removed from here.
    expect((row('en').getByLabelText('en enabled') as HTMLInputElement).disabled).toBe(true);
    expect((row('en').getByLabelText('Remove en') as HTMLButtonElement).disabled).toBe(true);
  });

  it('patches name, direction, enabled and the fallback chain', async () => {
    renderPage();
    await screen.findByTestId('language-row-vi');
    await waitFor(() => expect((row('vi').getByLabelText('Name of vi') as HTMLInputElement).disabled).toBe(false));

    const name = row('vi').getByLabelText('Name of vi');
    fireEvent.change(name, { target: { value: 'Vietnamese' } });
    fireEvent.blur(name);
    await waitFor(() => expect(api.update).toHaveBeenCalledWith('vi', { name: 'Vietnamese' }));

    fireEvent.change(row('vi').getByLabelText('Direction of Tiếng Việt'), { target: { value: 'rtl' } });
    await waitFor(() => expect(api.update).toHaveBeenCalledWith('vi', { direction: 'rtl' }));

    fireEvent.click(row('vi').getByLabelText('Tiếng Việt enabled'));
    await waitFor(() => expect(api.update).toHaveBeenCalledWith('vi', { enabled: false }));

    fireEvent.change(row('vi').getByLabelText('Add a fallback for Tiếng Việt'), { target: { value: 'ar' } });
    await waitFor(() => expect(api.update).toHaveBeenCalledWith('vi', { fallback: ['ar'] }));

    fireEvent.click(row('ar').getByLabelText('Stop falling back to vi'));
    await waitFor(() => expect(api.update).toHaveBeenCalledWith('ar', { fallback: [] }));
  });

  it('never renders an empty fallback menu', async () => {
    registry = registryOf(['en', 'vi']);
    registry.languages[1]!.fallback = ['en'];
    renderPage();
    await screen.findByTestId('language-row-vi');
    const options = within(row('vi').getByLabelText('Add a fallback for vi')).getAllByRole('option') as HTMLOptionElement[];
    expect(options.map((o) => o.textContent)).toEqual(['Add fallback…', 'No other enabled language']);
    expect(options[1]!.disabled).toBe(true);
  });

  it('reorders with the arrow buttons and sets the default', async () => {
    renderPage();
    await screen.findByTestId('language-row-ar');
    await waitFor(() => expect((row('ar').getByLabelText('Move ar up') as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(row('ar').getByLabelText('Move ar up'));
    await waitFor(() => expect(api.reorder).toHaveBeenCalledWith(['en', 'ar', 'vi']));
    expect((row('en').getByLabelText('Move en up') as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(row('vi').getByText('Make default'));
    await waitFor(() => expect(api.setDefault).toHaveBeenCalledWith('vi'));
  });

  it('adds from the catalogue, offers a custom code, and points at the locale generator', async () => {
    api.add.mockImplementation(async ({ code }: { code: string }) => {
      registry = registryOf([...registry.supported, code]);
      return { data: registry };
    });
    renderPage();
    const search = await screen.findByLabelText('Search by name or type a language code');
    // Registered languages are not offered.
    expect(await screen.findByRole('button', { name: /fr-CA/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /\(vi\)/ })).toBeNull();

    fireEvent.change(search, { target: { value: 'zzz' } });
    expect(screen.getByRole('button', { name: 'Add “zzz” as a custom language' })).toBeTruthy();
    fireEvent.change(search, { target: { value: 'not a code!' } });
    expect(screen.getByText(/No language matches/)).toBeTruthy();

    fireEvent.change(search, { target: { value: 'fran' } });
    fireEvent.click(screen.getByRole('button', { name: 'Français (fr)' }));
    await waitFor(() => expect(api.add).toHaveBeenCalledWith({ code: 'fr' }));
    const status = await screen.findByTestId('language-added');
    expect(status.textContent).toMatch(/fr was added/);
    expect(within(status).getByRole('link').getAttribute('href')).toBe('/settings/locale-generator');
    expect(await screen.findByTestId('language-row-fr')).toBeTruthy();
  });

  it('shows the usage before removing and confirms explicitly', async () => {
    api.usage.mockResolvedValue({ data: { items: 3, strings: 2 } });
    renderPage();
    await screen.findByTestId('language-row-vi');
    await waitFor(() => expect((row('vi').getByLabelText('Remove Tiếng Việt') as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(row('vi').getByLabelText('Remove Tiếng Việt'));
    const dialog = within(await screen.findByRole('dialog'));
    expect(await dialog.findByText('3 item(s) and 2 translation string(s) hold values in this language.')).toBeTruthy();
    expect(dialog.getByText(/does not delete them/)).toBeTruthy();
    expect(api.remove).not.toHaveBeenCalled();
    fireEvent.click(dialog.getByRole('button', { name: 'Remove language' }));
    await waitFor(() => expect(api.remove).toHaveBeenCalledWith('vi', { confirm: true }));
  });

  it('shows the server refusal as is', async () => {
    api.update.mockRejectedValue(new Error('"vi" falls back to "ar", which is disabled.'));
    renderPage();
    await screen.findByTestId('language-row-ar');
    await waitFor(() => expect((row('ar').getByLabelText('ar enabled') as HTMLInputElement).disabled).toBe(false));
    fireEvent.click(row('ar').getByLabelText('ar enabled'));
    expect((await screen.findByRole('alert')).textContent).toBe('Could not save: "vi" falls back to "ar", which is disabled.');
  });

  it('is read-only for a non-admin: no add form, no completeness call, controls disabled', async () => {
    me.mockResolvedValue({ data: { admin: false } });
    renderPage();
    await screen.findByTestId('language-row-vi');
    expect(await screen.findByText('Only site administrators can change languages.')).toBeTruthy();
    expect(screen.queryByLabelText('Search by name or type a language code')).toBeNull();
    expect((row('vi').getByLabelText('Name of vi') as HTMLInputElement).disabled).toBe(true);
    expect((row('vi').getByText('Make default') as HTMLButtonElement).disabled).toBe(true);
    expect(api.completeness).not.toHaveBeenCalled();
  });

  it('says so when the registry cannot be loaded', async () => {
    api.get.mockRejectedValue(new Error('boom'));
    renderPage();
    expect((await screen.findByRole('alert')).textContent).toBe('Could not load the site languages.');
  });
});
