import { describe, expect, it } from 'vitest';
import { pickTranslation } from '@lumibase/contracts/schemas';
import type { CompiledField } from '../schema-service';
import { flattenTranslatable, localeCacheToken, localeMetaOf, localizeFilter, localizeSort, type LocaleRead } from '../locale-resolution';

const field = (name: string, type: string, extra: Partial<CompiledField> = {}) =>
  ({ id: `f-${name}`, name, type, interface: 'input', options: {}, special: [], required: false, ...extra }) as CompiledField;

const read = (chain: string[]): LocaleRead => ({ locale: chain[0]!, chain, fallbacks: new Map() });

describe('pickTranslation', () => {
  it('takes the requested language, then the chain in order', () => {
    expect(pickTranslation({ en: 'Hi', vi: 'Chào' }, ['vi', 'en'])).toEqual({ value: 'Chào', locale: 'vi' });
    expect(pickTranslation({ en: 'Hi', vi: '  ' }, ['vi', 'fr', 'en'])).toEqual({ value: 'Hi', locale: 'en' });
    expect(pickTranslation({ en: 'Hi', fr: 'Salut' }, ['vi', 'fr', 'en'])).toEqual({ value: 'Salut', locale: 'fr' });
  });
  it('is null when no language of the chain has a value', () => {
    expect(pickTranslation({ en: 'Hi' }, ['vi'])).toEqual({ value: null, locale: null });
    expect(pickTranslation({}, ['vi', 'en'])).toEqual({ value: null, locale: null });
    expect(pickTranslation(null, ['vi'])).toEqual({ value: null, locale: null });
  });
  it('treats an empty rich-text document as missing', () => {
    const doc = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Hi' }] }] };
    expect(pickTranslation({ vi: { type: 'doc', content: [] }, en: doc }, ['vi', 'en'])).toEqual({ value: doc, locale: 'en' });
  });
  it('returns a value that is not a language map as it is', () => {
    expect(pickTranslation('Old', ['vi'])).toEqual({ value: 'Old', locale: null });
  });
});

describe('flattenTranslatable', () => {
  const fields = [
    field('title', 'string', { translatable: true }),
    field('summary', 'text', { translatable: true }),
    field('views', 'integer'),
    field('body', 'blocks', { interface: 'blocks' }),
  ];
  const templates = new Map([['hero', [field('heading', 'string', { translatable: true }), field('align', 'string')]]]);

  it('flattens translatable fields, leaves the rest, and records fallbacks by path', () => {
    const r = read(['vi', 'en']);
    const data = {
      title: { en: 'Hello', vi: 'Xin chào' },
      summary: { en: 'Only English' },
      views: 3,
      body: [
        { id: 'b1', type: 'hero', data: { heading: { en: 'Welcome' }, align: 'left' } },
        { id: 'b2', type: 'unknown', data: { heading: { en: 'x' } } },
      ],
    };
    const out = flattenTranslatable(fields, data, r, 'item1', templates);
    expect(out).toEqual({
      title: 'Xin chào',
      summary: 'Only English',
      views: 3,
      body: [
        { id: 'b1', type: 'hero', data: { heading: 'Welcome', align: 'left' } },
        { id: 'b2', type: 'unknown', data: { heading: { en: 'x' } } },
      ],
    });
    expect(localeMetaOf(r)).toEqual({
      locale: 'vi',
      fallback: ['en'],
      fallbacks: { item1: { summary: 'en', 'body.0.data.heading': 'en' } },
    });
    // The stored data is not changed.
    expect(data.title).toEqual({ en: 'Hello', vi: 'Xin chào' });
  });

  it('with fallback off a missing language is null and nothing is recorded', () => {
    const r = read(['vi']);
    expect(flattenTranslatable(fields, { title: { en: 'Hello' } }, r, 'item1')).toEqual({ title: null });
    expect(localeMetaOf(r).fallbacks).toEqual({});
  });

  it('does not add fields that were projected away', () => {
    expect(flattenTranslatable(fields, { views: 3 }, read(['vi']), 'i')).toEqual({ views: 3 });
  });
});

describe('filter and sort in the requested language', () => {
  const translatable = new Set(['title', 'slug']);
  it('rewrites conditions on translatable fields, at any depth', () => {
    expect(
      localizeFilter({ title: { _contains: 'a' }, views: { _gt: 1 }, _or: [{ slug: { _eq: 'x' } }, { _and: [{ title: { _null: true } }] }] }, translatable, 'vi'),
    ).toEqual({ 'title.vi': { _contains: 'a' }, views: { _gt: 1 }, _or: [{ 'slug.vi': { _eq: 'x' } }, { _and: [{ 'title.vi': { _null: true } }] }] });
    expect(localizeFilter(undefined, translatable, 'vi')).toBeUndefined();
  });
  it('rewrites sort tokens and keeps their direction', () => {
    expect(localizeSort(['-title', 'views', '+slug'], translatable, 'pt-BR')).toEqual(['-title.pt-BR', 'views', '+slug.pt-BR']);
    expect(localizeSort(undefined, translatable, 'vi')).toBeUndefined();
  });
});

describe('cache token', () => {
  it('is the resolved chain, so the same resolution shares a key', () => {
    expect(localeCacheToken(read(['vi', 'en']))).toBe('vi>en');
    expect(localeCacheToken(read(['vi']))).toBe('vi');
    expect(localeCacheToken(null)).toBeUndefined();
  });
});
