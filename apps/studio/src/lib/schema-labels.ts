import { useMemo } from 'react';
import { useQueries } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import type { CollectionResource, FieldResource } from '@lumibase/sdk';
import {
  collectTranslationRefs,
  metadataLanguageChain,
  resolveChoiceLabel,
  resolveMetadataText,
  type TranslationStringLookup,
} from '@lumibase/contracts/field';
import { getApiClient } from './api';

/**
 * Schema metadata in the person's interface language (#1164 LM9): collection
 * names, field labels, notes, placeholders and choice labels come from the
 * `translations` of the collection or field, falling back to the original
 * text. API names are never changed, only what is shown.
 */

/** Namespace of the translation strings a `$t:key` label refers to. */
export const SCHEMA_STRING_NAMESPACE = 'field';

/** One field with its text in the chain's language. Returns the same object when nothing changes. */
export function localizeField(field: FieldResource, chain: readonly string[], strings?: TranslationStringLookup): FieldResource {
  if (chain.length === 0) return field;
  const translations = field.translations;
  const options = (field.options ?? {}) as Record<string, unknown>;
  const label = resolveMetadataText(field.label, translations, 'label', chain, strings);
  const note = resolveMetadataText(field.note, translations, 'note', chain, strings);
  const originalPlaceholder = typeof options.placeholder === 'string' ? options.placeholder : null;
  const placeholder = resolveMetadataText(originalPlaceholder, translations, 'placeholder', chain, strings);
  let choices = options.choices;
  let choicesChanged = false;
  if (Array.isArray(choices)) {
    choices = choices.map((choice: unknown) => {
      if (typeof choice !== 'object' || choice === null) return choice;
      const entry = choice as { value?: unknown; text?: unknown };
      if (typeof entry.value !== 'string' && typeof entry.value !== 'number') return choice;
      const original = typeof entry.text === 'string' ? entry.text : null;
      const text = resolveChoiceLabel(String(entry.value), original, translations, chain, strings);
      if (text === original || text === null) return choice;
      choicesChanged = true;
      return { ...entry, text };
    });
  }
  const placeholderChanged = placeholder !== originalPlaceholder && placeholder !== null;
  if ((label ?? null) === (field.label ?? null) && (note ?? null) === (field.note ?? null) && !placeholderChanged && !choicesChanged) {
    return field;
  }
  return {
    ...field,
    label,
    note,
    ...(placeholderChanged || choicesChanged
      ? { options: { ...options, ...(placeholderChanged ? { placeholder } : {}), ...(choicesChanged ? { choices } : {}) } }
      : {}),
  };
}

/** One collection with its names in the chain's language. */
export function localizeCollection<T extends Pick<CollectionResource, 'label' | 'pluralLabel'> & { translations?: unknown }>(
  collection: T,
  chain: readonly string[],
  strings?: TranslationStringLookup,
): T {
  if (chain.length === 0) return collection;
  const label = resolveMetadataText(collection.label, collection.translations, 'label', chain, strings);
  const pluralLabel = resolveMetadataText(collection.pluralLabel, collection.translations, 'pluralLabel', chain, strings);
  if ((label ?? null) === (collection.label ?? null) && (pluralLabel ?? null) === (collection.pluralLabel ?? null)) return collection;
  return { ...collection, label, pluralLabel };
}

/** The interface language chain, and the translation strings the given metadata refers to. */
function useLabelContext(sources: readonly unknown[]): { chain: string[]; strings: TranslationStringLookup } {
  const { i18n } = useTranslation();
  const language = i18n?.language ?? null;
  const chain = useMemo(() => metadataLanguageChain(language), [language]);
  // Strings are only loaded when some label is a `$t:key` reference.
  const needsStrings = useMemo(() => collectTranslationRefs(...sources).length > 0, [sources]);
  const results = useQueries({
    queries: chain.map((code) => ({
      queryKey: ['translations', SCHEMA_STRING_NAMESPACE, code],
      queryFn: async () => (await getApiClient().translations.list({ namespace: SCHEMA_STRING_NAMESPACE, language: code })).data,
      enabled: needsStrings,
      staleTime: 60_000,
    })),
  });
  const loaded = results.map((result) => result.data);
  const stamp = results.map((result) => result.dataUpdatedAt).join(',');
  const strings = useMemo<TranslationStringLookup>(() => {
    const byLanguage = new Map<string, Map<string, string>>();
    chain.forEach((code, index) => {
      byLanguage.set(code, new Map((loaded[index] ?? []).map((row) => [row.key, row.value])));
    });
    return (key, code) => byLanguage.get(code)?.get(key);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `stamp` stands for `loaded`
  }, [chain, stamp]);
  return { chain, strings };
}

/** `fields` with labels, notes, placeholders and choice labels in the interface language. */
export function useLocalizedFields(fields: FieldResource[]): FieldResource[] {
  const { chain, strings } = useLabelContext(fields);
  return useMemo(() => fields.map((field) => localizeField(field, chain, strings)), [fields, chain, strings]);
}

/** `collections` with their names in the interface language. */
export function useLocalizedCollections<T extends Pick<CollectionResource, 'label' | 'pluralLabel'> & { translations?: unknown }>(
  collections: T[],
): T[] {
  const { chain, strings } = useLabelContext(collections);
  return useMemo(() => collections.map((collection) => localizeCollection(collection, chain, strings)), [collections, chain, strings]);
}
