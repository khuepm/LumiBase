/**
 * Per-language workflow status of translated values (#1164 LM12). Zod-free:
 * shared by the CMS, Studio and the SDK.
 *
 * The status lives beside the item's data, as
 * `{ [field]: { [languageCode]: status } }`. Two statuses are never stored:
 * `missing` (the language has no value) and `draft` (it has a value and no
 * entry). So an item written before this existed reads as all drafts.
 */
import { isEmptyTranslation, isLocaleMap, isTranslatableField, type TranslatableFieldLike } from '../schemas/translatable';

export const TRANSLATION_STATUSES = ['missing', 'machine', 'draft', 'review', 'approved'] as const;
export type TranslationStatus = (typeof TRANSLATION_STATUSES)[number];

/** Statuses a caller can set. `missing` is derived from the data. */
export const SETTABLE_TRANSLATION_STATUSES = ['machine', 'draft', 'review', 'approved'] as const;
export type SettableTranslationStatus = (typeof SETTABLE_TRANSLATION_STATUSES)[number];

export type TranslationStatusMap = Record<string, Record<string, string>>;

type NamedField = TranslatableFieldLike & { name: string };
type Data = Record<string, unknown> | null | undefined;

export function isSettableTranslationStatus(value: unknown): value is SettableTranslationStatus {
  return typeof value === 'string' && (SETTABLE_TRANSLATION_STATUSES as readonly string[]).includes(value);
}

function sameValue(a: unknown, b: unknown): boolean {
  return a === b || JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

/** The `(field, language)` pairs of translatable fields whose value differs between two versions of an item. */
export function changedTranslations(fields: readonly NamedField[], before: Data, after: Data): Array<{ field: string; language: string }> {
  const out: Array<{ field: string; language: string }> = [];
  for (const field of fields) {
    if (!isTranslatableField(field)) continue;
    const prev = before?.[field.name];
    const next = after?.[field.name];
    const prevMap = isLocaleMap(prev) ? prev : {};
    const nextMap = isLocaleMap(next) ? next : {};
    for (const language of new Set([...Object.keys(prevMap), ...Object.keys(nextMap)])) {
      const a = isEmptyTranslation(prevMap[language]) ? null : prevMap[language];
      const b = isEmptyTranslation(nextMap[language]) ? null : nextMap[language];
      if (!sameValue(a, b)) out.push({ field: field.name, language });
    }
  }
  return out;
}

/** The languages touched by a set of changes, in first-seen order. */
export function changedLanguages(changes: ReadonlyArray<{ language: string }>): string[] {
  return [...new Set(changes.map((change) => change.language))];
}

/** The status of one value. */
export function translationStatusOf(status: TranslationStatusMap | null | undefined, data: Data, field: string, language: string): TranslationStatus {
  const value = data?.[field];
  if (!isLocaleMap(value) || isEmptyTranslation(value[language])) return 'missing';
  const stored = status?.[field]?.[language];
  return stored === 'machine' || stored === 'review' || stored === 'approved' ? stored : 'draft';
}

/**
 * The stored map after a write: a value that changed goes back to draft (its
 * entry is dropped), so an approval never carries over to different text.
 * `set` then applies statuses the same write asked for.
 */
export function nextTranslationStatus(
  current: TranslationStatusMap | null | undefined,
  changes: ReadonlyArray<{ field: string; language: string }>,
  set: ReadonlyArray<{ field: string; language: string; status: SettableTranslationStatus }> = [],
): TranslationStatusMap {
  // Maps, not objects: every field and language name stays a plain key.
  const next = new Map<string, Map<string, string>>();
  for (const [field, byLanguage] of Object.entries(current ?? {})) next.set(field, new Map(Object.entries(byLanguage)));
  for (const { field, language } of changes) next.get(field)?.delete(language);
  for (const { field, language, status } of set) {
    if (status === 'draft') {
      next.get(field)?.delete(language);
      continue;
    }
    const byLanguage = next.get(field) ?? new Map<string, string>();
    byLanguage.set(language, status);
    next.set(field, byLanguage);
  }
  return Object.fromEntries(
    [...next].filter(([, byLanguage]) => byLanguage.size > 0).map(([field, byLanguage]) => [field, Object.fromEntries(byLanguage)]),
  );
}

/** The status of every translatable value of an item, `missing` included, for the given languages. */
export function translationStatusView(
  fields: readonly NamedField[],
  data: Data,
  status: TranslationStatusMap | null | undefined,
  languages: readonly string[],
): Record<string, Record<string, TranslationStatus>> {
  const out: Record<string, Record<string, TranslationStatus>> = {};
  for (const field of fields) {
    if (!isTranslatableField(field)) continue;
    out[field.name] = Object.fromEntries(languages.map((language) => [language, translationStatusOf(status, data, field.name, language)]));
  }
  return out;
}

/** One status for a whole language of an item: the least advanced status among its values. */
export function languageStatus(view: Record<string, Record<string, TranslationStatus>>, language: string): TranslationStatus {
  const order: TranslationStatus[] = ['missing', 'machine', 'draft', 'review', 'approved'];
  const present = Object.values(view).map((byLanguage) => byLanguage[language] ?? 'missing');
  const withValue = present.filter((status) => status !== 'missing');
  if (withValue.length === 0) return 'missing';
  return order[Math.min(...withValue.map((status) => order.indexOf(status)))]!;
}

/**
 * The item's data with every translation that is not approved removed, for a
 * delivery that returns approved content only. Non-translatable fields are
 * returned as they are.
 */
export function approvedTranslationsOnly<T extends Record<string, unknown>>(
  fields: readonly NamedField[],
  data: T,
  status: TranslationStatusMap | null | undefined,
): T {
  let out: Record<string, unknown> | null = null;
  for (const field of fields) {
    if (!isTranslatableField(field)) continue;
    const value = data[field.name];
    if (!isLocaleMap(value)) continue;
    const kept = Object.fromEntries(Object.entries(value).filter(([language]) => status?.[field.name]?.[language] === 'approved'));
    if (Object.keys(kept).length !== Object.keys(value).length) (out ??= { ...data })[field.name] = kept;
  }
  return (out ?? data) as T;
}

/** Whether a principal limited to `allowed` languages may make these changes. `null` = no limit. */
export function forbiddenLanguages(changes: ReadonlyArray<{ language: string }>, allowed: readonly string[] | null | undefined): string[] {
  if (allowed === null || allowed === undefined) return [];
  const set = new Set(allowed.map((code) => code.toLowerCase()));
  return changedLanguages(changes).filter((language) => !set.has(language.toLowerCase()));
}
