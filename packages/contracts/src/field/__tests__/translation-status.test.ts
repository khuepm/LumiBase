import { describe, expect, it } from 'vitest';
import {
  approvedTranslationsOnly,
  changedTranslations,
  forbiddenLanguages,
  languageStatus,
  nextTranslationStatus,
  translationStatusOf,
  translationStatusView,
} from '../translation-status';

const FIELDS = [
  { name: 'title', translatable: true },
  { name: 'body', translatable: true },
  { name: 'views', translatable: false },
];

describe('changedTranslations', () => {
  it('lists the field and language of every translated value that differs', () => {
    const before = { title: { en: 'Hello', vi: 'Xin chào' }, body: { en: { type: 'doc' } }, views: 1 };
    const after = { title: { en: 'Hello', vi: 'Chào', fr: 'Bonjour' }, body: { en: { type: 'doc' } }, views: 2 };
    expect(changedTranslations(FIELDS, before, after)).toEqual([
      { field: 'title', language: 'vi' },
      { field: 'title', language: 'fr' },
    ]);
  });
  it('treats an empty value and an absent one as the same, and a removal as a change', () => {
    expect(changedTranslations(FIELDS, { title: { en: 'a' } }, { title: { en: 'a', vi: '' } })).toEqual([]);
    expect(changedTranslations(FIELDS, { title: { en: 'a', vi: 'b' } }, { title: { en: 'a' } })).toEqual([{ field: 'title', language: 'vi' }]);
    expect(changedTranslations(FIELDS, null, { title: { en: 'a' } })).toEqual([{ field: 'title', language: 'en' }]);
  });
  it('ignores fields that are not translatable', () => {
    expect(changedTranslations(FIELDS, { views: { en: 1 } }, { views: { en: 2 } })).toEqual([]);
  });
});

describe('status', () => {
  const data = { title: { en: 'Hello', vi: 'Xin chào', fr: '' }, body: { en: 'x' } };
  const stored = { title: { vi: 'approved', en: 'machine' } };
  it('derives missing and draft, and reads the stored ones', () => {
    expect(translationStatusOf(stored, data, 'title', 'vi')).toBe('approved');
    expect(translationStatusOf(stored, data, 'title', 'en')).toBe('machine');
    expect(translationStatusOf(stored, data, 'title', 'fr')).toBe('missing');
    expect(translationStatusOf(stored, data, 'body', 'en')).toBe('draft');
    expect(translationStatusOf({ title: { vi: 'nonsense' } }, data, 'title', 'vi')).toBe('draft');
    // A stored status without a value is still missing.
    expect(translationStatusOf({ body: { vi: 'approved' } }, data, 'body', 'vi')).toBe('missing');
  });
  it('a changed value goes back to draft; an explicit status wins', () => {
    expect(nextTranslationStatus(stored, [{ field: 'title', language: 'vi' }])).toEqual({ title: { en: 'machine' } });
    expect(nextTranslationStatus(stored, [{ field: 'title', language: 'vi' }], [{ field: 'title', language: 'vi', status: 'machine' }])).toEqual({
      title: { en: 'machine', vi: 'machine' },
    });
    expect(nextTranslationStatus(stored, [], [{ field: 'title', language: 'en', status: 'draft' }, { field: 'title', language: 'vi', status: 'draft' }])).toEqual({});
    expect(stored).toEqual({ title: { vi: 'approved', en: 'machine' } });
  });
  it('never writes to Object.prototype for a field or language named __proto__', () => {
    const set = [
      { field: '__proto__', language: 'polluted', status: 'approved' as const },
      { field: 'title', language: '__proto__', status: 'approved' as const },
    ];
    const next = nextTranslationStatus({ title: { en: 'approved' } }, [{ field: '__proto__', language: 'toString' }], set);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(typeof {}.toString).toBe('function');
    expect(Object.keys(next)).toEqual(['title', '__proto__']);
  });
  it('gives a view per field and one status per language', () => {
    const view = translationStatusView(FIELDS, data, stored, ['en', 'vi', 'fr']);
    expect(view).toEqual({
      title: { en: 'machine', vi: 'approved', fr: 'missing' },
      body: { en: 'draft', vi: 'missing', fr: 'missing' },
    });
    expect(languageStatus(view, 'en')).toBe('machine');
    expect(languageStatus(view, 'vi')).toBe('approved');
    expect(languageStatus(view, 'fr')).toBe('missing');
  });
});

describe('approvedTranslationsOnly', () => {
  it('keeps approved values and everything that is not translatable', () => {
    const data = { title: { en: 'Hello', vi: 'Xin chào' }, body: { en: 'x' }, views: 3 };
    expect(approvedTranslationsOnly(FIELDS, data, { title: { vi: 'approved', en: 'review' } })).toEqual({ title: { vi: 'Xin chào' }, body: {}, views: 3 });
    expect(data.title).toEqual({ en: 'Hello', vi: 'Xin chào' });
  });
});

describe('forbiddenLanguages', () => {
  const changes = [{ language: 'vi' }, { language: 'fr' }, { language: 'vi' }];
  it('has no limit when the permission names no languages', () => {
    expect(forbiddenLanguages(changes, null)).toEqual([]);
    expect(forbiddenLanguages(changes, undefined)).toEqual([]);
  });
  it('lists the changed languages outside the allowed ones', () => {
    expect(forbiddenLanguages(changes, ['VI'])).toEqual(['fr']);
    expect(forbiddenLanguages(changes, [])).toEqual(['vi', 'fr']);
    expect(forbiddenLanguages(changes, ['vi', 'fr'])).toEqual([]);
  });
});
