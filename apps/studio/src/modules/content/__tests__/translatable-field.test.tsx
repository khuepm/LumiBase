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
