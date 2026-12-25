import { describe, expect, it } from 'vitest';
import type { CompiledField } from '../schema-service';
import { validateItem } from '../validation';

function field(name: string, type: string, extra: Partial<CompiledField> = {}): CompiledField {
  return {
    id: `f-${name}`,
    name,
    type,
    interface: 'input',
    display: null,
    label: null,
    note: null,
    defaultValue: null,
    nullable: true,
    unique: false,
    indexed: false,
    searchable: false,
    length: null,
    precision: null,
    scale: null,
    special: [],
    translations: {},
    options: {},
    displayOptions: {},
    validation: {},
    conditions: [],
    required: false,
    readonly: false,
    hidden: false,
    encrypted: false,
    classification: 'none',
    versioned: false,
    rawEnabled: true,
    width: 'full',
    group: null,
    sortOrder: 0,
    ...extra,
  };
}

const codes = (result: ReturnType<typeof validateItem>) =>
  result.ok ? [] : result.issues.map((i) => `${i.field}:${i.code}`);

describe('validateItem — translatable fields (#1164 LM4)', () => {
  const title = field('title', 'string', { translatable: true, options: { maxLength: 5 } });

  it('accepts a map of the field type keyed by language code', () => {
    const result = validateItem([title], { title: { en: 'Hello', vi: 'Chào', 'pt-BR': null } });
    expect(result).toEqual({ ok: true, data: { title: { en: 'Hello', vi: 'Chào', 'pt-BR': null } } });
  });

  it('accepts null and a missing value when the field is not required', () => {
    expect(validateItem([title], { title: null }).ok).toBe(true);
    expect(validateItem([title], {}).ok).toBe(true);
    expect(validateItem([title], { title: {} }).ok).toBe(true);
  });

  it('refuses a flat value', () => {
    expect(codes(validateItem([title], { title: 'Hello' }))).toEqual(['title:translatable_map_expected']);
    expect(codes(validateItem([title], { title: ['Hello'] }))).toEqual(['title:translatable_map_expected']);
  });

  it('refuses a key that is not a language code', () => {
    expect(codes(validateItem([title], { title: { 'not a code': 'x' } }))).toEqual(['title.not a code:invalid_language_code']);
  });

  it('applies the type and the options of the field to each language', () => {
    expect(codes(validateItem([title], { title: { en: 'Hello', vi: 12 } }))).toEqual(['title.vi:invalid_type']);
    expect(codes(validateItem([title], { title: { en: 'Too long' } }))).toEqual(['title.en:too_long']);
  });

  it('applies validation rules to each language', () => {
    const email = field('contact', 'string', { translatable: true, validation: { rules: [{ rule: 'email' }] } });
    expect(validateItem([email], { contact: { en: 'a@b.co' } }).ok).toBe(true);
    expect(codes(validateItem([email], { contact: { en: 'a@b.co', vi: 'nope' } }))).toEqual(['contact.vi:invalid_format']);
  });

  it('asks for the map itself when the field is required', () => {
    const required = field('title', 'string', { translatable: true, required: true });
    expect(validateItem([required], { title: { en: 'Hi' } }).ok).toBe(true);
    expect(validateItem([required], { title: null }).ok).toBe(false);
    expect(validateItem([required], {}).ok).toBe(false);
    // A partial update that does not touch the field leaves it alone.
    expect(validateItem([required], {}, { partial: true }).ok).toBe(true);
  });

  it('keeps a legacy translatable-text field (type json) as a map of anything', () => {
    const legacy = field('headline', 'json', { interface: 'translatable-text', translatable: true });
    expect(validateItem([legacy], { headline: { en: 'Hi', vi: 'Chào' } }).ok).toBe(true);
    expect(codes(validateItem([legacy], { headline: 'Hi' }))).toEqual(['headline:translatable_map_expected']);
  });

  it('works inside a block without per-block setup', () => {
    const body = field('body', 'blocks', { interface: 'blocks', options: { allowedBlocks: ['hero'] } });
    const blockTemplates = new Map([['hero', [field('heading', 'string', { translatable: true })]]]);
    const ok = validateItem([body], { body: [{ type: 'hero', data: { heading: { en: 'Hi', vi: 'Chào' } } }] }, { blockTemplates });
    expect(ok.ok).toBe(true);
    const bad = validateItem([body], { body: [{ type: 'hero', data: { heading: 'Hi' } }] }, { blockTemplates });
    expect(codes(bad)).toEqual(['body.0.data.heading:translatable_map_expected']);
  });

  it('leaves a field without the flag alone, whatever its interface', () => {
    const plain = field('title', 'string');
    expect(validateItem([plain], { title: 'Hello' }).ok).toBe(true);
    expect(validateItem([plain], { title: { en: 'Hello' } }).ok).toBe(false);
  });
});

describe('validateItem — per-language rules (#1164 LM5)', () => {
  const languages = { defaultLanguage: 'vi', enabled: ['vi', 'en'], known: ['vi', 'en', 'ja'] };
  const issues = (result: ReturnType<typeof validateItem>) =>
    result.ok ? [] : result.issues.map((i) => `${i.field}:${i.code}:${i.locale ?? '-'}`);

  it('required asks for the default language by default', () => {
    const title = field('title', 'string', { translatable: true, required: true });
    expect(validateItem([title], { title: { vi: 'Chào' } }, { languages }).ok).toBe(true);
    expect(issues(validateItem([title], { title: { en: 'Hello' } }, { languages }))).toEqual(['title.vi:required:vi']);
    expect(issues(validateItem([title], { title: { vi: '  ', en: 'Hello' } }, { languages }))).toEqual(['title.vi:required:vi']);
    expect(issues(validateItem([title], { title: null }, { languages }))).toEqual(['title.vi:required:vi']);
    expect(issues(validateItem([title], {}, { languages }))).toEqual(['title.vi:required:vi']);
  });

  it('required can ask for every enabled language', () => {
    const title = field('title', 'string', { translatable: true, required: true, options: { translatableRequired: 'all' } });
    expect(validateItem([title], { title: { vi: 'Chào', en: 'Hello' } }, { languages }).ok).toBe(true);
    expect(issues(validateItem([title], { title: { vi: 'Chào' } }, { languages }))).toEqual(['title.en:required:en']);
    // `ja` is in the registry but not enabled: it is not demanded.
    expect(issues(validateItem([title], { title: {} }, { languages }))).toEqual(['title.vi:required:vi', 'title.en:required:en']);
  });

  it('a field that is not required demands no language', () => {
    const title = field('title', 'string', { translatable: true, options: { translatableRequired: 'all' } });
    expect(validateItem([title], { title: {} }, { languages }).ok).toBe(true);
  });

  it('refuses a language that is not in the registry, and accepts a disabled one', () => {
    const title = field('title', 'string', { translatable: true });
    expect(validateItem([title], { title: { ja: 'こんにちは' } }, { languages }).ok).toBe(true);
    expect(issues(validateItem([title], { title: { vi: 'Chào', fr: 'Salut' } }, { languages }))).toEqual([
      'title.fr:locale_not_supported:fr',
    ]);
  });

  it('drops an empty value left behind by a removed language', () => {
    const title = field('title', 'string', { translatable: true });
    const result = validateItem([title], { title: { vi: 'Chào', fr: '', de: null } }, { languages });
    expect(result).toEqual({ ok: true, data: { title: { vi: 'Chào' } } });
  });

  it('names the language of a type or rule failure', () => {
    const title = field('title', 'string', { translatable: true, options: { maxLength: 3 } });
    expect(issues(validateItem([title], { title: { vi: 'Chào', en: 'Hello' } }, { languages }))).toEqual([
      'title.vi:too_long:vi',
      'title.en:too_long:en',
    ]);
  });

  it('names the language of a failure inside a block', () => {
    const body = field('body', 'blocks', { interface: 'blocks', options: { allowedBlocks: ['hero'] } });
    const blockTemplates = new Map([['hero', [field('heading', 'string', { translatable: true, required: true })]]]);
    const result = validateItem([body], { body: [{ type: 'hero', data: { heading: { en: 'Hi' } } }] }, { blockTemplates, languages });
    expect(issues(result)).toEqual(['body.0.data.heading.vi:required:vi']);
  });

  it('without the site languages only the shape is checked', () => {
    const title = field('title', 'string', { translatable: true, required: true });
    expect(validateItem([title], { title: { fr: 'Salut' } }).ok).toBe(true);
  });
});
