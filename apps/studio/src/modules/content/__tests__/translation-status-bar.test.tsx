// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ItemTranslationStatusResource } from '@lumibase/sdk';
import { QueryWrapper } from '@/test/query-wrapper';
import { TranslationStatusBar } from '../translation-status-bar';
import { canWriteLanguage } from '../item-language';
import { parseLanguageList } from '../../access/permission-row-editor';

/** Per-language status and read-only languages in the item editor (#1164 LM12). */

const setTranslationStatus = vi.fn();
vi.mock('@/lib/api', () => ({ getApiClient: () => ({ items: () => ({ setTranslationStatus }) }) }));

const STATUS: ItemTranslationStatusResource = {
  fields: { title: { en: 'draft', vi: 'machine', fr: 'missing' } },
  languages: { en: 'draft', vi: 'machine', fr: 'missing' },
  writableLanguages: ['vi', 'fr'],
};

const show = (language: string, dirty = false, status = STATUS) =>
  render(<TranslationStatusBar collection="posts" id="p1" language={language} status={status} dirty={dirty} />, { wrapper: QueryWrapper });

beforeEach(() => {
  setTranslationStatus.mockReset();
});
afterEach(cleanup);

describe('TranslationStatusBar', () => {
  it('shows the status of the language and lets a writer move it to review', async () => {
    setTranslationStatus.mockResolvedValue({ data: { ...STATUS, languages: { ...STATUS.languages, vi: 'review' } } });
    show('vi');
    expect(document.querySelector('[data-translation-status]')!.getAttribute('data-translation-status')).toBe('machine');
    fireEvent.change(screen.getByRole('combobox', { name: 'Set to' }), { target: { value: 'review' } });
    await waitFor(() => expect(setTranslationStatus).toHaveBeenCalledWith('p1', { language: 'vi', status: 'review' }));
  });

  it('says a language is read-only and offers no control', () => {
    show('en');
    expect(screen.getByText('You cannot edit this language')).toBeTruthy();
    expect(screen.queryByRole('combobox')).toBeNull();
  });

  it('offers no control for a language with no value, and waits for a save when there are changes', () => {
    show('fr');
    expect(screen.getByText('Missing')).toBeTruthy();
    expect(screen.queryByRole('combobox')).toBeNull();
    cleanup();
    show('vi', true);
    expect((screen.getByRole('combobox', { name: 'Set to' }) as HTMLSelectElement).disabled).toBe(true);
  });

  it('renders nothing until the status is known', () => {
    const { container } = render(<TranslationStatusBar collection="posts" id="p1" language="vi" status={undefined} dirty={false} />, { wrapper: QueryWrapper });
    expect(container.textContent).toBe('');
  });
});

describe('helpers', () => {
  it('no limit means every language is writable', () => {
    expect(canWriteLanguage(null, 'en')).toBe(true);
    expect(canWriteLanguage(undefined, 'en')).toBe(true);
    expect(canWriteLanguage(['vi'], 'en')).toBe(false);
    expect(canWriteLanguage(['vi'], 'vi')).toBe(true);
  });
  it('parses the writable languages of a permission row', () => {
    expect(parseLanguageList(' vi, fr ,vi ')).toEqual(['vi', 'fr']);
    expect(parseLanguageList('  ')).toBeNull();
  });
});
