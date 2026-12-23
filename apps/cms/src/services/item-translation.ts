/**
 * Translate an item's field values into one language (#1164 LM11).
 *
 * Shared by `POST /api/v1/tm/translate-item` and the `translate` Flow
 * operation. It returns values and never writes: the caller decides whether a
 * person reviews them in the form or a later step saves them.
 */
import { collections, fields, glossary, settings, translationMemory, type Database } from '@lumibase/database';
import { TM_DEFAULT_THRESHOLD } from '@lumibase/contracts';
import { and, eq } from 'drizzle-orm';
import {
  MT_MAX_CHARS_PER_ITEM,
  MT_MAX_TEXT_CHARS,
  MT_MAX_TEXTS_PER_ITEM,
  MtRequestTooLargeError,
  defaultMtProvider,
  translateFieldValue,
  type FieldSkipReason,
} from './machine-translation';
import { TranslationMemoryService, type MtProvider } from './translation-memory';

export const TRANSLATION_SETTING_KEY = 'translation';

/** The site's translation style guide (`translation` setting), if any. */
export async function readTranslationStyleGuide(db: Database, siteId: string): Promise<string | null> {
  const [row] = await db
    .select({ value: settings.value })
    .from(settings)
    .where(and(eq(settings.siteId, siteId), eq(settings.key, TRANSLATION_SETTING_KEY)))
    .limit(1);
  const guide = (row?.value as { styleGuide?: unknown } | undefined)?.styleGuide;
  return typeof guide === 'string' && guide.trim().length > 0 ? guide : null;
}

export class UnknownCollectionError extends Error {
  constructor(readonly collection: string) {
    super(`Unknown collection: ${collection}`);
    this.name = 'UnknownCollectionError';
  }
}

export interface ItemTranslationResult {
  from: string;
  to: string;
  values: Record<string, unknown>;
  skipped: Array<{ field: string; reason: FieldSkipReason | 'unknown_field' }>;
  provider: string;
  /** How many texts came from translation memory and how many from the provider. */
  texts: { memory: number; provider: number };
}

export async function translateItemValues(input: {
  db: Database;
  siteId: string;
  providers: Map<string, MtProvider>;
  collection: string;
  from: string;
  to: string;
  /** Source-language value per field. */
  values: Record<string, unknown>;
  provider?: string;
}): Promise<ItemTranslationResult> {
  const { db, siteId, collection, from, to, values } = input;
  const [collectionRow] = await db
    .select({ id: collections.id })
    .from(collections)
    .where(and(eq(collections.siteId, siteId), eq(collections.name, collection)))
    .limit(1);
  if (!collectionRow) throw new UnknownCollectionError(collection);
  const fieldRows = await db
    .select({ name: fields.name, type: fields.type, interface: fields.interface, translatable: fields.translatable, options: fields.options })
    .from(fields)
    .where(and(eq(fields.siteId, siteId), eq(fields.collectionId, collectionRow.id)));
  const byName = new Map(fieldRows.map((row) => [row.name, row]));

  // Throws MtNotConfiguredError before anything is read for nothing.
  const providerName = input.provider ?? defaultMtProvider(input.providers);

  const [tmRows, glossaryRows, styleGuide] = await Promise.all([
    db
      .select()
      .from(translationMemory)
      .where(and(eq(translationMemory.siteId, siteId), eq(translationMemory.sourceLang, from), eq(translationMemory.targetLang, to))),
    db
      .select()
      .from(glossary)
      .where(and(eq(glossary.siteId, siteId), eq(glossary.sourceLang, from), eq(glossary.targetLang, to))),
    readTranslationStyleGuide(db, siteId),
  ]);
  const tm = tmRows.map((r) => ({ id: r.id, sourceText: r.sourceText, targetText: r.targetText, quality: r.quality, context: r.context }));
  const glossaryHits = glossaryRows.map((g) => ({
    term: g.term,
    translation: g.translation,
    rule: g.rule as 'do-not-translate' | 'prefer' | 'forbidden',
  }));

  // Size the work before the first paid call (security hardening, MT budget):
  // every rich-text node is a provider call of its own, so one request could
  // otherwise fan out into thousands of them. A dry pass walks the same values
  // with a translator that only counts.
  let texts = 0;
  let chars = 0;
  for (const [name, value] of Object.entries(values)) {
    const field = byName.get(name);
    if (!field) continue;
    await translateFieldValue(field as never, value, async (text) => {
      texts += 1;
      chars += text.length;
      if (text.length > MT_MAX_TEXT_CHARS) {
        throw new MtRequestTooLargeError(`A text of field "${name}" is longer than ${MT_MAX_TEXT_CHARS} characters.`);
      }
      return text;
    });
  }
  if (texts > MT_MAX_TEXTS_PER_ITEM || chars > MT_MAX_CHARS_PER_ITEM) {
    throw new MtRequestTooLargeError(
      `This item has ${texts} texts (${chars} characters) to translate; one call takes at most ${MT_MAX_TEXTS_PER_ITEM} texts and ${MT_MAX_CHARS_PER_ITEM} characters.`,
    );
  }

  const service = new TranslationMemoryService(input.providers, { defaultProvider: providerName, tmThreshold: TM_DEFAULT_THRESHOLD });
  const result: ItemTranslationResult = { from, to, values: {}, skipped: [], provider: providerName, texts: { memory: 0, provider: 0 } };
  for (const [name, value] of Object.entries(values)) {
    const field = byName.get(name);
    if (!field) {
      result.skipped.push({ field: name, reason: 'unknown_field' });
      continue;
    }
    const translated = await translateFieldValue(field as never, value, async (text, format) => {
      const out = await service.translate({ text, from, to, tm, glossary: glossaryHits, provider: input.provider, format, styleGuide });
      if (out.source === 'tm') result.texts.memory += 1;
      else result.texts.provider += 1;
      return out.text;
    });
    if ('skipped' in translated) result.skipped.push({ field: name, reason: translated.skipped });
    else result.values[name] = translated.value;
  }
  return result;
}
