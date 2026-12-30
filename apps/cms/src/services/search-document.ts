import { SEARCH_L10N_VERSION_ATTR, SEARCH_META_ATTRS } from '@lumibase/runtime';
import { isRichTextDocument, richTextToPlainText } from '@lumibase/contracts/richtext';
import { isLocaleMap, pickTranslation } from '@lumibase/contracts/schemas';

/**
 * Normalized search document shape. The reserved `_collection` / `_title` /
 * `_updatedAt` attributes let the Studio UI render a meaningful result list
 * (title + which collection it lives in) without re-fetching each item, while
 * the spread item `data` keeps every field searchable.
 */
export type SearchDocument = Record<string, unknown> & {
  id: string;
  [SEARCH_META_ATTRS.collection]: string;
  [SEARCH_META_ATTRS.title]: string;
  [SEARCH_META_ATTRS.updatedAt]?: string | number;
};

/** Field names we prefer, in order, when deriving a human-readable `_title`. */
const TITLE_FIELD_CANDIDATES = ['title', 'name', 'label', 'heading', 'slug'] as const;

/**
 * Derive a display title from an item's data. Prefers well-known field names;
 * otherwise falls back to the first non-empty string field, then the id.
 */
export function deriveTitle(id: string, data: Record<string, unknown>, language?: string): string {
  for (const key of TITLE_FIELD_CANDIDATES) {
    const v = data[key];
    if (typeof v === 'string' && v.trim()) return v;
    // A translatable title (#1164 LM7): the document's language, else any language.
    if (language && isLocaleMap(v)) {
      const own = v[language];
      if (typeof own === 'string' && own.trim()) return own;
      const any = Object.values(v).find((x): x is string => typeof x === 'string' && x.trim() !== '');
      if (any) return any;
    }
  }
  for (const v of Object.values(data)) {
    if (typeof v === 'string' && v.trim()) return v;
  }
  return id;
}

/**
 * Build the enriched document indexed into the search engine. Used by both the
 * `content-indexing` worker and ItemService's direct (no-queue) fallback so
 * the two paths always produce identical documents.
 */
export function buildSearchDocument(
  collection: string,
  id: string,
  data: Record<string, unknown>,
  l10n?: SearchLocalization | null,
): SearchDocument {
  const updatedAt = data.updated_at ?? data.updatedAt;
  // Rich-text documents (#695) are indexed as their plain text, not as the
  // JSON tree (node types and marks are not searchable content).
  const indexed: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data)) indexed[k] = isRichTextDocument(v) ? richTextToPlainText(v) : v;
  return {
    ...indexed,
    id,
    [SEARCH_META_ATTRS.collection]: collection,
    [SEARCH_META_ATTRS.title]: deriveTitle(id, data, l10n?.defaultLanguage),
    ...(l10n ? localizedAttributes(data, l10n) : {}),
    ...(typeof updatedAt === 'string' || typeof updatedAt === 'number'
      ? { [SEARCH_META_ATTRS.updatedAt]: updatedAt }
      : {}),
  };
}

/**
 * Encrypted fields are not part of the search document: their values are read
 * through the items API only, which checks who may decrypt them. The key is
 * left out, without a stand-in value, which would be searchable text and could
 * become `_title`.
 */
export function withoutFields(data: Record<string, unknown>, names: ReadonlySet<string>): Record<string, unknown> {
  if (names.size === 0) return data;
  return Object.fromEntries(Object.entries(data).filter(([key]) => !names.has(key)));
}

/** Names of a collection's encrypted fields. */
export function encryptedFieldNames(fields: ReadonlyArray<{ name: string; encrypted?: boolean | null }>): Set<string> {
  return new Set(fields.filter((f) => f.encrypted).map((f) => f.name));
}

/**
 * A hit without the encrypted fields of its collection, for every caller. Only
 * a document indexed before encrypted fields were left out still has them; its
 * `_title` may come from one, so it is derived again from the rest.
 */
export function withoutEncryptedFields(hit: Record<string, unknown>, encrypted: ReadonlySet<string>): Record<string, unknown> {
  if (![...encrypted].some((name) => name in hit)) return hit;
  const out = withoutFields(hit, encrypted);
  const meta = new Set<string>(['id', ...Object.values(SEARCH_META_ATTRS), ...INTERNAL_KEYS]);
  const language = hit[SEARCH_L10N_ATTRS.language];
  out[SEARCH_META_ATTRS.title] = deriveTitle(String(hit.id ?? ''), withoutFields(out, meta), typeof language === 'string' ? language : undefined);
  return out;
}

/* ───────────── Per-language search (#1164 LM7) ───────────── */

/** Reserved document attributes of per-language search. Never returned to a caller. */
export const SEARCH_L10N_ATTRS = { language: '_lang', l10n: '_l10n', flat: '_flat', version: SEARCH_L10N_VERSION_ATTR } as const;
const INTERNAL_KEYS: ReadonlySet<string> = new Set(Object.values(SEARCH_L10N_ATTRS));

/**
 * What the indexer needs to know about a collection's languages. Small on
 * purpose: it travels in every `search:index` job.
 */
export interface SearchLocalization {
  /** The site's default language; the language of `_title`. */
  defaultLanguage: string;
  /** Enabled languages. `chain` starts with `code`, then its fallbacks in order. */
  languages: Array<{ code: string; chain: string[] }>;
  /** Top-level translatable fields that are searchable. */
  fields: string[];
  /** Top-level searchable `blocks` fields. */
  blocks: string[];
  /** Translatable field names of each block template reachable from `blocks`. */
  templates: Record<string, string[]>;
  /** Every other searchable top-level field: its text is copied to one language-independent leaf. */
  plain: string[];
}

/**
 * The extra attributes of a localized document:
 *  - `_lang`: the default language.
 *  - `_l10n.<language>.<field>`: the text a reader of that language gets for a
 *    translatable field or a blocks field, fallback chain applied. Searching
 *    one language means searching these leaves.
 *  - `_flat.<field>`: the text of every other searchable field, nested JSON
 *    included, as one leaf.
 *
 * Every leaf is written for every document, as `''` when there is no text: the
 * engine refuses a search that names a leaf no document of the index has.
 */
function localizedAttributes(data: Record<string, unknown>, l10n: SearchLocalization): Record<string, unknown> {
  const perLanguage: Record<string, Record<string, string>> = {};
  for (const { code, chain } of l10n.languages) {
    const entry: Record<string, string> = {};
    for (const field of l10n.fields) {
      entry[field] = textOf(pickTranslation(data[field], chain).value);
    }
    for (const field of l10n.blocks) entry[field] = blocksText(data[field], chain, l10n.templates);
    perLanguage[code] = entry;
  }
  const flat: Record<string, string> = {};
  for (const field of l10n.plain) flat[field] = textOf(data[field]);
  return {
    [SEARCH_L10N_ATTRS.language]: l10n.defaultLanguage,
    [SEARCH_L10N_ATTRS.l10n]: perLanguage,
    [SEARCH_L10N_ATTRS.flat]: flat,
    [SEARCH_L10N_ATTRS.version]: searchLocalizationSignature(l10n),
  };
}

/**
 * A short, stable signature of a collection's language setup: the languages
 * and their fallback chains, and which fields are indexed per language. A
 * document indexed under another signature lacks text a search in the
 * current setup reads, so the collection needs a reindex (QA 2026-12-19 LM-07).
 */
export function searchLocalizationSignature(l10n: SearchLocalization): string {
  const canonical = JSON.stringify([
    l10n.defaultLanguage,
    l10n.languages.map((l) => [l.code, l.chain]),
    [...l10n.fields].sort(),
    [...l10n.blocks].sort(),
    Object.keys(l10n.templates).sort().map((k) => [k, [...(l10n.templates[k] ?? [])].sort()]),
    [...l10n.plain].sort(),
  ]);
  // FNV-1a, 32 bit: enough to tell setups apart, cheap on every document.
  let hash = 0x811c9dc5;
  for (let i = 0; i < canonical.length; i++) {
    hash ^= canonical.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/** Searchable text of a value: strings and numbers, at any depth; a rich-text document as plain text. */
function textOf(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number') return String(value);
  if (typeof value !== 'object') return '';
  if (isRichTextDocument(value)) return richTextToPlainText(value).trim();
  const parts = (Array.isArray(value) ? value : Object.values(value as Record<string, unknown>)).map(textOf);
  return parts.filter(Boolean).join(' ');
}

function isBlock(value: unknown): value is { type: string; data: Record<string, unknown> } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const block = value as { type?: unknown; data?: unknown };
  return typeof block.type === 'string' && !!block.data && typeof block.data === 'object' && !Array.isArray(block.data);
}

/** Text of a blocks value in one language: translatable block fields resolved, nested blocks followed. */
function blocksText(value: unknown, chain: readonly string[], templates: Record<string, string[]>): string {
  if (!Array.isArray(value)) return '';
  const parts: string[] = [];
  for (const block of value) {
    if (!isBlock(block)) continue;
    const translatable = templates[block.type] ?? [];
    for (const [key, inner] of Object.entries(block.data)) {
      if (translatable.includes(key)) parts.push(textOf(pickTranslation(inner, chain).value));
      else if (Array.isArray(inner) && inner.some(isBlock)) parts.push(blocksText(inner, chain, templates));
      else parts.push(textOf(inner));
    }
  }
  return parts.filter(Boolean).join(' ');
}

/**
 * The attributes a search in `locale` runs on: every searchable field the
 * caller can read, translatable and blocks fields through their
 * `_l10n.<locale>` leaf and the others through `_flat`. `_title` is left out:
 * it is in the default language.
 */
export function localeSearchAttributes(
  l10n: SearchLocalization,
  fieldNames: readonly string[],
  locale: string,
  readable: (field: string) => boolean = () => true,
): string[] {
  const localized = new Set([...l10n.fields, ...l10n.blocks]);
  const plain = new Set(l10n.plain);
  const out: string[] = [];
  for (const name of fieldNames) {
    if (!readable(name)) continue;
    if (localized.has(name)) out.push(`${SEARCH_L10N_ATTRS.l10n}.${locale}.${name}`);
    else if (plain.has(name)) out.push(`${SEARCH_L10N_ATTRS.flat}.${name}`);
  }
  return out;
}

/** Remove the per-language indexing attributes from a hit. */
export function stripSearchInternals(hit: Record<string, unknown>): Record<string, unknown> {
  let out: Record<string, unknown> | null = null;
  for (const key of INTERNAL_KEYS) {
    if (key in hit) delete (out ??= { ...hit })[key];
  }
  return out ?? hit;
}

/**
 * A hit as a reader of `locale` sees it: each translatable field present in
 * `visible` becomes the text indexed for that language (or `null`), and
 * `_title` is derived again from those values. `raw` is the engine's hit,
 * `visible` the same hit after permission masking.
 */
export function localizeSearchHit(
  raw: Record<string, unknown>,
  visible: Record<string, unknown>,
  l10n: SearchLocalization,
  locale: string,
): Record<string, unknown> {
  const texts = (raw[SEARCH_L10N_ATTRS.l10n] as Record<string, Record<string, unknown>> | undefined)?.[locale];
  const out = stripSearchInternals(visible) === visible ? { ...visible } : stripSearchInternals(visible);
  // A document indexed before per-language search has no texts: leave its maps as they are.
  if (!texts) return out;
  const data: Record<string, unknown> = {};
  const meta = new Set<string>(['id', ...Object.values(SEARCH_META_ATTRS)]);
  for (const field of l10n.fields) {
    if (field in out) out[field] = texts[field] ?? null;
  }
  for (const [key, value] of Object.entries(out)) if (!meta.has(key)) data[key] = value;
  if (SEARCH_META_ATTRS.title in out) out[SEARCH_META_ATTRS.title] = deriveTitle(String(out.id ?? ''), data);
  return out;
}
