import { describe, expect, it } from 'vitest';
import {
  collectTranslationRefs,
  metadataLanguageChain,
  resolveChoiceLabel,
  resolveMetadataText,
  setMetadataTranslation,
  translationRefKey,
} from '../metadata-translations';

const translations = {
  vi: { label: 'Tiêu đề', note: '  ', choices: { draft: 'Nháp' } },
  pt: { label: 'Título' },
  'pt-BR': { placeholder: 'Digite…' },
};

describe('metadataLanguageChain', () => {
  it('tries the exact tag, then the base language', () => {
    expect(metadataLanguageChain('pt-BR')).toEqual(['pt-BR', 'pt']);
    expect(metadataLanguageChain('vi')).toEqual(['vi']);
    expect(metadataLanguageChain(null)).toEqual([]);
  });
});

describe('resolveMetadataText', () => {
  it('uses the interface language when it has the text', () => {
    expect(resolveMetadataText('Title', translations, 'label', ['vi'])).toBe('Tiêu đề');
  });
  it('falls back to the base language, then to the original', () => {
    expect(resolveMetadataText('Title', translations, 'label', ['pt-BR', 'pt'])).toBe('Título');
    expect(resolveMetadataText('Title', translations, 'label', ['fr'])).toBe('Title');
  });
  it('treats a blank translation as missing', () => {
    expect(resolveMetadataText('Shown on the card', translations, 'note', ['vi'])).toBe('Shown on the card');
  });
  it('is null when there is neither a translation nor an original', () => {
    expect(resolveMetadataText(null, translations, 'note', ['fr'])).toBeNull();
    expect(resolveMetadataText('', {}, 'label', ['vi'])).toBeNull();
  });
  it('matches language codes whatever their case or separator', () => {
    expect(resolveMetadataText(null, translations, 'placeholder', ['pt_br'])).toBe('Digite…');
  });
  it('ignores a translations value that is not the expected shape', () => {
    expect(resolveMetadataText('Title', { vi: 'Tiêu đề' }, 'label', ['vi'])).toBe('Title');
    expect(resolveMetadataText('Title', ['vi'], 'label', ['vi'])).toBe('Title');
  });
});

describe('$t: references', () => {
  const strings = (key: string, language: string) =>
    (({ 'vi:fields.title': 'Tiêu đề (chuỗi)', 'en:fields.title': 'Title (string)' }) as Record<string, string>)[`${language}:${key}`];

  it('recognises a reference and refuses a malformed key', () => {
    expect(translationRefKey('$t:fields.title')).toBe('fields.title');
    expect(translationRefKey('$t:has space')).toBeNull();
    expect(translationRefKey('Title')).toBeNull();
  });
  it('resolves a reference in the original label through the chain', () => {
    expect(resolveMetadataText('$t:fields.title', {}, 'label', ['vi'], strings)).toBe('Tiêu đề (chuỗi)');
  });
  it('resolves a reference stored in a translation', () => {
    expect(resolveMetadataText('Title', { vi: { label: '$t:fields.title' } }, 'label', ['vi'], strings)).toBe('Tiêu đề (chuỗi)');
  });
  it('a reference with no string falls through, and never shows the raw reference', () => {
    expect(resolveMetadataText('Title', { fr: { label: '$t:fields.title' } }, 'label', ['fr'], strings)).toBe('Title');
    expect(resolveMetadataText('$t:fields.missing', {}, 'label', ['vi'], strings)).toBeNull();
  });
  it('collects every key a field refers to', () => {
    expect(collectTranslationRefs('$t:a', { vi: { label: '$t:b', choices: { x: '$t:c' } } }, 'plain').sort()).toEqual(['a', 'b', 'c']);
  });
});

describe('resolveChoiceLabel', () => {
  it('translates one choice and leaves the others on their own text', () => {
    expect(resolveChoiceLabel('draft', 'Draft', translations, ['vi'])).toBe('Nháp');
    expect(resolveChoiceLabel('live', 'Live', translations, ['vi'])).toBe('Live');
    expect(resolveChoiceLabel('live', undefined, translations, ['vi'])).toBeNull();
  });
});

describe('setMetadataTranslation', () => {
  it('writes one language and keeps the others and unknown keys', () => {
    const next = setMetadataTranslation({ vi: { label: 'Cũ', custom: 1 }, pt: { label: 'Título' } }, 'vi', { label: 'Mới' });
    expect(next).toEqual({ vi: { label: 'Mới', custom: 1 }, pt: { label: 'Título' } });
  });
  it('removes a key set to blank and an entry left empty', () => {
    expect(setMetadataTranslation({ vi: { label: 'Cũ' } }, 'vi', { label: ' ' })).toEqual({});
    expect(setMetadataTranslation({ vi: { label: 'Cũ', note: 'n' } }, 'vi', { note: '' })).toEqual({ vi: { label: 'Cũ' } });
  });
  it('keeps only the choices that have a label', () => {
    expect(setMetadataTranslation({}, 'vi', { choices: { draft: 'Nháp', live: '' } })).toEqual({ vi: { choices: { draft: 'Nháp' } } });
    expect(setMetadataTranslation({ vi: { choices: { draft: 'Nháp' } } }, 'vi', { choices: { draft: '' } })).toEqual({});
  });
  it('does not mutate what it was given', () => {
    const stored = { vi: { label: 'Cũ' } };
    setMetadataTranslation(stored, 'vi', { label: 'Mới' });
    expect(stored).toEqual({ vi: { label: 'Cũ' } });
  });
});
