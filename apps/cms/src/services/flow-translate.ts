/**
 * `translate` Flow operation (#1164 LM11).
 *
 * Translates the translatable fields of one item from a source language into
 * one or more of the site's languages and returns the result as the step's
 * output. It never writes the item: a later step, or a person, decides what
 * happens to the translations.
 */
import { collections, items, type Database } from '@lumibase/database';
import type { CacheProvider } from '@lumibase/runtime';
import { and, eq } from 'drizzle-orm';
import { backgroundAiScope, resolveBudgetedConfiguredLLM } from './ai-provider-resolution';
import type { FlowRunContext } from './flow-service';
import { generationBudgetForJob } from './generation-quota';
import { translateItemValues, UnknownCollectionError, type ItemTranslationResult } from './item-translation';
import { readLanguageRegistry } from './language-registry';
import { buildMtProviders, MtNotConfiguredError, MtProviderError, MtRequestTooLargeError } from './machine-translation';
import { MtQuotaError, mtBudgetForJob } from './mt-quota';
import { MtProviderUnavailableError, type MtProvider } from './translation-memory';
import { tmEntryCapFromEnv } from './translation-memory-store';

export interface TranslateNodeOutput {
  /** `translated` when every requested language was translated, otherwise `error`. */
  branch: 'translated' | 'error';
  collection?: string;
  itemId?: string;
  from?: string;
  /** Translated values per language: `{ [language]: { [field]: value } }`. */
  translations: Record<string, Record<string, unknown>>;
  /** Languages that failed, with the reason. */
  failed: Array<{ language: string; code: string; message: string }>;
  provider?: string;
  error?: { code: string; message: string };
}

const fail = (code: string, message: string): TranslateNodeOutput => ({ branch: 'error', translations: {}, failed: [], error: { code, message } });

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function runTranslateNode(
  ctx: FlowRunContext,
  options: Record<string, unknown>,
  /** Tests pass providers; a real run resolves the site's own. */
  providersOverride?: Map<string, MtProvider>,
): Promise<TranslateNodeOutput> {
  const db = ctx.env['db'] as Database | undefined;
  const siteId = ctx.env['siteId'];
  if (!db || typeof siteId !== 'string') return fail('FLOW_MISCONFIGURED', 'translate requires env.db and env.siteId.');

  const event = isRecord(ctx.input['event']) ? ctx.input['event'] : {};
  const collection = text(options['collection']) ?? text(ctx.input['collection']) ?? text(event['collection']);
  const itemId = text(options['itemId']) ?? text(ctx.input['itemId']) ?? text(event['itemId']);
  if (!collection || !itemId) return fail('VALIDATION', 'translate needs a collection and an item id (options, or the trigger event).');

  const registry = await readLanguageRegistry(db, siteId);
  const siteCodes = registry.languages.map((language) => language.code);
  const from = text(options['from']) ?? registry.defaultLanguage;
  const requested = Array.isArray(options['to']) ? options['to'].map(text).filter((c): c is string => !!c) : text(options['to']) ? [text(options['to'])!] : null;
  // No `to`: every other language of the site.
  const targets = (requested ?? siteCodes).filter((code) => code !== from);
  const unknown = targets.filter((code) => !siteCodes.includes(code));
  if (unknown.length > 0) return fail('VALIDATION', `Not a language of this site: ${unknown.join(', ')}.`);
  if (targets.length === 0) return fail('VALIDATION', 'translate has no target language.');

  const [row] = await db
    .select({ data: items.data })
    .from(items)
    .innerJoin(collections, and(eq(collections.id, items.collectionId), eq(collections.siteId, items.siteId)))
    .where(and(eq(items.siteId, siteId), eq(items.id, itemId), eq(collections.name, collection)))
    .limit(1);
  if (!row) return fail('NOT_FOUND', `Item ${collection}/${itemId} was not found.`);

  const only = Array.isArray(options['fields']) ? new Set(options['fields'].map(text).filter(Boolean)) : null;
  const values: Record<string, unknown> = {};
  for (const [name, value] of Object.entries((row.data ?? {}) as Record<string, unknown>)) {
    if (only && !only.has(name)) continue;
    // A translatable field stores `{ [language]: value }`; anything else is not translated.
    if (isRecord(value) && from in value) values[name] = value[from];
  }

  const processEnv = (ctx.env['processEnv'] ?? {}) as Record<string, unknown>;
  let providers = providersOverride;
  if (!providers) {
    const cache = ctx.env['cache'] as CacheProvider | undefined;
    try {
      const configured = await resolveBudgetedConfiguredLLM(
        backgroundAiScope({ runtime: { cache }, env: processEnv, siteId, db }),
        generationBudgetForJob({ db, siteId, cache, principal: null, env: processEnv as never }),
      );
      providers = buildMtProviders({
        env: processEnv,
        llm: configured?.provider ?? null,
        mtBudget: mtBudgetForJob({ db, siteId, cache, principal: null, env: processEnv }),
      });
    } catch (err) {
      return fail('MT_NOT_CONFIGURED', err instanceof Error ? err.message : 'No translation provider is available.');
    }
  }

  const out: TranslateNodeOutput = { branch: 'translated', collection, itemId, from, translations: {}, failed: [] };
  for (const to of targets) {
    try {
      // Provider translations are remembered in translation memory, so a later
      // run over unchanged text is answered from memory and pays nothing.
      const result: ItemTranslationResult = await translateItemValues({
        db, siteId, providers, collection, from, to, values, provider: text(options['provider']), memoryCap: tmEntryCapFromEnv(processEnv),
      });
      out.translations[to] = result.values;
      out.provider = result.provider;
    } catch (err) {
      if (err instanceof UnknownCollectionError) return fail('NOT_FOUND', err.message);
      const known = err instanceof MtNotConfiguredError || err instanceof MtProviderUnavailableError || err instanceof MtProviderError
        || err instanceof MtQuotaError || err instanceof MtRequestTooLargeError;
      // One language failing does not discard the others; an unexpected error keeps no detail.
      out.failed.push({ language: to, code: known ? err.code : 'TRANSLATE_FAILED', message: known ? err.message : 'The translation failed.' });
    }
  }
  if (out.failed.length > 0) out.branch = 'error';
  return out;
}
