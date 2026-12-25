/**
 * Locale resolution on reads (#1164 LM6, ADR-1164 §4).
 *
 * Without `locale` a read returns translatable fields as stored: the whole
 * `{ [languageCode]: value }` map. With `locale` each translatable field
 * returns ONE flat value: the requested language, else the first non-empty
 * language of the fallback chain, else `null`. The response says which fields
 * fell back, and from which language.
 */

import type { Database } from '@lumibase/database';
import {
  canonicalizeLanguageCode,
  isTranslatableField,
  pickTranslation,
  resolveFallbackChain,
} from '@lumibase/contracts/schemas';
import { readLanguageRegistry } from './language-registry';
import { isBlocksField } from './blocks';
import { approvedTranslationsOnly, type TranslationStatusMap } from '@lumibase/contracts/field';
import type { CompiledField } from './schema-service';

export class LocaleRequestError extends Error {
  readonly status = 400;
  constructor(
    readonly code: 'LOCALE_NOT_SUPPORTED' | 'VALIDATION',
    message: string,
  ) {
    super(message);
    this.name = 'LocaleRequestError';
  }
}

/** What a request asks for: `?locale=vi`, and optionally `?fallback=false` or `?fallback=en,fr`. */
export interface LocaleRequestInput {
  locale?: string | null;
  fallback?: string | null;
  /** `approved`: only translations whose status is `approved` (#1164 LM12). Needs `locale`. */
  translations?: string | null;
}

/** A locale request checked against the site's registry. */
export interface LocaleRead {
  /** The requested language, in canonical form. */
  locale: string;
  /** Languages tried in order: the requested one first. */
  chain: string[];
  /** `item id → field path → language the value came from`, for values that fell back. Filled while flattening. */
  fallbacks: Map<string, Record<string, string>>;
  /** Only approved translations are returned; anything else counts as missing and falls back. */
  approvedOnly?: boolean;
}

/** `meta.locale` of a response that resolved a locale. */
export interface LocaleMeta {
  locale: string;
  /** Languages tried after `locale`, in order. Empty when fallback is off. */
  fallback: string[];
  /** Fields that did not have a value in `locale`, by item id. Absent ids used no fallback. */
  fallbacks: Record<string, Record<string, string>>;
}

/**
 * Check a locale request against the site's registry. Returns `null` when the
 * request names no locale (the read then keeps the stored maps).
 *
 * The language must be registered and enabled: a disabled language is being
 * prepared and is not served, and an unknown one must not create a cache
 * variant. `fallback` is `true`/absent (the registry chain), `false` (none),
 * or a comma-separated list of enabled languages that replaces the chain.
 */
export async function resolveLocaleRequest(
  db: Database,
  siteId: string,
  input: LocaleRequestInput,
): Promise<LocaleRead | null> {
  const raw = input.locale?.trim();
  if (!raw) {
    if (input.fallback != null && input.fallback !== '') {
      throw new LocaleRequestError('VALIDATION', '`fallback` needs `locale`.');
    }
    if (input.translations != null && input.translations !== '') {
      throw new LocaleRequestError('VALIDATION', '`translations` needs `locale`.');
    }
    return null;
  }
  const translations = input.translations?.trim() || 'all';
  if (translations !== 'all' && translations !== 'approved') {
    throw new LocaleRequestError('VALIDATION', '`translations` is `all` or `approved`.');
  }
  const registry = await readLanguageRegistry(db, siteId);
  const enabled = new Set(registry.languages.filter((l) => l.enabled).map((l) => l.code));
  const locale = canonicalizeLanguageCode(raw);
  if (!locale || !enabled.has(locale)) {
    throw new LocaleRequestError(
      'LOCALE_NOT_SUPPORTED',
      `"${raw}" is not an enabled language of this site. Enabled: ${[...enabled].join(', ') || 'none'}.`,
    );
  }
  const option = input.fallback?.trim();
  let rest: string[];
  if (!option || option === 'true') {
    rest = resolveFallbackChain(registry, locale).filter((code) => enabled.has(code));
  } else if (option === 'false') {
    rest = [];
  } else {
    rest = [];
    for (const part of option.split(',')) {
      const code = canonicalizeLanguageCode(part.trim());
      if (!code || !enabled.has(code)) {
        throw new LocaleRequestError(
          'LOCALE_NOT_SUPPORTED',
          `Fallback "${part.trim()}" is not an enabled language of this site.`,
        );
      }
      if (code !== locale && !rest.includes(code)) rest.push(code);
    }
  }
  return { locale, chain: [locale, ...rest], fallbacks: new Map(), ...(translations === 'approved' ? { approvedOnly: true } : {}) };
}

export function localeMetaOf(read: LocaleRead): LocaleMeta {
  return {
    locale: read.locale,
    fallback: read.chain.slice(1),
    fallbacks: Object.fromEntries(read.fallbacks),
  };
}

/** Stable text of a resolved locale for cache keys: the same chain always yields the same key. */
export function localeCacheToken(read: LocaleRead | null): string | undefined {
  return read ? `${read.chain.join('>')}${read.approvedOnly ? '|approved' : ''}` : undefined;
}

/**
 * The data a locale read flattens: with `approvedOnly`, translations of the
 * item's own fields that are not approved are dropped first, so they resolve
 * as missing. Values inside blocks carry no status and are not filtered.
 */
export function localeReadSource(
  fields: readonly CompiledField[],
  data: Record<string, unknown> | null | undefined,
  read: LocaleRead,
  status: unknown,
): Record<string, unknown> | null | undefined {
  if (!read.approvedOnly || !data) return data;
  return approvedTranslationsOnly(fields, data, (status ?? {}) as TranslationStatusMap);
}

export type BlockTemplates = ReadonlyMap<string, readonly CompiledField[]>;

/**
 * Flatten the translatable fields of one item's data for `read`. Returns new
 * data; the input is not changed. Fields inside blocks are flattened with
 * their template. Records a fallback under `itemId` and the field's path.
 */
export function flattenTranslatable(
  fields: readonly CompiledField[],
  data: Record<string, unknown> | null | undefined,
  read: LocaleRead,
  itemId: string,
  blockTemplates?: BlockTemplates,
  prefix = '',
): Record<string, unknown> {
  if (!data) return {};
  let out: Record<string, unknown> | null = null;
  for (const field of fields) {
    if (!Object.prototype.hasOwnProperty.call(data, field.name)) continue;
    const value = data[field.name];
    const path = `${prefix}${field.name}`;
    if (isTranslatableField(field)) {
      const picked = pickTranslation(value, read.chain);
      if (picked.locale !== null && picked.locale !== read.locale) noteFallback(read, itemId, path, picked.locale);
      (out ??= { ...data })[field.name] = picked.value;
      continue;
    }
    if (blockTemplates && isBlocksField(field) && Array.isArray(value)) {
      (out ??= { ...data })[field.name] = value.map((block, index) => {
        if (!block || typeof block !== 'object' || Array.isArray(block)) return block;
        const entry = block as { type?: unknown; data?: unknown };
        const template = typeof entry.type === 'string' ? blockTemplates.get(entry.type) : undefined;
        if (!template || !entry.data || typeof entry.data !== 'object' || Array.isArray(entry.data)) return block;
        return {
          ...entry,
          data: flattenTranslatable(template, entry.data as Record<string, unknown>, read, itemId, blockTemplates, `${path}.${index}.data.`),
        };
      });
    }
  }
  return out ?? data;
}

function noteFallback(read: LocaleRead, itemId: string, path: string, locale: string): void {
  const entry = read.fallbacks.get(itemId) ?? {};
  entry[path] = locale;
  read.fallbacks.set(itemId, entry);
}

type FilterTree = Record<string, unknown>;

/**
 * Point a filter at the requested language: a condition on a translatable
 * field `title` becomes a condition on `title.<locale>`. Filtering uses the
 * requested language only; the fallback chain is not applied.
 */
export function localizeFilter<T>(filter: T, translatable: ReadonlySet<string>, locale: string): T {
  if (!filter || typeof filter !== 'object' || Array.isArray(filter) || translatable.size === 0) return filter;
  const out: FilterTree = {};
  for (const [key, value] of Object.entries(filter as FilterTree)) {
    if ((key === '_and' || key === '_or') && Array.isArray(value)) {
      out[key] = value.map((sub) => localizeFilter(sub, translatable, locale));
    } else if (translatable.has(key)) {
      out[`${key}.${locale}`] = value;
    } else {
      out[key] = value;
    }
  }
  return out as T;
}

/** Point sort tokens at the requested language: `-title` becomes `-title.<locale>`. */
export function localizeSort(sort: string[] | undefined, translatable: ReadonlySet<string>, locale: string): string[] | undefined {
  if (!sort?.length || translatable.size === 0) return sort;
  return sort.map((token) => {
    const sign = token.startsWith('-') || token.startsWith('+') ? token[0] : '';
    const name = sign ? token.slice(1) : token;
    return translatable.has(name) ? `${sign}${name}.${locale}` : token;
  });
}
