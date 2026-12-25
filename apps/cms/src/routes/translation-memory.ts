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

import { glossary, translationMemory } from '@lumibase/database';
import { TM_DEFAULT_THRESHOLD } from '@lumibase/contracts';
import { and, count, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../env';
import { MtProviderUnavailableError, TranslationMemoryService } from '../services/translation-memory';
import { matchTranslationMemory, tmEntryCapFromEnv, tmHasRoom } from '../services/translation-memory-store';
import {
  MT_MAX_TEXT_CHARS,
  MtNotConfiguredError,
  MtProviderError,
  MtRequestTooLargeError,
  buildMtProviders,
  llmModelId,
  defaultMtProvider,
} from '../services/machine-translation';
import { MtQuotaError, mtBudgetForRequest } from '../services/mt-quota';
import { mtResultCache } from '../services/mt-result-cache';
import { translationAccessRefusal, translationPermissionRefusal, type TranslationAction } from '../services/translation-access';
import { aiScopeFor, resolveBudgetedConfiguredLLM } from '../services/ai-provider-resolution';
import { GenerationQuotaError, generationBudgetForRequest, generationQuotaResponse } from '../services/generation-quota';
import { publicLLMFailure } from '../services/llm-provider';
import { TM_CONTEXT_MAX_CHARS, UnknownCollectionError, readTranslationStyleGuide, translateItemValues } from '../services/item-translation';
import type { Context } from 'hono';
import type { MtProvider } from '../services/translation-memory';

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
  return buildMtProviders({
    env: c.env as unknown as Record<string, unknown>,
    llm: configured?.provider ?? null,
    llmModel: llmModelId(configured),
    mtBudget: mtBudgetForRequest(c),
  });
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
  if (error instanceof MtQuotaError) {
    if (error.retryAfterSeconds !== undefined) c.header('Retry-After', String(error.retryAfterSeconds));
    c.header('Cache-Control', 'no-store');
    return c.json(
      {
        errors: [{
          code: error.code,
          message: error.message,
          ...(error.retryAfterSeconds !== undefined ? { retryAfterSeconds: error.retryAfterSeconds } : {}),
        }],
      },
      error.status,
    );
  }
  if (error instanceof MtRequestTooLargeError) return c.json({ errors: [{ code: error.code, message: error.message }] }, 413);
  const llm = publicLLMFailure(error);
  if (llm) return c.json({ errors: [{ code: llm.code, message: llm.message }] }, llm.status);
  return null;
}

// ── who may use translation memory and MT ─────────────────────────────────

/** Browser credentials are refused before the body is read (`services/translation-access.ts`). */
tmRouter.use('*', async (c, next) => {
  const refused = translationAccessRefusal(c.get('auth'));
  if (refused) return c.json({ errors: [{ code: 'FORBIDDEN', message: refused }] }, 403);
  return next();
});

/** Each route then needs its own grant, also before the body is read. */
async function forbidden(c: Context<AppEnv>, action: TranslationAction): Promise<Response | null> {
  const refused = await translationPermissionRefusal(c, action);
  return refused ? c.json({ errors: [{ code: 'FORBIDDEN', message: refused }] }, 403) : null;
}

const envRecord = (c: Context<AppEnv>) => c.env as unknown as Record<string, unknown> | undefined;

/** Optional tag and provider name of an entry: short labels, not storage. */
const contextSchema = z.string().max(TM_CONTEXT_MAX_CHARS);
const providerNameSchema = z.string().max(50);

// ── GET /tm ────────────────────────────────────────────────────────────────

tmRouter.get('/', async (c) => {
  const denied = await forbidden(c, 'read');
  if (denied) return denied;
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
  sourceLang: z.string().min(2).max(20),
  targetLang: z.string().min(2).max(20),
  sourceText: z.string().min(1).max(MT_MAX_TEXT_CHARS),
  targetText: z.string().min(1).max(MT_MAX_TEXT_CHARS),
  context: contextSchema.optional(),
  quality: z.number().min(0).max(100).optional(),
  source: z.enum(['human', 'mt', 'imported']).default('human'),
  provider: providerNameSchema.optional(),
});

tmRouter.post('/', async (c) => {
  const denied = await forbidden(c, 'create');
  if (denied) return denied;
  const siteId = c.get('siteId');
  const db = c.get('db');

  const parsed = upsertSchema.safeParse(await c.req.json());
  if (!parsed.success) {
    return c.json(
      { errors: parsed.error.issues.map((i) => ({ code: 'VALIDATION', message: i.message })) },
      400,
    );
  }

  // A per-site row cap bounds every later lookup (security hardening, TM work bound).
  const cap = tmEntryCapFromEnv(envRecord(c));
  if (!(await tmHasRoom(db, siteId, cap))) {
    return c.json(
      { errors: [{ code: 'TM_FULL', message: `This site's translation memory holds its limit of ${cap} entries. Delete entries to add more.` }] },
      409,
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
  targetText: z.string().min(1).max(MT_MAX_TEXT_CHARS).optional(),
  quality: z.number().min(0).max(100).optional(),
  context: contextSchema.nullable().optional(),
  source: z.enum(['human', 'mt', 'imported']).optional(),
});

tmRouter.patch('/:id', async (c) => {
  const denied = await forbidden(c, 'update');
  if (denied) return denied;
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
  const denied = await forbidden(c, 'delete');
  if (denied) return denied;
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
  query: z.string().min(1).max(MT_MAX_TEXT_CHARS),
  sourceLang: z.string().min(2).max(20),
  targetLang: z.string().min(2).max(20),
  threshold: z.number().min(0).max(100).optional(),
});

tmRouter.post('/lookup', async (c) => {
  const denied = await forbidden(c, 'read');
  if (denied) return denied;
  const siteId = c.get('siteId');
  const db = c.get('db');

  const parsed = lookupSchema.safeParse(await c.req.json());
  if (!parsed.success) {
    return c.json(
      { errors: parsed.error.issues.map((i) => ({ code: 'VALIDATION', message: i.message })) },
      400,
    );
  }

  // Bounded work: exact match in SQL, then a capped set of candidates
  // (`translation-memory-store.ts`). The threshold is raised to the floor.
  const memory = await matchTranslationMemory(db, {
    siteId,
    from: parsed.data.sourceLang,
    to: parsed.data.targetLang,
    texts: [parsed.data.query],
    threshold: parsed.data.threshold ?? TM_DEFAULT_THRESHOLD,
  });
  return c.json({ data: { match: memory.match(parsed.data.query) }, meta: { threshold: memory.threshold, limited: memory.limited } });
});

// ── POST /tm/translate  (full pipeline) ────────────────────────────────────

export const translateSchema = z.object({
  text: z.string().min(1).max(MT_MAX_TEXT_CHARS),
  from: z.string().min(2).max(20),
  to: z.string().min(2).max(20),
  provider: providerNameSchema.optional(),
});

tmRouter.post('/translate', async (c) => {
  const denied = await forbidden(c, 'translate');
  if (denied) return denied;
  const siteId = c.get('siteId');
  const db = c.get('db');

  const parsed = translateSchema.safeParse(await c.req.json());
  if (!parsed.success) {
    return c.json(
      { errors: parsed.error.issues.map((i) => ({ code: 'VALIDATION', message: i.message })) },
      400,
    );
  }

  try {
    // Providers first: nothing configured answers before any memory is read.
    const providers = await requestMtProviders(c);
    const defaultProvider = defaultMtProvider(providers);
    const [memory, glossaryRows, styleGuide] = await Promise.all([
      matchTranslationMemory(db, { siteId, from: parsed.data.from, to: parsed.data.to, texts: [parsed.data.text], threshold: TM_DEFAULT_THRESHOLD }),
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
      readTranslationStyleGuide(db, siteId),
    ]);
    const service = new TranslationMemoryService(providers, { defaultProvider, tmThreshold: TM_DEFAULT_THRESHOLD });
    const glossaryHits = glossaryRows.map((g) => ({
      term: g.term,
      translation: g.translation,
      rule: g.rule as 'do-not-translate' | 'prefer' | 'forbidden',
    }));
    const result = await service.translate({
      text: parsed.data.text,
      from: parsed.data.from,
      to: parsed.data.to,
      provider: parsed.data.provider,
      styleGuide,
      tm: memory,
      glossary: glossaryHits,
      // A repeat of a paid translation is free (round 2, A-B2).
      resultCache: (provider) => mtResultCache({
        cache: c.get('runtime')?.cache, siteId, provider, from: parsed.data.from, to: parsed.data.to, glossary: glossaryHits, styleGuide,
        model: providers.get(provider)?.model,
      }),
    });
    return c.json({ data: result, meta: { limited: memory.limited } });
  } catch (error) {
    const failure = mtFailure(c, error);
    if (failure) return failure;
    throw error;
  }
});

// ── POST /tm/translate-item  (fields of one item, one target language) ─────

export const translateItemSchema = z.object({
  collection: z.string().min(1).max(100),
  from: z.string().min(2).max(20),
  to: z.string().min(2).max(20),
  /** Source-language value per field, as the form holds it (saved or not). */
  values: z.record(z.string(), z.unknown()),
  provider: providerNameSchema.optional(),
});

tmRouter.post('/translate-item', async (c) => {
  const denied = await forbidden(c, 'translate');
  if (denied) return denied;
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
  try {
    const data = await translateItemValues({
      db,
      siteId,
      providers: await requestMtProviders(c),
      collection,
      from,
      to,
      values,
      provider: parsed.data.provider,
      cache: c.get('runtime')?.cache,
    });
    return c.json({ data });
  } catch (error) {
    if (error instanceof UnknownCollectionError) return c.json({ errors: [{ code: 'NOT_FOUND', message: error.message }] }, 404);
    const failure = mtFailure(c, error);
    if (failure) return failure;
    throw error;
  }
});
