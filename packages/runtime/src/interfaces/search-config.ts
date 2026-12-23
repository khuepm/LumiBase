import type { SearchIndexSettings } from './search';

/**
 * Vietnamese stop words — common function words (hư từ) that carry little
 * search signal. Dropping them improves relevance ranking. MeiliSearch already
 * handles diacritics-insensitive matching out of the box (gõ "ha noi" khớp
 * "Hà Nội"), so this list is about relevance, not about Vietnamese matching.
 */
export const VIETNAMESE_STOP_WORDS: readonly string[] = [
  'và',
  'của',
  'là',
  'các',
  'những',
  'cho',
  'với',
  'một',
  'được',
  'để',
  'có',
  'trong',
  'này',
  'đó',
  'khi',
  'thì',
  'mà',
  'ở',
  'từ',
  'theo',
  'như',
  'về',
  'đã',
  'sẽ',
  'cũng',
  'nếu',
  'hoặc',
  'bị',
];

/**
 * Reserved metadata attributes LumiBase adds to every indexed document so the
 * UI can render meaningful results without re-fetching each item.
 */
export const SEARCH_META_ATTRS = {
  collection: '_collection',
  title: '_title',
  updatedAt: '_updatedAt',
} as const;

/** Parents of the per-language search leaves: `_l10n.<language>.<field>` and `_flat.<field>`. */
export const SEARCH_L10N_PARENT_ATTRS = ['_l10n', '_flat'] as const;

/**
 * Signature of the language setup a document was indexed with (`_l10nv`).
 * Filterable, so a search in one language can count the documents indexed
 * under an older setup and ask for a reindex.
 */
export const SEARCH_L10N_VERSION_ATTR = '_l10nv';

/**
 * Build the default index settings for a collection. `searchableFields` are the
 * collection's own fields flagged `searchable`; the normalized `_title` is
 * boosted ahead of them by appearing first.
 *
 * Diacritics-insensitivity is a MeiliSearch built-in and needs no setting here.
 * We raise the typo-tolerance word-size thresholds because Vietnamese has many
 * short tokens where aggressive fuzzy matching produces noise (e.g. "bo"
 * matching "náo").
 */
export function defaultIndexSettings(searchableFields: string[] = []): SearchIndexSettings {
  return {
    // `_l10n` / `_flat` hold the text of per-language search (#1164): a parent
    // name here makes every leaf beneath it searchable.
    searchableAttributes: [SEARCH_META_ATTRS.title, ...searchableFields, ...SEARCH_L10N_PARENT_ATTRS],
    filterableAttributes: [SEARCH_META_ATTRS.collection, SEARCH_L10N_VERSION_ATTR],
    sortableAttributes: [SEARCH_META_ATTRS.updatedAt],
    stopWords: [...VIETNAMESE_STOP_WORDS],
    typoTolerance: {
      enabled: true,
      minWordSizeForTypos: { oneTypo: 4, twoTypos: 8 },
    },
  };
}
