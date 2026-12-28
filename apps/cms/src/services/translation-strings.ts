/**
 * Translation strings (`lumibase_translations`) beyond single-row CRUD
 * (#1164 LM10): fallback along the language registry, bulk upsert, and
 * import / export as JSON and CSV (XLIFF: `translation-xliff.ts`).
 */
import { translations, scopeSite, type Database } from '@lumibase/database';
import { canonicalizeLanguageCode } from '@lumibase/contracts/field';
import { resolveFallbackChain } from '@lumibase/contracts/schemas';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { toCsv } from './agent-receipts-service';
import { parseCsv } from './export-service';
import { readLanguageRegistry } from './language-registry';

export const TRANSLATION_STATUSES = ['missing', 'machine', 'draft', 'review', 'approved'] as const;

/** Most entries one bulk upsert or import takes. */
export const TRANSLATION_BULK_MAX = 2000;

const languageCode = z
  .string()
  .transform((value, ctx) => {
    const code = canonicalizeLanguageCode(value);
    if (code === null) {
      ctx.addIssue({ code: 'custom', message: 'language must be a BCP-47 code, for example "vi" or "pt-BR"' });
      return z.NEVER;
    }
    return code;
  });

export const translationEntrySchema = z.object({
  language: languageCode,
  namespace: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/, 'namespace is lowercase letters, digits, "_" or "-"'),
  key: z.string().min(1).max(300),
  value: z.string().max(20_000),
  status: z.enum(TRANSLATION_STATUSES).optional(),
});
export type TranslationEntry = z.infer<typeof translationEntrySchema>;

export const translationBulkSchema = z.object({
  entries: z.array(translationEntrySchema).min(1).max(TRANSLATION_BULK_MAX),
});

export type TranslationRow = typeof translations.$inferSelect;

export class TranslationImportError extends Error {
  constructor(
    message: string,
    readonly details: Array<{ row?: number; message: string }> = [],
  ) {
    super(message);
    this.name = 'TranslationImportError';
  }
}

/** Later entries win when the same language/namespace/key appears twice. */
function dedupe(entries: readonly TranslationEntry[]): TranslationEntry[] {
  const byId = new Map<string, TranslationEntry>();
  for (const entry of entries) byId.set(`${entry.language}\u0000${entry.namespace}\u0000${entry.key}`, entry);
  return [...byId.values()];
}

/**
 * Insert or update every entry, keyed by language + namespace + key within the
 * site. An entry without `status` keeps the status of the row it updates.
 */
export async function bulkUpsertTranslations(
  db: Database,
  siteId: string,
  input: readonly TranslationEntry[],
): Promise<{ created: number; updated: number; total: number }> {
  const entries = dedupe(input);
  let created = 0;
  let updated = 0;
  // An entry without `status` must not overwrite a stored one, so the two kinds
  // are written by separate statements.
  const groups = [
    { keepStatus: false, entries: entries.filter((entry) => entry.status !== undefined) },
    { keepStatus: true, entries: entries.filter((entry) => entry.status === undefined) },
  ];
  await db.transaction(async (tx) => {
    for (const group of groups) {
      for (let offset = 0; offset < group.entries.length; offset += 200) {
        const chunk = group.entries.slice(offset, offset + 200);
        const rows = await tx
          .insert(translations)
          .values(chunk.map((entry) => ({ siteId, ...entry, status: entry.status ?? 'approved' })))
          .onConflictDoUpdate({
            target: [translations.siteId, translations.language, translations.namespace, translations.key],
            set: {
              value: sql`excluded.value`,
              ...(group.keepStatus ? {} : { status: sql`excluded.status` }),
              updatedAt: new Date(),
            },
          })
          .returning({ inserted: sql<boolean>`(xmax = 0)` });
        for (const row of rows) {
          if (row.inserted) created += 1;
          else updated += 1;
        }
      }
    }
  });
  return { created, updated, total: entries.length };
}

/**
 * Strings of `language`, with every key it lacks taken from the next language
 * of its fallback chain that has it. Each row keeps its own `language`, so the
 * caller can tell a fallback from a translation.
 */
export async function listTranslationsWithFallback(
  db: Database,
  siteId: string,
  options: { language: string; namespace?: string },
): Promise<{ rows: TranslationRow[]; chain: string[] }> {
  const registry = await readLanguageRegistry(db, siteId);
  const requested = canonicalizeLanguageCode(options.language) ?? options.language;
  const chain = [...new Set([requested, ...resolveFallbackChain(registry, requested)])];
  const stored = await db
    .select()
    .from(translations)
    .where(
      and(
        scopeSite(translations.siteId, siteId),
        inArray(translations.language, chain),
        options.namespace ? eq(translations.namespace, options.namespace) : undefined,
      ),
    );
  const rank = new Map(chain.map((code, index) => [code, index]));
  const best = new Map<string, TranslationRow>();
  for (const row of stored) {
    if (row.value.trim().length === 0) continue;
    const id = `${row.namespace}\u0000${row.key}`;
    const current = best.get(id);
    if (!current || rank.get(row.language)! < rank.get(current.language)!) best.set(id, row);
  }
  const rows = [...best.values()].sort((a, b) => a.namespace.localeCompare(b.namespace) || a.key.localeCompare(b.key));
  return { rows, chain };
}

/**
 * Keys that have a string in some language of the site but none (or a blank
 * one, or one with status `missing`) in `language`. Each row is the reference
 * string to translate from: the default language's when it has one.
 */
export async function listMissingTranslations(
  db: Database,
  siteId: string,
  options: { language: string; namespace?: string },
): Promise<TranslationRow[]> {
  const registry = await readLanguageRegistry(db, siteId);
  const language = canonicalizeLanguageCode(options.language) ?? options.language;
  const stored = await db
    .select()
    .from(translations)
    .where(and(scopeSite(translations.siteId, siteId), options.namespace ? eq(translations.namespace, options.namespace) : undefined));
  const have = new Set<string>();
  const reference = new Map<string, TranslationRow>();
  for (const row of stored) {
    const id = `${row.namespace}\u0000${row.key}`;
    if (row.language === language) {
      if (row.value.trim().length > 0 && row.status !== 'missing') have.add(id);
      continue;
    }
    if (row.value.trim().length === 0) continue;
    const current = reference.get(id);
    if (!current || (row.language === registry.defaultLanguage && current.language !== registry.defaultLanguage)) reference.set(id, row);
  }
  return [...reference.entries()]
    .filter(([id]) => !have.has(id))
    .map(([, row]) => row)
    .sort((a, b) => a.namespace.localeCompare(b.namespace) || a.key.localeCompare(b.key));
}

// ── Export ──────────────────────────────────────────────────────────────────

export const TRANSLATION_CSV_HEADER = ['namespace', 'key', 'language', 'value', 'status'] as const;

/** `{ "<language>": { "<namespace>": { "<key>": "value" } } }` */
export function translationsToJson(rows: readonly Pick<TranslationRow, 'language' | 'namespace' | 'key' | 'value'>[]): Record<string, Record<string, Record<string, string>>> {
  const out: Record<string, Record<string, Record<string, string>>> = {};
  for (const row of [...rows].sort((a, b) => a.language.localeCompare(b.language) || a.namespace.localeCompare(b.namespace) || a.key.localeCompare(b.key))) {
    ((out[row.language] ??= {})[row.namespace] ??= {})[row.key] = row.value;
  }
  return out;
}

export function translationsToCsv(rows: readonly Pick<TranslationRow, 'language' | 'namespace' | 'key' | 'value' | 'status'>[]): string {
  const sorted = [...rows].sort((a, b) => a.namespace.localeCompare(b.namespace) || a.key.localeCompare(b.key) || a.language.localeCompare(b.language));
  return toCsv(TRANSLATION_CSV_HEADER, sorted.map((row) => [row.namespace, row.key, row.language, row.value, row.status]));
}

// ── Import ──────────────────────────────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Validate parsed import rows against {@link translationEntrySchema}. Throws a
 * {@link TranslationImportError} naming every bad row, so nothing is written.
 */
export function validateTranslationImport(raw: Array<{ row: number; entry: unknown }>): TranslationEntry[] {
  if (raw.length === 0) throw new TranslationImportError('The file has no translation strings.');
  if (raw.length > TRANSLATION_BULK_MAX) {
    throw new TranslationImportError(`The file has ${raw.length} strings; one import takes at most ${TRANSLATION_BULK_MAX}.`);
  }
  const problems: Array<{ row: number; message: string }> = [];
  const entries: TranslationEntry[] = [];
  for (const { row, entry } of raw) {
    const parsed = translationEntrySchema.safeParse(entry);
    if (parsed.success) entries.push(parsed.data);
    else problems.push({ row, message: parsed.error.issues.map((issue) => `${issue.path.join('.') || 'entry'}: ${issue.message}`).join('; ') });
  }
  if (problems.length > 0) {
    throw new TranslationImportError(`${problems.length} of ${raw.length} strings are not valid; nothing was imported.`, problems.slice(0, 50));
  }
  return entries;
}

/** Parse the JSON export shape. A nested object under a namespace is flattened to dotted keys. */
export function parseTranslationsJson(content: string): TranslationEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new TranslationImportError('The file is not valid JSON.');
  }
  if (!isRecord(parsed)) throw new TranslationImportError('Expected an object of languages: { "<language>": { "<namespace>": { "<key>": "value" } } }.');
  const raw: Array<{ row: number; entry: unknown }> = [];
  const walk = (language: string, namespace: string, prefix: string, node: Record<string, unknown>): void => {
    for (const [key, value] of Object.entries(node)) {
      const path = prefix ? `${prefix}.${key}` : key;
      if (isRecord(value)) walk(language, namespace, path, value);
      else raw.push({ row: raw.length + 1, entry: { language, namespace, key: path, value } });
    }
  };
  for (const [language, namespaces] of Object.entries(parsed)) {
    if (!isRecord(namespaces)) throw new TranslationImportError(`"${language}" must be an object of namespaces.`);
    for (const [namespace, strings] of Object.entries(namespaces)) {
      if (!isRecord(strings)) throw new TranslationImportError(`"${language}.${namespace}" must be an object of keys.`);
      walk(language, namespace, '', strings);
    }
  }
  return validateTranslationImport(raw);
}

/** Undo the spreadsheet-formula guard the CSV export adds to a cell. */
function unguard(cell: string): string {
  return /^'[=+\-@\t\r]/.test(cell) ? cell.slice(1) : cell;
}

/** Parse the CSV export shape: a header row naming `namespace`, `key`, `language`, `value` and optionally `status`. */
export function parseTranslationsCsv(content: string): TranslationEntry[] {
  const table = parseCsv(content).filter((row) => row.some((cell) => cell !== null && cell !== ''));
  const header = (table[0] ?? []).map((cell) => (cell ?? '').trim().toLowerCase());
  const column = (name: string) => header.indexOf(name);
  const missing = ['namespace', 'key', 'language', 'value'].filter((name) => column(name) === -1);
  if (missing.length > 0) throw new TranslationImportError(`The CSV header is missing: ${missing.join(', ')}.`);
  const statusColumn = column('status');
  const raw = table.slice(1).map((row, index) => {
    const status = statusColumn === -1 ? '' : (row[statusColumn] ?? '').trim();
    return {
      row: index + 2,
      entry: {
        namespace: (row[column('namespace')] ?? '').trim(),
        key: (row[column('key')] ?? '').trim(),
        language: (row[column('language')] ?? '').trim(),
        value: unguard(row[column('value')] ?? ''),
        ...(status ? { status } : {}),
      },
    };
  });
  return validateTranslationImport(raw);
}
