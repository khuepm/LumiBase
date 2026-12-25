import type { FieldResource } from '@lumibase/sdk';
import { TRANSLATABLE_TEXT_INTERFACE, isTranslatableField } from '@lumibase/contracts/field';

/**
 * Translation helpers for the content editor.
 *
 * A translatable field carries the `translatable` flag and stores its value
 * as a per-locale map inside `item.data[fieldName]`
 * (e.g. `{ en: 'Hello', vi: 'Xin chào' }`). These helpers centralise how we
 * detect such fields and read/write a single locale so Translation mode,
 * the suggestion popover, and completion % all agree.
 */

/** Interface that renders every language of a translatable string at once. */
export const TRANSLATABLE_INTERFACE = TRANSLATABLE_TEXT_INTERFACE;

/** Every field that holds a per-locale value map, in editor order. */
export function allTranslatableFields(fields: FieldResource[]): FieldResource[] {
  return fields.filter((f) => isTranslatableField(f));
}

/**
 * Translatable fields whose value in one language is a string, in editor
 * order. Translation mode, suggestions, translation memory and completion %
 * work on text; a translatable rich-text or file field is edited in the form.
 */
export function translatableFields(fields: FieldResource[]): FieldResource[] {
  return allTranslatableFields(fields).filter(
    (f) => f.type === 'string' || f.type === 'text' || f.interface === TRANSLATABLE_TEXT_INTERFACE,
  );
}

/** Coerce a raw field value to its `{ locale: text }` map (empty when absent/scalar). */
export function localeMap(value: unknown): Record<string, string> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, string>)
    : {};
}

/** Read one locale's text from a field value map. */
export function localeValue(value: unknown, locale: string): string {
  return localeMap(value)[locale] ?? '';
}

/** Return a new field value map with `locale` set to `text` (non-mutating). */
export function setLocaleValue(value: unknown, locale: string, text: string): Record<string, string> {
  return { ...localeMap(value), [locale]: text };
}

/** True when a locale has a non-empty translation for this field value. */
export function hasTranslation(value: unknown, locale: string): boolean {
  return localeValue(value, locale).trim().length > 0;
}

/**
 * Completion % for a target locale over the translatable fields of an item.
 * 100 when there are no translatable fields (nothing to translate).
 */
export function completionPct(
  fields: FieldResource[],
  data: Record<string, unknown>,
  targetLocale: string,
): number {
  const translatable = translatableFields(fields);
  if (translatable.length === 0) return 100;
  const done = translatable.filter((f) => hasTranslation(data[f.name], targetLocale)).length;
  return Math.round((done / translatable.length) * 100);
}

/** A source→target pair to upsert into TM when learning on save. */
export interface TmLearnEntry {
  sourceLang: string;
  targetLang: string;
  sourceText: string;
  targetText: string;
}

/**
 * TM entries to learn from a save (translation-memory-ui Req 6.1).
 *
 * Given the fields the user edited in this session, returns the human
 * source→target pairs worth storing. Returns nothing when learning is off,
 * the locales match, or a pair is missing either side — so the caller can
 * upsert the result unconditionally.
 */
export function tmLearnEntries(opts: {
  enabled: boolean;
  editedFields: Iterable<string>;
  data: Record<string, unknown>;
  sourceLocale: string;
  targetLocale: string;
}): TmLearnEntry[] {
  const { enabled, editedFields, data, sourceLocale, targetLocale } = opts;
  if (!enabled || !targetLocale || targetLocale === sourceLocale) return [];
  const out: TmLearnEntry[] = [];
  for (const name of editedFields) {
    const sourceText = localeValue(data[name], sourceLocale);
    const targetText = localeValue(data[name], targetLocale);
    if (!sourceText.trim() || !targetText.trim()) continue;
    out.push({ sourceLang: sourceLocale, targetLang: targetLocale, sourceText, targetText });
  }
  return out;
}

/**
 * What to tell the editor when learning their translations into translation
 * memory did not fully work (round 2). The save itself already succeeded, so
 * this is a notice, not an error: `null` when every entry was learned.
 * `TM_FULL` (the site's row cap) and a 403 are named, because neither goes
 * away by retrying.
 */
export function learnTmFailureNotice(results: ReadonlyArray<PromiseSettledResult<unknown>>): string | null {
  const failures = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected').map((r) => r.reason as unknown);
  if (failures.length === 0) return null;
  const code = (error: unknown): string | undefined =>
    (error as { body?: { errors?: Array<{ code?: unknown }> } } | null)?.body?.errors?.[0]?.code as string | undefined;
  const status = (error: unknown): number | undefined => (error as { status?: unknown } | null)?.status as number | undefined;
  const lead = `Your translations were saved, but ${failures.length} of ${results.length} could not be added to translation memory:`;
  if (failures.some((e) => code(e) === 'TM_FULL')) {
    return `${lead} this site's translation memory is full. Delete entries in Settings → Translation memory, or ask an operator to raise TM_MAX_ENTRIES_PER_SITE.`;
  }
  if (failures.some((e) => status(e) === 403)) return `${lead} you do not have permission to add entries.`;
  const message = failures.find((e): e is Error => e instanceof Error)?.message;
  return `${lead} ${message ?? 'the request failed'}.`;
}
