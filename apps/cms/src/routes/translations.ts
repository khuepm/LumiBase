import { patchSchema } from '../utils/patch-schema';
import { translations, scopeSite } from '@lumibase/database';
import { and, eq, inArray } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../env';
import {
  TranslationImportError,
  bulkUpsertTranslations,
  listMissingTranslations,
  listTranslationsWithFallback,
  parseTranslationsCsv,
  parseTranslationsJson,
  translationBulkSchema,
  translationsToCsv,
  translationsToJson,
} from '../services/translation-strings';
import { parseTranslationsXliff, translationsToXliff } from '../services/translation-xliff';
import { readLanguageRegistry } from '../services/language-registry';
import { canonicalizeLanguageCode } from '@lumibase/contracts/field';

export const translationsRouter = new Hono<AppEnv>();

translationsRouter.get('/', async (c) => {
  const siteId = c.get('siteId');
  const db = c.get('db');

  const namespace = c.req.query('namespace');
  const language = c.req.query('language');
  const fallback = c.req.query('fallback');
  const missing = c.req.query('missing');

  // `missing=<language>`: the strings that language still lacks (#1164 LM10).
  if (missing) {
    const rows = await listMissingTranslations(db, siteId, { language: missing, namespace: namespace || undefined });
    return c.json({ data: rows, meta: { missing } });
  }
  // `fallback=true`: a key the language lacks comes from its fallback chain.
  if (fallback === 'true' || fallback === '1') {
    if (!language) {
      return c.json({ errors: [{ code: 'VALIDATION', message: 'fallback needs a language' }] }, 400);
    }
    const { rows, chain } = await listTranslationsWithFallback(db, siteId, { language, namespace: namespace || undefined });
    return c.json({ data: rows, meta: { language: chain[0], fallback: chain.slice(1) } });
  }

  const q = db.select().from(translations).where(
    and(
      scopeSite(translations.siteId, siteId),
      namespace ? eq(translations.namespace, namespace) : undefined,
      language ? eq(translations.language, language) : undefined
    )
  );
  const rows = await q;
  return c.json({ data: rows });
});

// ── Bulk, import and export (#1164 LM10). Registered before `/:id`. ──────────

function importFailure(error: unknown) {
  if (error instanceof TranslationImportError) {
    return { errors: [{ code: 'VALIDATION', message: error.message, ...(error.details.length > 0 ? { details: error.details } : {}) }] };
  }
  return null;
}

translationsRouter.post('/bulk', async (c) => {
  const parsed = translationBulkSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ errors: [{ code: 'VALIDATION', message: 'Invalid translation strings', details: parsed.error.issues }] }, 400);
  }
  const result = await bulkUpsertTranslations(c.get('db'), c.get('siteId'), parsed.data.entries);
  return c.json({ data: result });
});

const exportQuerySchema = z.object({
  format: z.enum(['json', 'csv', 'xliff12', 'xliff20']).default('json'),
  namespace: z.string().optional(),
  language: z.string().optional(),
  /** XLIFF only: the language of `<source>`. Defaults to the site's default language. */
  source: z.string().optional(),
});

const XLIFF_VERSION = { xliff12: '1.2', xliff20: '2.0' } as const;

translationsRouter.get('/export', async (c) => {
  const query = exportQuerySchema.safeParse(c.req.query());
  if (!query.success) return c.json({ errors: [{ code: 'VALIDATION', message: 'format must be "json", "csv", "xliff12" or "xliff20"' }] }, 400);
  const { format, namespace } = query.data;
  const db = c.get('db');
  const siteId = c.get('siteId');
  const language = query.data.language ? (canonicalizeLanguageCode(query.data.language) ?? query.data.language) : undefined;
  if (format === 'xliff12' || format === 'xliff20') {
    // XLIFF is bilingual: one target language, read against one source language.
    if (!language) return c.json({ errors: [{ code: 'VALIDATION', message: 'XLIFF export needs ?language= (the target language)' }] }, 400);
    const source = query.data.source
      ? (canonicalizeLanguageCode(query.data.source) ?? query.data.source)
      : (await readLanguageRegistry(db, siteId)).defaultLanguage;
    if (source === language) {
      return c.json({ errors: [{ code: 'VALIDATION', message: `The target language "${language}" is the source language; pass ?source= with another language` }] }, 400);
    }
    const rows = await db
      .select()
      .from(translations)
      .where(
        and(
          scopeSite(translations.siteId, siteId),
          namespace ? eq(translations.namespace, namespace) : undefined,
          inArray(translations.language, [source, language]),
        ),
      );
    const xliff = translationsToXliff(rows, { version: XLIFF_VERSION[format], sourceLanguage: source, targetLanguage: language });
    return c.json({
      data: { format, filename: `translations.${source}-${language}.${format === 'xliff12' ? 'xlf' : 'xliff'}`, count: xliff.count, content: xliff.content },
    });
  }
  const rows = await db
    .select()
    .from(translations)
    .where(
      and(
        scopeSite(translations.siteId, siteId),
        namespace ? eq(translations.namespace, namespace) : undefined,
        language ? eq(translations.language, language) : undefined,
      ),
    );
  const content = format === 'csv' ? translationsToCsv(rows) : `${JSON.stringify(translationsToJson(rows), null, 2)}\n`;
  return c.json({ data: { format, filename: `translations.${format}`, count: rows.length, content } });
});

const importSchema = z.object({
  /** `xliff` reads XLIFF 1.2 or 2.0; `xliff12` / `xliff20` also refuse the other version. */
  format: z.enum(['json', 'csv', 'xliff', 'xliff12', 'xliff20']),
  content: z.string().min(1).max(5_000_000),
  /** Validate and count without writing. */
  dryRun: z.boolean().optional(),
});

translationsRouter.post('/import', async (c) => {
  const parsed = importSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ errors: [{ code: 'VALIDATION', message: 'Expected { format: "json" | "csv" | "xliff" | "xliff12" | "xliff20", content }', details: parsed.error.issues }] }, 400);
  }
  try {
    const { format, content } = parsed.data;
    const entries =
      format === 'csv'
        ? parseTranslationsCsv(content)
        : format === 'json'
          ? parseTranslationsJson(content)
          : parseTranslationsXliff(content, format === 'xliff' ? undefined : XLIFF_VERSION[format]);
    if (parsed.data.dryRun) return c.json({ data: { created: 0, updated: 0, total: entries.length, dryRun: true } });
    const result = await bulkUpsertTranslations(c.get('db'), c.get('siteId'), entries);
    return c.json({ data: { ...result, dryRun: false } });
  } catch (error) {
    const failure = importFailure(error);
    if (failure) return c.json(failure, 400);
    throw error;
  }
});

translationsRouter.get('/:id', async (c) => {
  const id = c.req.param('id');
  const siteId = c.get('siteId');
  const db = c.get('db');

  const [row] = await db
    .select()
    .from(translations)
    .where(and(eq(translations.id, id), scopeSite(translations.siteId, siteId)))
    .limit(1);

  if (!row) {
    return c.json({ errors: [{ code: 'NOT_FOUND' }] }, 404);
  }

  return c.json({ data: row });
});

const translationSchema = z.object({
  language: z.string(),
  namespace: z.string(),
  key: z.string(),
  value: z.string(),
  status: z.string().optional(),
});

translationsRouter.post('/', async (c) => {
  const siteId = c.get('siteId');
  const db = c.get('db');
  const body = await c.req.json();
  const input = translationSchema.parse(body);

  const [row] = await db
    .insert(translations)
    .values({
      siteId,
      language: input.language,
      namespace: input.namespace,
      key: input.key,
      value: input.value,
      status: input.status,
    })
    .returning();

  return c.json({ data: row });
});

translationsRouter.patch('/:id', async (c) => {
  const id = c.req.param('id');
  const siteId = c.get('siteId');
  const db = c.get('db');
  const body = await c.req.json();
  const input = patchSchema(translationSchema).parse(body);

  const [row] = await db
    .update(translations)
    .set({
      language: input.language,
      namespace: input.namespace,
      key: input.key,
      value: input.value,
      status: input.status,
      updatedAt: new Date(),
    })
    .where(and(eq(translations.id, id), scopeSite(translations.siteId, siteId)))
    .returning();

  if (!row) {
    return c.json({ errors: [{ code: 'NOT_FOUND' }] }, 404);
  }

  return c.json({ data: row });
});

translationsRouter.delete('/:id', async (c) => {
  const id = c.req.param('id');
  const siteId = c.get('siteId');
  const db = c.get('db');

  const [row] = await db
    .delete(translations)
    .where(and(eq(translations.id, id), scopeSite(translations.siteId, siteId)))
    .returning({ id: translations.id });

  if (!row) {
    return c.json({ errors: [{ code: 'NOT_FOUND' }] }, 404);
  }

  return c.json({ data: null });
});
