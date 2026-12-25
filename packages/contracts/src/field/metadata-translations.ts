/**
 * Translations of schema metadata (#1164 LM9): what a collection and a field
 * are called in each interface language. Stored in the existing `translations`
 * JSON of `lumibase_collections` and `lumibase_fields`:
 *
 *   { "vi": { "label": "Tiêu đề", "note": "…", "placeholder": "…", "choices": { "draft": "Nháp" } } }
 *
 * API names never change; only what Studio shows does. No dependencies: safe
 * to import from a client bundle's first chunk.
 */

/** Text of a field in one interface language. */
export interface FieldMetadataTranslation {
  label?: string;
  note?: string;
  placeholder?: string;
  /** Choice value → the label shown for it. */
  choices?: Record<string, string>;
}

/** Text of a collection in one interface language. `label` is the singular name. */
export interface CollectionMetadataTranslation {
  label?: string;
  pluralLabel?: string;
  note?: string;
}

/** The text keys of a metadata translation that hold one string. */
export type MetadataTextKey = 'label' | 'note' | 'placeholder' | 'pluralLabel';

/** A label that points at a translation string instead of holding text: `$t:nav.posts`. */
export const TRANSLATION_REF_PREFIX = '$t:';

const REF_KEY = /^[A-Za-z0-9_.:-]{1,200}$/;

/** The translation-string key a label refers to, or `null` when it is plain text. */
export function translationRefKey(text: unknown): string | null {
  if (typeof text !== 'string' || !text.startsWith(TRANSLATION_REF_PREFIX)) return null;
  const key = text.slice(TRANSLATION_REF_PREFIX.length).trim();
  return REF_KEY.test(key) ? key : null;
}

/** Languages to try for an interface language, most specific first: `pt-BR` → `pt-BR`, `pt`. */
export function metadataLanguageChain(language: string | null | undefined): string[] {
  if (!language) return [];
  const tag = language.replace(/_/g, '-');
  const base = tag.split('-')[0]!;
  return base === tag ? [tag] : [tag, base];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function entryFor(translations: unknown, language: string): Record<string, unknown> | null {
  if (!isRecord(translations)) return null;
  const wanted = language.replace(/_/g, '-').toLowerCase();
  for (const [code, entry] of Object.entries(translations)) {
    if (code.replace(/_/g, '-').toLowerCase() === wanted && isRecord(entry)) return entry;
  }
  return null;
}

function nonEmpty(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

/** Looks a translation-string key up in one language; `undefined` when there is none. */
export type TranslationStringLookup = (key: string, language: string) => string | undefined;

/**
 * Resolve a `$t:key` reference along the chain. A reference with no string in
 * any language resolves to `null`, so the caller falls back to the name.
 */
function resolveRef(text: string, chain: readonly string[], strings?: TranslationStringLookup): string | null {
  const key = translationRefKey(text);
  if (key === null) return text;
  for (const language of chain) {
    const found = nonEmpty(strings?.(key, language));
    if (found) return found;
  }
  return null;
}

/**
 * The text of `key` in the first language of `chain` that has one, else the
 * original. `null` when neither exists (the caller then shows the API name).
 */
export function resolveMetadataText(
  original: string | null | undefined,
  translations: unknown,
  key: MetadataTextKey,
  chain: readonly string[],
  strings?: TranslationStringLookup,
): string | null {
  for (const language of chain) {
    const text = nonEmpty(entryFor(translations, language)?.[key]);
    if (!text) continue;
    const resolved = resolveRef(text, chain, strings);
    if (resolved) return resolved;
  }
  const fallback = nonEmpty(original);
  return fallback ? resolveRef(fallback, chain, strings) : null;
}

/** The label of one choice, by the same rule as {@link resolveMetadataText}. */
export function resolveChoiceLabel(
  value: string,
  original: string | null | undefined,
  translations: unknown,
  chain: readonly string[],
  strings?: TranslationStringLookup,
): string | null {
  for (const language of chain) {
    const choices = entryFor(translations, language)?.choices;
    const text = isRecord(choices) ? nonEmpty(choices[value]) : null;
    if (!text) continue;
    const resolved = resolveRef(text, chain, strings);
    if (resolved) return resolved;
  }
  const fallback = nonEmpty(original);
  return fallback ? resolveRef(fallback, chain, strings) : null;
}

/** Every `$t:` key used by a label or by its translations (to know which strings to load). */
export function collectTranslationRefs(...values: unknown[]): string[] {
  const keys = new Set<string>();
  const visit = (value: unknown, depth: number): void => {
    if (typeof value === 'string') {
      const key = translationRefKey(value);
      if (key) keys.add(key);
    } else if (depth < 4 && isRecord(value)) {
      for (const inner of Object.values(value)) visit(inner, depth + 1);
    } else if (depth < 4 && Array.isArray(value)) {
      for (const inner of value) visit(inner, depth + 1);
    }
  };
  for (const value of values) visit(value, 0);
  return [...keys];
}

/**
 * One language's entry of a `translations` object, with `patch` applied.
 * Empty strings remove a key; an entry left with nothing is removed. Keys the
 * form does not know are kept as stored.
 */
export function setMetadataTranslation(
  translations: unknown,
  language: string,
  patch: Record<string, string | Record<string, string> | undefined>,
): Record<string, unknown> {
  const next: Record<string, unknown> = isRecord(translations) ? { ...translations } : {};
  const entry: Record<string, unknown> = isRecord(next[language]) ? { ...(next[language] as Record<string, unknown>) } : {};
  for (const [key, value] of Object.entries(patch)) {
    if (typeof value === 'string') {
      if (value.trim().length === 0) delete entry[key];
      else entry[key] = value;
    } else if (isRecord(value)) {
      const kept = Object.fromEntries(Object.entries(value).filter(([, text]) => typeof text === 'string' && text.trim().length > 0));
      if (Object.keys(kept).length === 0) delete entry[key];
      else entry[key] = kept;
    } else {
      delete entry[key];
    }
  }
  if (Object.keys(entry).length === 0) delete next[language];
  else next[language] = entry;
  return next;
}
