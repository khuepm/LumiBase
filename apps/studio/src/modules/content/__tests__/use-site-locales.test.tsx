// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { FieldResource } from '@lumibase/sdk';
import { registryOf } from '@/test/language-registry';

const getLanguages = vi.fn();
vi.mock('@/lib/api', () => ({ getApiClient: () => ({ languages: { get: getLanguages } }) }));

import { TranslatableText } from '../interfaces/translatable-text';
import { useSiteLanguages } from '../use-site-locales';

function Probe() {
  const state = useSiteLanguages();
  return <output data-testid="state">{JSON.stringify({ locales: state.locales, d: state.defaultLanguage, loaded: state.isLoaded, error: state.isError })}</output>;
}

function wrap(node: React.ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
}
const state = () => JSON.parse(screen.getByTestId('state').textContent ?? '{}');

describe('useSiteLanguages — the one source of site languages in Studio (#1164)', () => {
  it('has no languages until the registry is read, then the registry order and default', async () => {
    getLanguages.mockResolvedValue({ data: registryOf(['vi', 'ja', 'en'], 'ja') });
    wrap(<Probe />);
    expect(state()).toEqual({ locales: [], d: null, loaded: false, error: false });
    await waitFor(() => expect(state().loaded).toBe(true));
    expect(state()).toEqual({ locales: ['vi', 'ja', 'en'], d: 'ja', loaded: true, error: false });
  });

  it('does not invent languages when the read fails', async () => {
    getLanguages.mockRejectedValue(new Error('boom'));
    wrap(<Probe />);
    await waitFor(() => expect(state().loaded).toBe(true));
    expect(state()).toEqual({ locales: [], d: null, loaded: true, error: true });
  });
});

describe('TranslatableText', () => {
  const field = { id: 'f', name: 'title', type: 'json', interface: 'translatable-text' } as FieldResource;

  it('renders one input per registered language, including a disabled one', async () => {
    const registry = registryOf(['en', 'ar']);
    registry.languages[1]!.enabled = false;
    registry.supported = ['en'];
    getLanguages.mockResolvedValue({ data: registry });
    wrap(<TranslatableText field={field} value={{ en: 'Hello', ar: 'مرحبا' }} onChange={() => {}} />);
    expect((await screen.findByDisplayValue('مرحبا')).getAttribute('dir')).toBe('rtl');
    expect(screen.getByDisplayValue('Hello')).toBeTruthy();
    expect(screen.queryByDisplayValue('Xin chào')).toBeNull();
  });

  it('says so when the languages cannot be loaded, instead of showing en/vi inputs', async () => {
    getLanguages.mockRejectedValue(new Error('boom'));
    wrap(<TranslatableText field={field} value={{ en: 'Hello' }} onChange={() => {}} />);
    expect((await screen.findByRole('alert')).textContent).toMatch(/Could not load the site languages/);
    expect(screen.queryByRole('textbox')).toBeNull();
  });
});
