// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FieldResource, SiteLanguageResource } from '@lumibase/sdk';
import { TranslateWithAiButton, applyTranslatedValues, sourceValuesFor } from '../translate-with-ai';

/** "Translate with AI" in the item editor (#1164 LM11). */

const translateItem = vi.fn();
vi.mock('@/lib/api', () => ({ getApiClient: () => ({ tm: { translateItem } }) }));

const field = (name: string, extra: Partial<FieldResource> = {}) =>
  ({ id: name, name, label: name, type: 'string', interface: 'input', translatable: true, ...extra }) as unknown as FieldResource;
const language = (code: string, name: string) => ({ code, name, enabled: true, fallback: [] }) as unknown as SiteLanguageResource;
const LANGUAGES = [language('en', 'English'), language('vi', 'Vietnamese'), language('fr', 'French')];
const FIELDS = [field('title'), field('summary'), field('views', { type: 'integer', translatable: false })];

function open(draft: Record<string, unknown>, extra: { writableLanguages?: string[] } = {}) {
  let current = draft;
  const onApply = vi.fn((update: (d: Record<string, unknown>) => Record<string, unknown>) => {
    current = update(current);
  });
  render(
    <TranslateWithAiButton collection="posts" fields={FIELDS} draft={draft} onApply={onApply} languages={LANGUAGES} defaultLanguage="en" {...extra} />,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Translate with AI' }));
  return { onApply, draft: () => current };
}

beforeEach(() => {
  translateItem.mockReset();
});
afterEach(cleanup);

describe('helpers', () => {
  it('sends only fields with source content, and with onlyEmpty skips those already translated', () => {
    const draft = { title: { en: 'Hello', vi: 'Xin chào' }, summary: { en: 'Text' }, other: { en: '  ' } };
    expect(sourceValuesFor(draft, ['title', 'summary', 'other'], 'en', 'vi', true)).toEqual({ summary: 'Text' });
    expect(sourceValuesFor(draft, ['title', 'summary', 'other'], 'en', 'vi', false)).toEqual({ title: 'Hello', summary: 'Text' });
  });
  it('merges translated values into the draft without touching other languages', () => {
    expect(applyTranslatedValues({ title: { en: 'Hello', fr: 'Bonjour' }, views: 2 }, 'vi', { title: 'Xin chào' })).toEqual({
      title: { en: 'Hello', fr: 'Bonjour', vi: 'Xin chào' },
      views: 2,
    });
  });
});

describe('TranslateWithAiButton', () => {
  it('is not offered with one language or no translatable field', () => {
    const { container } = render(
      <TranslateWithAiButton collection="posts" fields={FIELDS} draft={{}} onApply={vi.fn()} languages={[LANGUAGES[0]!]} defaultLanguage="en" />,
    );
    expect(container.querySelector('[data-translate-with-ai]')).toBeNull();
  });

  it('translates each language with its own request and fills the draft, without saving', async () => {
    translateItem.mockImplementation(async ({ to, values }: { to: string; values: Record<string, string> }) => ({
      data: { values: Object.fromEntries(Object.entries(values).map(([k, v]) => [k, `[${to}] ${v}`])) },
    }));
    const { draft } = open({ title: { en: 'Hello', vi: 'Xin chào' }, summary: { en: 'Text' } });
    fireEvent.click(screen.getByRole('button', { name: 'Translate' }));
    await waitFor(() => expect(translateItem).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByText('Fields translated: 2')).toBeTruthy());
    expect(translateItem.mock.calls.map((call) => call[0])).toEqual([
      { collection: 'posts', from: 'en', to: 'vi', values: { summary: 'Text' } },
      { collection: 'posts', from: 'en', to: 'fr', values: { title: 'Hello', summary: 'Text' } },
    ]);
    // The existing Vietnamese title is kept: only empty fields are filled.
    expect(draft()).toEqual({
      title: { en: 'Hello', vi: 'Xin chào', fr: '[fr] Hello' },
      summary: { en: 'Text', vi: '[vi] Text', fr: '[fr] Text' },
    });
    expect(screen.getByText('Nothing is saved until you save the item.')).toBeTruthy();
  });

  it('shows the failure of one language, keeps the other, and retries only the failed one', async () => {
    translateItem.mockImplementation(async ({ to }: { to: string }) => {
      if (to === 'fr' && translateItem.mock.calls.filter((c) => c[0].to === 'fr').length === 1) {
        throw { body: { errors: [{ message: 'The DeepL character quota is used up.' }] } };
      }
      return { data: { values: { title: `[${to}] Hello` } } };
    });
    const { draft } = open({ title: { en: 'Hello' } });
    fireEvent.click(screen.getByRole('button', { name: 'Translate' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('The DeepL character quota is used up.'));
    expect(draft()).toEqual({ title: { en: 'Hello', vi: '[vi] Hello' } });
    fireEvent.click(screen.getByRole('button', { name: 'Retry French' }));
    await waitFor(() => expect(draft()).toEqual({ title: { en: 'Hello', vi: '[vi] Hello', fr: '[fr] Hello' } }));
    expect(translateItem.mock.calls.filter((c) => c[0].to === 'vi')).toHaveLength(1);
  });

  it('cancels requests in flight', async () => {
    const signals: AbortSignal[] = [];
    translateItem.mockImplementation(
      (_input: unknown, opts: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          signals.push(opts.signal);
          opts.signal.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    );
    const { onApply } = open({ title: { en: 'Hello' } });
    fireEvent.click(screen.getByRole('button', { name: 'Translate' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.getAllByText('Cancelled')).toHaveLength(2));
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    expect(onApply).not.toHaveBeenCalled();
  });

  it('does not offer a language the user cannot write', () => {
    open({ title: { en: 'Hello' } }, { writableLanguages: ['en', 'vi'] });
    const fr = document.querySelector('[data-ai-target="fr"] input') as HTMLInputElement;
    expect(fr.disabled).toBe(true);
    expect(fr.checked).toBe(false);
    expect((document.querySelector('[data-ai-target="vi"] input') as HTMLInputElement).checked).toBe(true);
  });

  it('explains when the source language has no content', () => {
    open({ title: { vi: 'Xin chào' } });
    expect(screen.getByText('No translatable field has content in English.')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Translate' }) as HTMLButtonElement).disabled).toBe(true);
  });
});
