// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { FieldResource, SiteLanguageResource } from '@lumibase/sdk';
import {
  ItemLanguageSwitcher,
  languageCompleteness,
  matchSiteLanguage,
  openingLanguage,
  readOpeningPreference,
  readSplitViewDefault,
  writeOpeningPreference,
  writeSplitViewDefault,
  pickEnabledLanguage,
} from '../item-language';

const field = (name: string, extra: Partial<FieldResource> = {}): FieldResource =>
  ({ id: name, name, type: 'string', interface: 'input', translatable: true, ...extra }) as unknown as FieldResource;

const languages = [
  { code: 'en', name: 'English', direction: 'ltr', enabled: true, fallback: [] },
  { code: 'vi', name: 'Tiếng Việt', direction: 'ltr', enabled: true, fallback: ['en'] },
  { code: 'ar', name: 'العربية', direction: 'rtl', enabled: false, fallback: ['en'] },
] as unknown as SiteLanguageResource[];

describe('openingLanguage', () => {
  const codes = ['en', 'vi', 'pt-BR'];
  it('opens on the default language unless the editor asked for their own', () => {
    expect(openingLanguage({ preference: 'default', uiLanguage: 'vi', codes, defaultLanguage: 'en' })).toBe('en');
    expect(openingLanguage({ preference: 'mine', uiLanguage: 'vi-VN', codes, defaultLanguage: 'en' })).toBe('vi');
  });
  it('falls back to the default when the UI language is not a site language', () => {
    expect(openingLanguage({ preference: 'mine', uiLanguage: 'fr', codes, defaultLanguage: 'en' })).toBe('en');
  });
  it('lets a link choose the language, whatever the preference', () => {
    expect(openingLanguage({ requested: 'pt_br', preference: 'mine', uiLanguage: 'vi', codes, defaultLanguage: 'en' })).toBe('pt-BR');
    expect(openingLanguage({ requested: 'zz', preference: 'default', codes, defaultLanguage: 'en' })).toBe('en');
  });
  it('has no language when the site has none', () => {
    expect(openingLanguage({ preference: 'mine', uiLanguage: 'vi', codes: [], defaultLanguage: null })).toBeNull();
  });
  it('matches a UI tag to a site language by exact code, then base language', () => {
    expect(matchSiteLanguage('pt-BR', ['pt', 'pt-BR'])).toBe('pt-BR');
    expect(matchSiteLanguage('pt-PT', ['pt', 'pt-BR'])).toBe('pt');
    expect(matchSiteLanguage(undefined, ['en'])).toBeNull();
  });
});

describe('languageCompleteness', () => {
  const fields = [field('title'), field('body', { type: 'json', interface: 'rich-text' }), field('slug', { translatable: false })];
  it('counts every translatable field, not only text', () => {
    const data = { title: { en: 'Hello', vi: 'Xin chào' }, body: { en: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Body' }] }] }, vi: { type: 'doc', content: [{ type: 'paragraph' }] } }, slug: 'hello' };
    expect(languageCompleteness(fields, data, 'en')).toBe(100);
    expect(languageCompleteness(fields, data, 'vi')).toBe(50);
    expect(languageCompleteness(fields, data, 'ar')).toBe(0);
  });
  it('treats a blank string and a flat legacy value as not translated', () => {
    expect(languageCompleteness(fields, { title: { vi: '   ' }, body: 'old flat value' }, 'vi')).toBe(0);
  });
  it('is null when the collection has nothing to translate', () => {
    expect(languageCompleteness([field('slug', { translatable: false })], {}, 'en')).toBeNull();
  });
});

describe('editor preferences', () => {
  beforeEach(() => globalThis.localStorage.clear());
  it('remembers the opening language choice', () => {
    expect(readOpeningPreference()).toBe('default');
    writeOpeningPreference('mine');
    expect(readOpeningPreference()).toBe('mine');
  });
  it('remembers the Translation view per collection', () => {
    writeSplitViewDefault('posts', true);
    expect(readSplitViewDefault('posts')).toBe(true);
    expect(readSplitViewDefault('pages')).toBe(false);
    writeSplitViewDefault('posts', false);
    expect(readSplitViewDefault('posts')).toBe(false);
  });
  it('survives a corrupt stored value', () => {
    globalThis.localStorage.setItem('lumibase.editor.translation-view', '{not json');
    expect(readSplitViewDefault('posts')).toBe(false);
  });
});

describe('ItemLanguageSwitcher', () => {
  afterEach(cleanup);
  const fields = [field('title'), field('summary')];
  const data = { title: { en: 'Hello', vi: 'Xin chào' }, summary: { en: 'Short' } };
  const setup = (over: Partial<Parameters<typeof ItemLanguageSwitcher>[0]> = {}) => {
    const onLanguageChange = vi.fn();
    const onPreferenceChange = vi.fn();
    render(
      <ItemLanguageSwitcher
        fields={fields}
        data={data}
        languages={languages}
        defaultLanguage="en"
        language="en"
        onLanguageChange={onLanguageChange}
        uiLanguage="vi"
        preference="default"
        onPreferenceChange={onPreferenceChange}
        {...over}
      />,
    );
    return { onLanguageChange, onPreferenceChange };
  };

  it('shows each language with its completeness and marks the current one', () => {
    setup();
    const radios = screen.getAllByRole('radio');
    expect(radios.map((r) => r.textContent?.replace(/\s+/g, ' ').trim())).toEqual(['endefault100%', 'vi50%', 'aroff0%']);
    expect(radios[0]).toHaveAttribute('aria-checked', 'true');
    expect(radios[1]).toHaveAttribute('aria-checked', 'false');
  });

  it('changes the language of the whole item', () => {
    const { onLanguageChange } = setup();
    fireEvent.click(screen.getByRole('radio', { name: /vi/i }));
    expect(onLanguageChange).toHaveBeenCalledWith('vi');
  });

  it('offers "open in my language" for a site language and saves the choice', () => {
    const { onPreferenceChange } = setup();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Open items in my language (VI)' }));
    expect(onPreferenceChange).toHaveBeenCalledWith('mine');
  });

  it('disables the option, with the reason, when the UI language is not a site language', () => {
    setup({ uiLanguage: 'fr' });
    const box = screen.getByRole('checkbox', { name: 'Your Studio language is not a language of this site' });
    expect(box).toBeDisabled();
  });

  it('renders nothing when the collection has no translatable field', () => {
    const { container } = render(
      <ItemLanguageSwitcher
        fields={[field('slug', { translatable: false })]}
        data={{}}
        languages={languages}
        defaultLanguage="en"
        language="en"
        onLanguageChange={() => {}}
        preference="default"
        onPreferenceChange={() => {}}
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });
});
describe('pickEnabledLanguage (#1164 LM13)', () => {
  const languages = [
    { code: 'en', enabled: true },
    { code: 'vi', enabled: true },
    { code: 'ja', enabled: false },
  ];
  it('takes the first candidate that is an enabled language of the site', () => {
    expect(pickEnabledLanguage([null, 'ja', 'vi', 'en'], languages)).toBe('vi');
    expect(pickEnabledLanguage(['de', undefined], languages)).toBeNull();
    expect(pickEnabledLanguage(['en'], [])).toBeNull();
  });
});

