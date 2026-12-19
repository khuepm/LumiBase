import { describe, expect, it } from 'vitest';
import {
  buildLanguageRegistry,
  canonicalizeLanguageCode,
  checkLanguageRegistry,
  defaultSiteLanguage,
  languageDirectionOf,
  normalizeLanguageRegistry,
  resolveFallbackChain,
  SiteLanguageCreateSchema,
  validateLanguageRegistrySetting,
  type SiteLanguage,
} from '../languages';

const lang = (code: string, over: Partial<SiteLanguage> = {}): SiteLanguage => ({ ...defaultSiteLanguage(code), ...over });

describe('canonicalizeLanguageCode', () => {
  it.each([
    ['en', 'en'],
    ['EN', 'en'],
    ['pt-br', 'pt-BR'],
    ['pt_BR', 'pt-BR'],
    ['zh-hant-tw', 'zh-Hant-TW'],
    ['es-419', 'es-419'],
    ['fil', 'fil'],
    [' vi ', 'vi'],
  ])('%s → %s', (input, expected) => {
    expect(canonicalizeLanguageCode(input)).toBe(expected);
  });

  it.each(['', 'e', 'english', 'en-', 'en--US', 'en-USA', '12', 'en US', 'x-private', 'en-u-ca-gregory', null, 42])(
    'refuses %s',
    (input) => {
      expect(canonicalizeLanguageCode(input)).toBeNull();
    },
  );
});

describe('languageDirectionOf', () => {
  it('uses the script subtag before the base language', () => {
    expect(languageDirectionOf('ar')).toBe('rtl');
    expect(languageDirectionOf('ar-EG')).toBe('rtl');
    expect(languageDirectionOf('az-Arab')).toBe('rtl');
    expect(languageDirectionOf('ks-Deva')).toBe('ltr');
    expect(languageDirectionOf('vi')).toBe('ltr');
    expect(languageDirectionOf(undefined)).toBe('ltr');
  });
});

describe('SiteLanguageCreateSchema', () => {
  it('canonicalizes the code and the fallback codes', () => {
    expect(SiteLanguageCreateSchema.parse({ code: 'PT-br', fallback: ['PT'] })).toEqual({ code: 'pt-BR', fallback: ['pt'] });
  });
  it('refuses a malformed code', () => {
    expect(SiteLanguageCreateSchema.safeParse({ code: 'english' }).success).toBe(false);
  });
});

describe('checkLanguageRegistry', () => {
  it('accepts a valid registry', () => {
    expect(checkLanguageRegistry([lang('en'), lang('pt'), lang('pt-BR', { fallback: ['pt'] })], 'en')).toBeNull();
  });
  it.each([
    ['LANGUAGE_DUPLICATE', [lang('en'), lang('en')]],
    ['LANGUAGE_DEFAULT_MISSING', [lang('vi')]],
    ['LANGUAGE_DEFAULT_DISABLED', [lang('en', { enabled: false })]],
    ['LANGUAGE_FALLBACK_SELF', [lang('en'), lang('vi', { fallback: ['vi'] })]],
    ['LANGUAGE_FALLBACK_UNKNOWN', [lang('en'), lang('vi', { fallback: ['fr'] })]],
    ['LANGUAGE_FALLBACK_DISABLED', [lang('en'), lang('fr', { enabled: false }), lang('vi', { fallback: ['fr'] })]],
    ['LANGUAGE_FALLBACK_CYCLE', [lang('en'), lang('fr', { fallback: ['vi'] }), lang('vi', { fallback: ['fr'] })]],
  ] as const)('reports %s', (code, languages) => {
    expect(checkLanguageRegistry(languages, 'en')?.code).toBe(code);
  });
  it('finds a cycle longer than two', () => {
    const languages = [lang('en'), lang('a1', { fallback: ['b1'] }), lang('b1', { fallback: ['c1'] }), lang('c1', { fallback: ['a1'] })]
      .map((l) => ({ ...l, code: l.code.replace('1', 'a') }))
      .map((l) => ({ ...l, fallback: l.fallback.map((f) => f.replace('1', 'a')) }));
    expect(checkLanguageRegistry(languages, 'en')?.code).toBe('LANGUAGE_FALLBACK_CYCLE');
  });
  it('caps the list at 100 languages', () => {
    const many = Array.from({ length: 101 }, (_, i) => lang(`a${String.fromCharCode(97 + (i % 26))}-${String(100 + i)}`));
    expect(checkLanguageRegistry(many)?.code).toBe('LANGUAGE_LIMIT');
  });
});

describe('normalizeLanguageRegistry', () => {
  it('reads no setting as the default language alone', () => {
    const view = normalizeLanguageRegistry(undefined, 'vi');
    expect(view.defaultLanguage).toBe('vi');
    expect(view.supported).toEqual(['vi']);
    expect(view.languages[0]).toMatchObject({ code: 'vi', name: 'Tiếng Việt', direction: 'ltr', enabled: true });
  });
  it('reads the legacy { supported } shape, dropping bad codes and repeats', () => {
    const view = normalizeLanguageRegistry({ supported: ['en', 'ar', 'en', 'not a tag', 7] }, 'en');
    expect(view.supported).toEqual(['en', 'ar']);
    expect(view.languages[1]).toMatchObject({ code: 'ar', direction: 'rtl' });
  });
  it('prepends a default language the stored list forgot and enables it', () => {
    expect(normalizeLanguageRegistry({ supported: ['vi'] }, 'en').supported).toEqual(['en', 'vi']);
    const stored = buildLanguageRegistry([lang('en', { enabled: false }), lang('vi')]);
    expect(normalizeLanguageRegistry(stored, 'en').supported).toEqual(['en', 'vi']);
  });
  it('keeps the stored registry shape, order and disabled languages', () => {
    const stored = buildLanguageRegistry([lang('vi'), lang('en'), lang('fr', { enabled: false, name: 'French (draft)' })]);
    const view = normalizeLanguageRegistry(stored, 'en');
    expect(view.languages.map((l) => l.code)).toEqual(['vi', 'en', 'fr']);
    expect(view.supported).toEqual(['vi', 'en']);
    expect(view.languages[2]!.name).toBe('French (draft)');
  });
  it('drops dangling fallback targets instead of failing the read', () => {
    const stored = { languages: [lang('en'), lang('vi', { fallback: ['fr', 'en'] })] };
    expect(normalizeLanguageRegistry(stored, 'en').languages[1]!.fallback).toEqual(['en']);
  });
});

describe('resolveFallbackChain', () => {
  const view = normalizeLanguageRegistry(
    buildLanguageRegistry([lang('en'), lang('pt'), lang('pt-BR', { fallback: ['pt'] }), lang('pt-PT', { fallback: ['pt-BR'] }), lang('vi')]),
    'en',
  );
  it('walks the chain, then the default language', () => {
    expect(resolveFallbackChain(view, 'pt-BR')).toEqual(['pt', 'en']);
    expect(resolveFallbackChain(view, 'pt-PT')).toEqual(['pt-BR', 'pt', 'en']);
    expect(resolveFallbackChain(view, 'vi')).toEqual(['en']);
  });
  it('is empty for the default language', () => {
    expect(resolveFallbackChain(view, 'en')).toEqual([]);
  });
});

describe('validateLanguageRegistrySetting', () => {
  it('accepts the legacy shape and returns the registry shape', () => {
    const checked = validateLanguageRegistrySetting({ supported: ['EN', 'vi'] });
    expect(checked.ok && checked.value.supported).toEqual(['en', 'vi']);
  });
  it('refuses bad codes, repeats and loops', () => {
    expect(validateLanguageRegistrySetting({ supported: ['english'] }).ok).toBe(false);
    expect(validateLanguageRegistrySetting({ languages: [lang('en'), lang('en')] }).ok).toBe(false);
    expect(validateLanguageRegistrySetting({ languages: [lang('en', { fallback: ['en'] })] }).ok).toBe(false);
    expect(validateLanguageRegistrySetting('en,vi').ok).toBe(false);
    expect(validateLanguageRegistrySetting({}).ok).toBe(false);
  });
});
