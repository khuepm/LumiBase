/**
 * Translate an item's field values into one language (#1164 LM11).
 *
 * Shared by `POST /api/v1/tm/translate-item` and the `translate` Flow
 * operation. It returns values and never writes: the caller decides whether a
 * person reviews them in the form or a later step saves them.
 */
import { collections, fields, glossary, settings, type Database } from '@lumibase/database';
import { TM_DEFAULT_THRESHOLD } from '@lumibase/contracts';
import { and, eq } from 'drizzle-orm';
import {
  MT_MAX_CHARS_PER_ITEM,
  MT_MAX_TEXT_CHARS,
  MT_MAX_TEXTS_PER_ITEM,
  MtRequestTooLargeError,
  defaultMtProvider,
  planMtBatches,
  translateFieldValue,
  type FieldSkipReason,
  type TranslatableFieldInfo,
} from './machine-translation';
import type { CacheProvider } from '@lumibase/runtime';
import { mtResultCache } from './mt-result-cache';
import { MtProviderUnavailableError, type MtProvider, type MtTextFormat } from './translation-memory';
import { matchTranslationMemory } from './translation-memory-store';

/** Longest `context` tag a translation-memory entry keeps. */
export const TM_CONTEXT_MAX_CHARS = 200;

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
  /** Of the provider texts, how many were answered by the paid-result cache (`mt-result-cache.ts`) at no cost. */
  cached: number;
  /** Provider requests made (texts are batched where the provider allows it). */
  providerRequests: number;
  /** Translation memory: `limited` when the fuzzy-match work bound skipped a comparison (a match may be missing). */
  memory: { limited: boolean };
  /** Texts the provider could not translate (e.g. an empty answer); they keep their source text. */
  failed: number;
}

function asFieldInfo(row: { name: string; type: string; interface: string | null; translatable: boolean | null; options: unknown }): TranslatableFieldInfo {
  const options = row.options !== null && typeof row.options === 'object' && !Array.isArray(row.options) ? (row.options as Record<string, unknown>) : null;
  return { name: row.name, type: row.type, interface: row.interface, translatable: row.translatable, options };
}

const textKey = (text: string, format: MtTextFormat) => `${format}\u0000${text}`;

/**
 * Translates an item's values. The cost is known before anything is paid
 * (security hardening, MT budget):
 *
 *   1. A dry pass collects every text and refuses an item over the size caps.
 *   2. Translation memory answers what it can (bounded work, exact first).
 *   3. The rest is planned into provider requests, batched where the
 *      provider allows, and the whole plan is reserved in ONE step on a
 *      budgeted provider. A plan that does not fit is refused before the first
 *      paid call, with `Retry-After` when waiting helps.
 *   4. Every provider translation is remembered in translation memory (also
 *      when a later request of the plan fails), so a retry never pays for the
 *      same text again.
 */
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
  /** The runtime cache for the paid-result cache; absent → every miss pays. */
  cache?: CacheProvider;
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
  const byName = new Map(fieldRows.map((row) => [row.name, asFieldInfo(row)]));

  // Throws MtNotConfiguredError before anything is read for nothing.
  const providerName = input.provider ?? defaultMtProvider(input.providers);
  const provider = input.providers.get(providerName);
  if (!provider) throw new MtProviderUnavailableError(providerName);

  // 1. Size the work before anything else: every rich-text node is a text of
  // its own, so one request could otherwise fan out into thousands of them.
  const wanted = new Map<string, { text: string; format: MtTextFormat }>();
  let texts = 0;
  let chars = 0;
  for (const [name, value] of Object.entries(values)) {
    const field = byName.get(name);
    if (!field) continue;
    await translateFieldValue(field, value, async (text, format) => {
      texts += 1;
      chars += text.length;
      if (text.length > MT_MAX_TEXT_CHARS) {
        throw new MtRequestTooLargeError(`A text of field "${name}" is longer than ${MT_MAX_TEXT_CHARS} characters.`);
      }
      wanted.set(textKey(text, format), { text, format });
      return text;
    });
  }
  if (texts > MT_MAX_TEXTS_PER_ITEM || chars > MT_MAX_CHARS_PER_ITEM) {
    throw new MtRequestTooLargeError(
      `This item has ${texts} texts (${chars} characters) to translate; one call takes at most ${MT_MAX_TEXTS_PER_ITEM} texts and ${MT_MAX_CHARS_PER_ITEM} characters.`,
    );
  }

  // 2. Translation memory first.
  const [memory, glossaryRows, styleGuide] = await Promise.all([
    matchTranslationMemory(db, { siteId, from, to, texts: [...wanted.values()].map((w) => w.text), threshold: TM_DEFAULT_THRESHOLD }),
    db
      .select()
      .from(glossary)
      .where(and(eq(glossary.siteId, siteId), eq(glossary.sourceLang, from), eq(glossary.targetLang, to))),
    readTranslationStyleGuide(db, siteId),
  ]);
  const glossaryHits = glossaryRows.map((g) => ({
    term: g.term,
    translation: g.translation,
    rule: g.rule as 'do-not-translate' | 'prefer' | 'forbidden',
  }));

  // 3. What was paid for before (exact text, same glossary, style guide and model) is free.
  // Read concurrently, bounded (round 3); still one cache operation per text.
  const paid = mtResultCache({ cache: input.cache, siteId, provider: providerName, from, to, glossary: glossaryHits, styleGuide, model: provider.model });
  const translated = new Map<string, string>();
  const cachedKeys = new Set<string>();
  const byFormat = new Map<MtTextFormat, string[]>();
  const unmatched = [...wanted].filter(([, { text }]) => !memory.match(text));
  const hits = await paid.getMany(unmatched.map(([, w]) => w));
  for (const [i, [key, { text, format }]] of unmatched.entries()) {
    const hit = hits[i] ?? null;
    if (hit !== null) {
      translated.set(key, hit);
      cachedKeys.add(key);
      continue;
    }
    const list = byFormat.get(format) ?? [];
    list.push(text);
    byFormat.set(format, list);
  }

  // 4. Plan the provider requests and reserve them all at once.
  const batching = typeof provider.translateBatch === 'function';
  const plan = [...byFormat.entries()].flatMap(([format, list]) => planMtBatches(list, batching).map((batch) => ({ format, batch })));
  const failedKeys = new Set<string>();
  const result: ItemTranslationResult = {
    from, to, values: {}, skipped: [], provider: providerName,
    texts: { memory: 0, provider: 0 }, cached: 0, providerRequests: 0, memory: { limited: memory.limited }, failed: 0,
  };
  if (plan.length > 0 && provider.reserve) {
    await provider.reserve({ requests: plan.length, chars: plan.reduce((sum, p) => sum + p.batch.reduce((n, t) => n + t.length, 0), 0) });
  }
  try {
    for (const { format, batch } of plan) {
      const common = { from, to, glossary: glossaryHits, format, styleGuide };
      // The batch call also for one text: an empty answer is then a failed text, not a failed job.
      const out = provider.translateBatch
        ? await provider.translateBatch({ ...common, texts: batch })
        : [await provider.translate({ ...common, text: batch[0]! })];
      result.providerRequests += 1;
      const answered: Array<{ text: string; format: MtTextFormat; translated: string }> = [];
      for (const [i, text] of batch.entries()) {
        const answer = out[i];
        const key = textKey(text, format);
        // A text the provider could not translate keeps its source and is counted;
        // it is not cached, and the others of the batch are kept (round 2).
        if (typeof answer !== 'string' || (answer.trim().length === 0 && text.trim().length > 0)) {
          failedKeys.add(key);
          continue;
        }
        translated.set(key, answer);
        answered.push({ text, format, translated: answer });
      }
      // Remembered as soon as the batch is paid for, so a later failure of the plan keeps it.
      await paid.setMany(answered);
    }
  } finally {
    await provider.releaseUnused?.();
  }

  // 5. Assemble the values from memory and the provider answers.
  for (const [name, value] of Object.entries(values)) {
    const field = byName.get(name);
    if (!field) {
      result.skipped.push({ field: name, reason: 'unknown_field' });
      continue;
    }
    const out = await translateFieldValue(field, value, async (text, format) => {
      const hit = memory.match(text);
      if (hit) {
        result.texts.memory += 1;
        return hit.entry.targetText;
      }
      result.texts.provider += 1;
      const key = textKey(text, format);
      if (failedKeys.has(key)) result.failed += 1;
      else if (cachedKeys.has(key)) result.cached += 1;
      return translated.get(key) ?? text;
    });
    if ('skipped' in out) result.skipped.push({ field: name, reason: out.skipped });
    else result.values[name] = out.value;
  }
  return result;
}
