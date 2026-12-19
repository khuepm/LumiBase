import { describe, expect, it } from 'vitest';
import {
  canBeTranslatable,
  isEmptyTranslation,
  isLocaleMap,
  isTranslatableField,
  resolveTranslatableFlag,
  translatableRefusal,
} from '../translatable';

describe('translatable flag', () => {
  it('reads the flag and nothing else', () => {
    expect(isTranslatableField({ translatable: true })).toBe(true);
    expect(isTranslatableField({ translatable: false })).toBe(false);
    expect(isTranslatableField({})).toBe(false);
    expect(isTranslatableField(undefined)).toBe(false);
    // The interface id alone no longer marks a field.
    expect(isTranslatableField({ interface: 'translatable-text' } as never)).toBe(false);
  });

  it('a translatable-text field is translatable when it is written, flag or not', () => {
    expect(resolveTranslatableFlag({ interface: 'translatable-text' })).toBe(true);
    expect(resolveTranslatableFlag({ interface: 'translatable-text', translatable: false })).toBe(true);
    expect(resolveTranslatableFlag({ interface: 'input' })).toBe(false);
    expect(resolveTranslatableFlag({ interface: 'input', translatable: true })).toBe(true);
  });

  it('allows the types that carry language', () => {
    for (const type of ['string', 'text', 'richtext', 'json', 'file']) {
      expect(canBeTranslatable({ type, interface: 'input' })).toBe(true);
    }
    expect(canBeTranslatable({ type: 'string', interface: 'slug' })).toBe(true);
    expect(canBeTranslatable({ type: 'json', interface: 'translatable-text' })).toBe(true);
  });

  it('refuses relations, numbers, dates, booleans, ids and encrypted fields', () => {
    for (const type of ['integer', 'decimal', 'boolean', 'date', 'datetime', 'uuid', 'blocks', 'geopoint']) {
      expect(translatableRefusal({ type, interface: 'input' })?.code).toBe('TRANSLATABLE_TYPE_UNSUPPORTED');
    }
    for (const iface of ['m2o', 'select-dropdown-m2o', 'list-o2m', 'list-m2m', 'list-m2a', 'relation-m2m', 'translations']) {
      expect(translatableRefusal({ type: 'string', interface: iface })?.code).toBe('TRANSLATABLE_RELATION');
    }
    expect(translatableRefusal({ type: 'string', encrypted: true })?.code).toBe('TRANSLATABLE_ENCRYPTED');
    expect(translatableRefusal({ type: 'string', classification: 'pii' })?.code).toBe('TRANSLATABLE_ENCRYPTED');
    expect(translatableRefusal({ type: 'string', system: true })?.code).toBe('TRANSLATABLE_PRIMARY_KEY');
    expect(translatableRefusal({ name: 'price', type: 'decimal' })?.message).toContain('"price"');
  });

  it('recognises a language map', () => {
    expect(isLocaleMap({ en: 'Hi', 'pt-BR': 'Oi' })).toBe(true);
    expect(isLocaleMap({})).toBe(true);
    expect(isLocaleMap({ title: 'Hi' })).toBe(false);
    expect(isLocaleMap('Hi')).toBe(false);
    expect(isLocaleMap(['en'])).toBe(false);
    expect(isLocaleMap(null)).toBe(false);
  });

  it('knows an empty translation', () => {
    for (const empty of [null, undefined, '', '   ', [], {}, { type: 'doc', version: 1, content: [] }]) {
      expect(isEmptyTranslation(empty)).toBe(true);
    }
    expect(isEmptyTranslation({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: ' ' }] }] })).toBe(true);
    expect(isEmptyTranslation({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Hi' }] }] })).toBe(false);
    expect(isEmptyTranslation({ type: 'doc', content: [{ type: 'image', attrs: { src: 'x' } }] })).toBe(false);
    expect(isEmptyTranslation('Hi')).toBe(false);
    expect(isEmptyTranslation(0)).toBe(false);
    expect(isEmptyTranslation({ a: 1 })).toBe(false);
  });
});
