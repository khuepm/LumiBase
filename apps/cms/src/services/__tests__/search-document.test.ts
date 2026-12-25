import { SEARCH_META_ATTRS } from '@lumibase/runtime';
import { describe, expect, it } from 'vitest';
import {
  buildSearchDocument,
  deriveTitle,
  localeSearchAttributes,
  localizeSearchHit,
  stripSearchInternals,
  type SearchLocalization,
} from '../search-document';

describe('buildSearchDocument', () => {
  it('adds reserved meta attrs and keeps the item data searchable', () => {
    const doc = buildSearchDocument('articles', 'i1', {
      title: 'Hà Nội mùa thu',
      body: 'Thủ đô nghìn năm',
      updated_at: '2026-06-01T00:00:00.000Z',
    });
    expect(doc.id).toBe('i1');
    expect(doc[SEARCH_META_ATTRS.collection]).toBe('articles');
    expect(doc[SEARCH_META_ATTRS.title]).toBe('Hà Nội mùa thu');
    expect(doc[SEARCH_META_ATTRS.updatedAt]).toBe('2026-06-01T00:00:00.000Z');
    expect(doc.body).toBe('Thủ đô nghìn năm');
  });

  it('falls back through title candidates then first string then id', () => {
    expect(buildSearchDocument('c', 'i', { name: 'By name' })[SEARCH_META_ATTRS.title]).toBe('By name');
    expect(buildSearchDocument('c', 'i', { foo: 'first string' })[SEARCH_META_ATTRS.title]).toBe('first string');
    expect(buildSearchDocument('c', 'i', { n: 5 })[SEARCH_META_ATTRS.title]).toBe('i');
  });

  it('omits _updatedAt when no usable timestamp is present', () => {
    const doc = buildSearchDocument('c', 'i', { title: 't' });
    expect(SEARCH_META_ATTRS.updatedAt in doc).toBe(false);
  });
});

describe('per-language search document (#1164 LM7)', () => {
  const l10n: SearchLocalization = {
    defaultLanguage: 'en',
    languages: [
      { code: 'en', chain: ['en'] },
      { code: 'vi', chain: ['vi', 'en'] },
      { code: 'fr-CA', chain: ['fr-CA', 'fr', 'en'] },
    ],
    fields: ['title', 'body'],
    blocks: ['sections'],
    templates: { hero: ['heading'], group: [] },
    plain: ['sku', 'tags', 'missing'],
  };
  const data = {
    title: { en: 'Zebra crossing', vi: 'Ngựa vằn' },
    body: { en: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Stripes' }] }] } },
    sku: 'SKU-77',
    tags: { color: 'crimson', sizes: ['large', 7] },
    sections: [
      { id: 'b1', type: 'hero', data: { heading: { en: 'Welcome', vi: 'Chào mừng' }, align: 'left' } },
      { id: 'b2', type: 'group', data: { children: [{ id: 'b3', type: 'hero', data: { heading: { en: 'Nested' } } }] } },
    ],
  };

  it('keeps the stored data and adds the text each language reads', () => {
    const doc = buildSearchDocument('posts', 'p1', data, l10n) as Record<string, unknown>;
    expect(doc.title).toEqual(data.title);
    expect(doc[SEARCH_META_ATTRS.title]).toBe('Zebra crossing');
    expect(doc._lang).toBe('en');
    expect(doc._l10n).toEqual({
      en: { title: 'Zebra crossing', body: 'Stripes', sections: 'Welcome left Nested' },
      // `body` and the nested heading have no Vietnamese: the chain supplies English.
      vi: { title: 'Ngựa vằn', body: 'Stripes', sections: 'Chào mừng left Nested' },
      'fr-CA': { title: 'Zebra crossing', body: 'Stripes', sections: 'Welcome left Nested' },
    });
    // Every leaf is written, empty when there is no text: the engine refuses a search naming a leaf no document has.
    expect(doc._flat).toEqual({ sku: 'SKU-77', tags: 'crimson large 7', missing: '' });
    const empty = buildSearchDocument('posts', 'p2', {}, l10n) as Record<string, unknown>;
    expect((empty._l10n as Record<string, unknown>).vi).toEqual({ title: '', body: '', sections: '' });
  });

  it('a document without localization is unchanged', () => {
    const doc = buildSearchDocument('posts', 'p1', { title: 'Plain' }) as Record<string, unknown>;
    expect(Object.keys(doc).sort()).toEqual(['_collection', '_title', 'id', 'title'].sort());
    expect(buildSearchDocument('posts', 'p1', { title: 'Plain' }, null)).toEqual(doc);
  });

  it('title of a translatable field: the default language, else any language', () => {
    expect(deriveTitle('i', { title: { vi: 'Chỉ tiếng Việt' } }, 'en')).toBe('Chỉ tiếng Việt');
    expect(deriveTitle('i', { title: { en: 'English', vi: 'Việt' } }, 'vi')).toBe('Việt');
    // Without a document language a map is not a title (documents indexed earlier).
    expect(deriveTitle('i', { title: { en: 'English' } })).toBe('i');
  });

  it('searches readable fields only, translatable ones through their language leaf', () => {
    // `hidden_from_search` is a field with `searchable: false`: it is in none of the lists.
    const names = ['title', 'body', 'sku', 'tags', 'sections', 'hidden_from_search'];
    expect(localeSearchAttributes(l10n, names, 'vi')).toEqual([
      '_l10n.vi.title',
      '_l10n.vi.body',
      '_flat.sku',
      '_flat.tags',
      '_l10n.vi.sections',
    ]);
    expect(localeSearchAttributes(l10n, names, 'vi', (f) => f !== 'title' && f !== 'tags')).toEqual([
      '_l10n.vi.body',
      '_flat.sku',
      '_l10n.vi.sections',
    ]);
  });

  it('a hit is returned in the reader language, without the indexing attributes', () => {
    const raw = buildSearchDocument('posts', 'p1', data, l10n) as Record<string, unknown>;
    const hit = localizeSearchHit(raw, raw, l10n, 'vi');
    expect(hit.title).toBe('Ngựa vằn');
    expect(hit.body).toBe('Stripes');
    expect(hit._title).toBe('Ngựa vằn');
    expect(hit.sku).toBe('SKU-77');
    for (const key of ['_l10n', '_lang', '_flat']) expect(key in hit).toBe(false);
    // A field the mask removed is not put back.
    const { title: _hidden, ...visible } = raw;
    expect('title' in localizeSearchHit(raw, visible, l10n, 'vi')).toBe(false);
    expect(stripSearchInternals(raw)).not.toHaveProperty('_l10n');
    // A document indexed before per-language search keeps its maps.
    const old = { id: 'p0', _title: 'x', title: { en: 'Old' } };
    expect(localizeSearchHit(old, old, l10n, 'vi')).toEqual(old);
  });
});
