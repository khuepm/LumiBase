// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { FieldResource } from '@lumibase/sdk';
import { registryOf } from '@/test/language-registry';

/** A translatable field with any interface edits one language at a time (#1164, LM4). */

const get = vi.fn();
vi.mock('@/lib/api', () => ({ getApiClient: () => ({ languages: { get } }) }));

import { resolveInterface } from '../interfaces/registry';
import { TranslatableErrorsContext } from '../interfaces/translatable-field';
import { ItemLanguageContext } from '../item-language';
import { useState } from 'react';
import { validationLocalesFrom } from '../form-layout-state';
import { translatableFields, allTranslatableFields } from '../translatable-fields';

const field = (extra: Partial<FieldResource> = {}): FieldResource =>
  ({ id: 'f_title', name: 'title', type: 'string', interface: 'input', required: false, hidden: false, ...extra }) as FieldResource;

function renderField(f: FieldResource, value: unknown, onChange = vi.fn()) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const Interface = resolveInterface(f);
  render(
    <QueryClientProvider client={client}>
      <Interface field={f} value={value} onChange={onChange} />
    </QueryClientProvider>,
  );
  return onChange;
}

beforeEach(() => {
  get.mockReset();
  get.mockResolvedValue({ data: registryOf(['en', 'vi'], 'vi') });
});
afterEach(cleanup);

describe('translatable field editor', () => {
  it('a field without the flag keeps its plain interface', () => {
    renderField(field(), 'Hello');
    expect(screen.queryByRole('tablist')).toBeNull();
    expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('Hello');
  });

  it('opens on the default language and writes one language into the map', async () => {
    const onChange = renderField(field({ translatable: true }), { en: 'Hello', vi: 'Chào' });
    const vi_ = await screen.findByRole('tab', { name: /vi/i });
    expect(vi_.getAttribute('aria-selected')).toBe('true');
    expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('Chào');

    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Xin chào' } });
    expect(onChange).toHaveBeenLastCalledWith({ en: 'Hello', vi: 'Xin chào' });

    fireEvent.click(screen.getByRole('tab', { name: /en/i }));
    expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('Hello');
  });

  it('marks which languages are empty', async () => {
    renderField(field({ translatable: true }), { vi: 'Chào' });
    expect((await screen.findByRole('tab', { name: /en/i })).textContent).toContain('empty');
    expect(screen.getByRole('tab', { name: /vi/i }).textContent).toContain('has a value');
  });

  it('reads a value saved before the field was translatable as the default language', async () => {
    const onChange = renderField(field({ translatable: true }), 'Cũ');
    await screen.findByRole('tablist');
    expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('Cũ');
    fireEvent.click(screen.getByRole('tab', { name: /en/i }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Old' } });
    expect(onChange).toHaveBeenLastCalledWith({ vi: 'Cũ', en: 'Old' });
  });

  it('says so when the site has no languages instead of showing empty tabs', async () => {
    get.mockResolvedValue({ data: { ...registryOf(['en']), languages: [] } });
    renderField(field({ translatable: true }), null);
    expect(await screen.findByText(/no languages yet/i)).toBeTruthy();
    expect(screen.queryByRole('tablist')).toBeNull();
  });
});

describe('translatable field helpers', () => {
  const fields = [
    field({ name: 'a', translatable: true }),
    field({ name: 'b', type: 'richtext', interface: 'richtext', translatable: true }),
    field({ name: 'c', type: 'json', interface: 'translatable-text', translatable: true }),
    field({ name: 'd' }),
  ];
  it('detects by the flag; text helpers skip non-text values', () => {
    expect(allTranslatableFields(fields).map((f) => f.name)).toEqual(['a', 'b', 'c']);
    expect(translatableFields(fields).map((f) => f.name)).toEqual(['a', 'c']);
  });
});

describe('errors per language (#1164 LM5)', () => {
  it('reads the languages of a refused write from the structured issues', () => {
    const err = {
      body: {
        errors: [
          {
            code: 'VALIDATION',
            message: 'title.en: required; slug.vi: taken',
            issues: [
              { field: 'title.en', code: 'required', message: 'x', locale: 'en' },
              { field: 'title.en', code: 'too_long', message: 'x', locale: 'en' },
              { field: 'body.0.data.heading.vi', code: 'required', message: 'x', locale: 'vi' },
              { field: 'price', code: 'invalid_type', message: 'x' },
            ],
          },
        ],
      },
    };
    expect(validationLocalesFrom(err)).toEqual({ title: ['en'], body: ['vi'] });
    expect(validationLocalesFrom(new Error('boom'))).toEqual({});
    expect(validationLocalesFrom({ body: { errors: [{ code: 'VALIDATION', message: 'title: x' }] } })).toEqual({});
  });

  it('opens and marks the language tab that has the error', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const f = field({ translatable: true });
    const Interface = resolveInterface(f);
    render(
      <QueryClientProvider client={client}>
        <TranslatableErrorsContext.Provider value={{ title: ['en'] }}>
          <Interface field={f} value={{ vi: 'Chào' }} onChange={vi.fn()} />
        </TranslatableErrorsContext.Provider>
      </QueryClientProvider>,
    );
    const en = await screen.findByRole('tab', { name: /en/i });
    // The default language is vi, but the error is in en.
    expect(en.getAttribute('aria-selected')).toBe('true');
    expect(en.getAttribute('data-invalid')).toBe('true');
    expect(en.textContent).toContain('has an error');
    expect(screen.getByRole('tab', { name: /vi/i }).getAttribute('data-invalid')).toBeNull();
  });
});

describe('item-level language (#1164 LM8)', () => {
  function Form({ initial }: { initial: string }) {
    const [language, setLanguage] = useState<string | null>(initial);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const Title = resolveInterface(field({ translatable: true }));
    const Summary = resolveInterface(field({ id: 'f_summary', name: 'summary', translatable: true }));
    return (
      <QueryClientProvider client={client}>
        <ItemLanguageContext.Provider value={{ language, setLanguage }}>
          <Title field={field({ translatable: true })} value={{ en: 'Hello', ar: 'مرحبا' }} onChange={() => {}} />
          <Summary
            field={field({ id: 'f_summary', name: 'summary', translatable: true })}
            value={{ en: 'Short', ar: 'قصير' }}
            onChange={() => {}}
          />
        </ItemLanguageContext.Provider>
      </QueryClientProvider>
    );
  }

  beforeEach(() => {
    get.mockResolvedValue({ data: registryOf(['en', 'ar'], 'en') });
  });

  it('every translatable field shows the form language, and picking one on a field changes them all', async () => {
    render(<Form initial="en" />);
    await screen.findAllByRole('tab', { name: /ar/i });
    expect(screen.getAllByRole('textbox').map((el) => (el as HTMLInputElement).value)).toEqual(['Hello', 'Short']);

    fireEvent.click(screen.getAllByRole('tab', { name: /ar/i })[0]!);
    expect(screen.getAllByRole('textbox').map((el) => (el as HTMLInputElement).value)).toEqual(['مرحبا', 'قصير']);
    for (const tab of screen.getAllByRole('tab', { name: /ar/i })) {
      expect(tab.getAttribute('aria-selected')).toBe('true');
    }
  });

  it('the editor follows the direction of the language in the registry', async () => {
    render(<Form initial="ar" />);
    await screen.findAllByRole('tab', { name: /ar/i });
    const wrappers = document.querySelectorAll('[data-translatable-language]');
    expect(Array.from(wrappers).map((el) => [el.getAttribute('dir'), el.getAttribute('lang')])).toEqual([
      ['rtl', 'ar'],
      ['rtl', 'ar'],
    ]);
    fireEvent.click(screen.getAllByRole('tab', { name: /en/i })[0]!);
    expect(document.querySelector('[data-translatable-language]')?.getAttribute('dir')).toBe('ltr');
  });
});
