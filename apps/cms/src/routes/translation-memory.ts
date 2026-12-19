/**
 * Translation Memory routes — POST-GA1.
 *
 *   GET  /api/v1/tm           List/search TM entries
 *   POST /api/v1/tm           Upsert a TM entry (learn from a translation)
 *   POST /api/v1/tm/lookup    Find fuzzy matches for a source string
 *   POST /api/v1/tm/translate Run the MT pipeline (TM → glossary → provider)
 *
 *   POST /api/v1/tm/translate-item  Translate an item's fields into one language (not saved)
 *
 * Providers are real (#1164 LM11): the site's language model through the AI
 * provider seam, and DeepL. Nothing configured answers `503 MT_NOT_CONFIGURED`.
 */

import { collections, fields, glossary, settings, translationMemory } from '@lumibase/database';
import { TM_DEFAULT_THRESHOLD } from '@lumibase/contracts';
import { and, count, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../env';
import { MtProviderUnavailableError, TranslationMemoryService, bestMatch } from '../services/translation-memory';
import {
  MtNotConfiguredError,
  MtProviderError,
  buildMtProviders,
  defaultMtProvider,
  translateFieldValue,
  type FieldSkipReason,
} from '../services/machine-translation';
import { aiScopeFor, resolveBudgetedConfiguredLLM } from '../services/ai-provider-resolution';
import { GenerationQuotaError, generationBudgetForRequest, generationQuotaResponse } from '../services/generation-quota';
import { publicLLMFailure } from '../services/llm-provider';
import type { Context } from 'hono';
import type { MtProvider, TmEntry } from '../services/translation-memory';

export const tmRouter = new Hono<AppEnv>();

// ── helpers ────────────────────────────────────────────────────────────────

/**
 * Translation providers this request can use (#1164 LM11): the site's
 * language model through the AI provider seam, charged to the caller's
 * generation quota, and DeepL when the instance has a key. Empty when nothing
 * is configured; there is no stand-in provider.
 */
export async function requestMtProviders(c: Context<AppEnv>): Promise<Map<string, MtProvider>> {
  const configured = await resolveBudgetedConfiguredLLM(aiScopeFor(c), generationBudgetForRequest(c));
  return buildMtProviders({ env: c.env as unknown as Record<string, unknown>, llm: configured?.provider ?? null });
}

/** The answer for a translation that could not run: not configured, provider failure, or quota. */
export function mtFailure(c: Context<AppEnv>, error: unknown): Response | null {
  if (error instanceof MtNotConfiguredError || error instanceof MtProviderUnavailableError) {
    return c.json({ errors: [{ code: 'MT_NOT_CONFIGURED', message: error.message }] }, 503);
  }
  if (error instanceof MtProviderError) {
    return c.json({ errors: [{ code: error.code, message: error.message }] }, 502);
  }
  if (error instanceof GenerationQuotaError) return generationQuotaResponse(c, error);
  const llm = publicLLMFailure(error);
  if (llm) return c.json({ errors: [{ code: llm.code, message: llm.message }] }, llm.status);
  return null;
}

/** The site's translation style guide (`translation` setting), if any. */
export async function readTranslationStyleGuide(db: AppEnv['Variables']['db'], siteId: string): Promise<string | null> {
  const [row] = await db
    .select({ value: settings.value })
    .from(settings)
    .where(and(eq(settings.siteId, siteId), eq(settings.key, TRANSLATION_SETTING_KEY)))
    .limit(1);
  const guide = (row?.value as { styleGuide?: unknown } | undefined)?.styleGuide;
  return typeof guide === 'string' && guide.trim().length > 0 ? guide : null;
}

export const TRANSLATION_SETTING_KEY = 'translation';

// ── GET /tm ────────────────────────────────────────────────────────────────

tmRouter.get('/', async (c) => {
  const siteId = c.get('siteId');
  const db = c.get('db');

  const sourceLang = c.req.query('source');
  const targetLang = c.req.query('target');
  const entrySource = c.req.query('entrySource'); // human | mt | imported

  const limit = Math.min(Math.max(Number(c.req.query('limit')) || 50, 1), 200);
  const offset = Math.max(Number(c.req.query('offset')) || 0, 0);

  const conds = [eq(translationMemory.siteId, siteId)];
  if (sourceLang) conds.push(eq(translationMemory.sourceLang, sourceLang));
  if (targetLang) conds.push(eq(translationMemory.targetLang, targetLang));
  if (entrySource) conds.push(eq(translationMemory.source, entrySource));

  const where = and(...conds);

  const [rows, totalRow] = await Promise.all([
    db.select().from(translationMemory).where(where).limit(limit).offset(offset),
    db.select({ value: count() }).from(translationMemory).where(where),
  ]);

  const total = totalRow[0]?.value ?? 0;
  return c.json({ data: rows, meta: { total, limit, offset } });
});

// ── POST /tm  (upsert entry) ───────────────────────────────────────────────

export const upsertSchema = z.object({
  sourceLang: z.string().min(2),
  targetLang: z.string().min(2),
  sourceText: z.string().min(1),
  targetText: z.string().min(1),
  context: z.string().optional(),
  quality: z.number().min(0).max(100).optional(),
  source: z.enum(['human', 'mt', 'imported']).default('human'),
  provider: z.string().optional(),
});

tmRouter.post('/', async (c) => {
  const siteId = c.get('siteId');
  const db = c.get('db');

  const parsed = upsertSchema.safeParse(await c.req.json());
  if (!parsed.success) {
    return c.json(
      { errors: parsed.error.issues.map((i) => ({ code: 'VALIDATION', message: i.message })) },
      400,
    );
  }

  const inserted = await db
    .insert(translationMemory)
    .values({ siteId, ...parsed.data })
    .returning();

  return c.json({ data: inserted[0] }, 201);
});

// ── PATCH /tm/:id  (edit entry) ─────────────────────────────────────────────

export const patchSchema = z.object({
  targetText: z.string().min(1).optional(),
  quality: z.number().min(0).max(100).optional(),
  context: z.string().nullable().optional(),
  source: z.enum(['human', 'mt', 'imported']).optional(),
});

tmRouter.patch('/:id', async (c) => {
  const siteId = c.get('siteId');
  const db = c.get('db');
  const id = c.req.param('id');

  const parsed = patchSchema.safeParse(await c.req.json());
  if (!parsed.success) {
    return c.json(
      { errors: parsed.error.issues.map((i) => ({ code: 'VALIDATION', message: i.message })) },
      400,
    );
  }

  const updated = await db
    .update(translationMemory)
    .set({ ...parsed.data, updatedAt: new Date() })
    .where(and(eq(translationMemory.siteId, siteId), eq(translationMemory.id, id)))
    .returning();

  if (updated.length === 0) {
    return c.json({ errors: [{ code: 'NOT_FOUND', message: 'TM entry not found' }] }, 404);
  }
  return c.json({ data: updated[0] });
});

// ── DELETE /tm/:id ──────────────────────────────────────────────────────────

tmRouter.delete('/:id', async (c) => {
  const siteId = c.get('siteId');
  const db = c.get('db');
  const id = c.req.param('id');

  const deleted = await db
    .delete(translationMemory)
    .where(and(eq(translationMemory.siteId, siteId), eq(translationMemory.id, id)))
    .returning();

  if (deleted.length === 0) {
    return c.json({ errors: [{ code: 'NOT_FOUND', message: 'TM entry not found' }] }, 404);
  }
  return c.json({ data: { id } });
});

// ── POST /tm/lookup  (fuzzy match) ─────────────────────────────────────────

const lookupSchema = z.object({
  query: z.string().min(1),
  sourceLang: z.string().min(2),
  targetLang: z.string().min(2),
  threshold: z.number().min(0).max(100).optional(),
});

tmRouter.post('/lookup', async (c) => {
  const siteId = c.get('siteId');
  const db = c.get('db');

  const parsed = lookupSchema.safeParse(await c.req.json());
  if (!parsed.success) {
    return c.json(
      { errors: parsed.error.issues.map((i) => ({ code: 'VALIDATION', message: i.message })) },
      400,
    );
  }

  const rows = await db
    .select()
    .from(translationMemory)
    .where(
      and(
        eq(translationMemory.siteId, siteId),
        eq(translationMemory.sourceLang, parsed.data.sourceLang),
        eq(translationMemory.targetLang, parsed.data.targetLang),
      ),
    );

  const candidates: TmEntry[] = rows.map((r) => ({
    id: r.id,
    sourceText: r.sourceText,
    targetText: r.targetText,
    quality: r.quality,
    context: r.context,
  }));

  const match = bestMatch(parsed.data.query, candidates, parsed.data.threshold ?? TM_DEFAULT_THRESHOLD);
  return c.json({ data: { match } });
});

// ── POST /tm/translate  (full pipeline) ────────────────────────────────────

export const translateSchema = z.object({
  text: z.string().min(1),
  from: z.string().min(2),
  to: z.string().min(2),
  provider: z.string().optional(),
});

tmRouter.post('/translate', async (c) => {
  const siteId = c.get('siteId');
  const db = c.get('db');

  const parsed = translateSchema.safeParse(await c.req.json());
  if (!parsed.success) {
    return c.json(
      { errors: parsed.error.issues.map((i) => ({ code: 'VALIDATION', message: i.message })) },
      400,
    );
  }

  // Load TM + glossary for the language pair.
  const [tmRows, glossaryRows] = await Promise.all([
    db
      .select()
      .from(translationMemory)
      .where(
        and(
          eq(translationMemory.siteId, siteId),
          eq(translationMemory.sourceLang, parsed.data.from),
          eq(translationMemory.targetLang, parsed.data.to),
        ),
      ),
    db
      .select()
      .from(glossary)
      .where(
        and(
          eq(glossary.siteId, siteId),
          eq(glossary.sourceLang, parsed.data.from),
          eq(glossary.targetLang, parsed.data.to),
        ),
      ),
  ]);

  try {
    const providers = await requestMtProviders(c);
    const service = new TranslationMemoryService(providers, {
      defaultProvider: defaultMtProvider(providers),
      tmThreshold: TM_DEFAULT_THRESHOLD,
    });
    const result = await service.translate({
      text: parsed.data.text,
      from: parsed.data.from,
      to: parsed.data.to,
      provider: parsed.data.provider,
      styleGuide: await readTranslationStyleGuide(db, siteId),
      tm: tmRows.map((r) => ({
        id: r.id,
        sourceText: r.sourceText,
        targetText: r.targetText,
        quality: r.quality,
        context: r.context,
      })),
      glossary: glossaryRows.map((g) => ({
        term: g.term,
        translation: g.translation,
        rule: g.rule as 'do-not-translate' | 'prefer' | 'forbidden',
      })),
    });
    return c.json({ data: result });
  } catch (error) {
    const failure = mtFailure(c, error);
    if (failure) return failure;
    throw error;
  }
});

// ── POST /tm/translate-item  (fields of one item, one target language) ─────

export const translateItemSchema = z.object({
  collection: z.string().min(1),
  from: z.string().min(2),
  to: z.string().min(2),
  /** Source-language value per field, as the form holds it (saved or not). */
  values: z.record(z.string(), z.unknown()),
  provider: z.string().optional(),
});

tmRouter.post('/translate-item', async (c) => {
  const siteId = c.get('siteId');
  const db = c.get('db');
  const parsed = translateItemSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ errors: parsed.error.issues.map((i) => ({ code: 'VALIDATION', message: i.message })) }, 400);
  }
  const { collection, from, to, values } = parsed.data;
  if (from === to) {
    return c.json({ errors: [{ code: 'VALIDATION', message: 'from and to are the same language' }] }, 400);
  }
  const [collectionRow] = await db
    .select({ id: collections.id })
    .from(collections)
    .where(and(eq(collections.siteId, siteId), eq(collections.name, collection)))
    .limit(1);
  if (!collectionRow) return c.json({ errors: [{ code: 'NOT_FOUND', message: `Unknown collection: ${collection}` }] }, 404);
  const fieldRows = await db
    .select({ name: fields.name, type: fields.type, interface: fields.interface, translatable: fields.translatable, options: fields.options })
    .from(fields)
    .where(and(eq(fields.siteId, siteId), eq(fields.collectionId, collectionRow.id)));
  const byName = new Map(fieldRows.map((row) => [row.name, row]));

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

  try {
    const providers = await requestMtProviders(c);
    const providerName = parsed.data.provider ?? defaultMtProvider(providers);
    const service = new TranslationMemoryService(providers, { defaultProvider: providerName, tmThreshold: TM_DEFAULT_THRESHOLD });
    const translated: Record<string, unknown> = {};
    const skipped: Array<{ field: string; reason: FieldSkipReason | 'unknown_field' }> = [];
    let fromMemory = 0;
    let fromProvider = 0;
    for (const [name, value] of Object.entries(values)) {
      const field = byName.get(name);
      if (!field) {
        skipped.push({ field: name, reason: 'unknown_field' });
        continue;
      }
      const result = await translateFieldValue(field as never, value, async (text, format) => {
        const out = await service.translate({ text, from, to, tm, glossary: glossaryHits, provider: parsed.data.provider, format, styleGuide });
        if (out.source === 'tm') fromMemory += 1;
        else fromProvider += 1;
        return out.text;
      });
      if ('skipped' in result) skipped.push({ field: name, reason: result.skipped });
      else translated[name] = result.value;
    }
    return c.json({ data: { from, to, values: translated, skipped, provider: providerName, texts: { memory: fromMemory, provider: fromProvider } } });
  } catch (error) {
    const failure = mtFailure(c, error);
    if (failure) return failure;
    throw error;
  }
});
