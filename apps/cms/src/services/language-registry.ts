/**
 * Site language registry (epic #1164, ADR-1164 §3).
 *
 * The one server reader and writer of the `locales` setting. Everything that
 * needs "which languages does this site have" calls {@link readLanguageRegistry}
 * (or {@link siteLanguageCodes}); nothing else parses the setting or carries
 * its own default list.
 *
 * Tenant isolation: every statement is filtered by `siteId`; the registry is a
 * single `lumibase_settings` row per site.
 */
import { fields, items, settings, sites, translations, type Database } from '@lumibase/database';
import {
  LANGUAGE_REGISTRY_SETTING_KEY,
  buildLanguageRegistry,
  canonicalizeLanguageCode,
  checkLanguageRegistry,
  defaultSiteLanguage,
  normalizeLanguageRegistry,
  type LanguageRegistryProblemCode,
  type LanguageRegistryView,
  type SiteLanguage,
  type SiteLanguageCreateInput,
} from '@lumibase/contracts/schemas';
import { and, eq, isNull, or, sql, type SQL } from 'drizzle-orm';
import { isTranslatableField } from './translatable';

export type LanguageRegistryErrorCode =
  | LanguageRegistryProblemCode
  | 'LANGUAGE_NOT_FOUND'
  | 'LANGUAGE_INVALID'
  | 'LANGUAGE_IS_DEFAULT'
  | 'LANGUAGE_IN_USE'
  | 'LANGUAGE_ORDER_MISMATCH';

export class LanguageRegistryError extends Error {
  constructor(
    readonly code: LanguageRegistryErrorCode,
    message: string,
    readonly status: 400 | 404 | 409,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'LanguageRegistryError';
  }
}

/** Where a language is used: what removing it would leave behind. */
export interface LanguageUsage {
  /** Items holding a value in this language in at least one translatable field. */
  items: number;
  /** Rows of `lumibase_translations` in this language. */
  strings: number;
}

type Db = Pick<Database, 'select' | 'insert' | 'update'>;

/** The site's registry. A site with no `locales` setting has its default language alone. */
export async function readLanguageRegistry(db: Db, siteId: string): Promise<LanguageRegistryView> {
  const [site] = await db
    .select({ defaultLanguage: sites.defaultLanguage })
    .from(sites)
    .where(eq(sites.id, siteId))
    .limit(1);
  const [row] = await db
    .select({ value: settings.value })
    .from(settings)
    .where(and(eq(settings.siteId, siteId), eq(settings.key, LANGUAGE_REGISTRY_SETTING_KEY)))
    .limit(1);
  return normalizeLanguageRegistry(row?.value, site?.defaultLanguage ?? 'en');
}

/**
 * Language codes of the site, in registry order. All registered languages by
 * default (what an editor may write); `enabledOnly` for what a read may ask for.
 */
export async function siteLanguageCodes(
  db: Db,
  siteId: string,
  opts: { enabledOnly?: boolean } = {},
): Promise<string[]> {
  const registry = await readLanguageRegistry(db, siteId);
  return opts.enabledOnly ? registry.supported : registry.languages.map((language) => language.code);
}

async function writeLanguages(db: Db, siteId: string, languages: readonly SiteLanguage[]): Promise<void> {
  const value = buildLanguageRegistry(languages) as unknown as Record<string, unknown>;
  await db
    .insert(settings)
    .values({ siteId, key: LANGUAGE_REGISTRY_SETTING_KEY, value, scope: 'site' })
    .onConflictDoUpdate({ target: [settings.siteId, settings.key], set: { value, updatedAt: new Date() } });
}

function assertValid(languages: readonly SiteLanguage[], defaultLanguage: string): void {
  const problem = checkLanguageRegistry(languages, defaultLanguage);
  if (!problem) return;
  const conflict = problem.code === 'LANGUAGE_DUPLICATE' || problem.code.startsWith('LANGUAGE_DEFAULT');
  throw new LanguageRegistryError(problem.code, problem.message, conflict ? 409 : 400, { language: problem.language });
}

function requireCode(input: string): string {
  const code = canonicalizeLanguageCode(input);
  if (!code) throw new LanguageRegistryError('LANGUAGE_INVALID', `"${input}" is not a valid BCP-47 language tag.`, 400);
  return code;
}

function notFound(code: string): LanguageRegistryError {
  return new LanguageRegistryError('LANGUAGE_NOT_FOUND', `Language "${code}" is not registered for this site.`, 404);
}

/** Add a language at the end of the list. Name and direction default from the catalogue. */
export async function addLanguage(db: Db, siteId: string, input: SiteLanguageCreateInput): Promise<LanguageRegistryView> {
  const registry = await readLanguageRegistry(db, siteId);
  const language: SiteLanguage = {
    ...defaultSiteLanguage(input.code),
    ...(input.name !== undefined ? { name: input.name } : {}),
    ...(input.direction !== undefined ? { direction: input.direction } : {}),
    ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
    ...(input.fallback !== undefined ? { fallback: input.fallback } : {}),
  };
  const next = [...registry.languages, language];
  assertValid(next, registry.defaultLanguage);
  await writeLanguages(db, siteId, next);
  return readLanguageRegistry(db, siteId);
}

/** Change name, direction, enabled or fallback of one language. Omitted keys are left alone. */
export async function updateLanguage(
  db: Db,
  siteId: string,
  codeInput: string,
  patch: Partial<Pick<SiteLanguage, 'name' | 'direction' | 'enabled' | 'fallback'>>,
): Promise<LanguageRegistryView> {
  const code = requireCode(codeInput);
  const registry = await readLanguageRegistry(db, siteId);
  if (!registry.languages.some((language) => language.code === code)) throw notFound(code);
  const next = registry.languages.map((language) => (language.code === code ? { ...language, ...patch } : language));
  assertValid(next, registry.defaultLanguage);
  await writeLanguages(db, siteId, next);
  return readLanguageRegistry(db, siteId);
}

/** Reorder the whole list. `codes` must name every registered language exactly once. */
export async function reorderLanguages(db: Db, siteId: string, codes: readonly string[]): Promise<LanguageRegistryView> {
  const registry = await readLanguageRegistry(db, siteId);
  const wanted = codes.map(requireCode);
  const byCode = new Map(registry.languages.map((language) => [language.code, language]));
  const complete =
    wanted.length === byCode.size && new Set(wanted).size === wanted.length && wanted.every((code) => byCode.has(code));
  if (!complete) {
    throw new LanguageRegistryError(
      'LANGUAGE_ORDER_MISMATCH',
      'The order must list every language of the site exactly once.',
      400,
      { expected: [...byCode.keys()] },
    );
  }
  await writeLanguages(db, siteId, wanted.map((code) => byCode.get(code)!));
  return readLanguageRegistry(db, siteId);
}

/** Make a registered language the site default. A disabled language is enabled by this. */
export async function setDefaultLanguage(db: Db, siteId: string, codeInput: string): Promise<LanguageRegistryView> {
  const code = requireCode(codeInput);
  const registry = await readLanguageRegistry(db, siteId);
  if (!registry.languages.some((language) => language.code === code)) throw notFound(code);
  const next = registry.languages.map((language) =>
    language.code === code ? { ...language, enabled: true, fallback: language.fallback } : language,
  );
  assertValid(next, code);
  await writeLanguages(db, siteId, next);
  await db.update(sites).set({ defaultLanguage: code, updatedAt: new Date() }).where(eq(sites.id, siteId));
  return readLanguageRegistry(db, siteId);
}

/** Translatable field names of the site, grouped by collection id. */
async function translatableFieldsByCollection(db: Db, siteId: string): Promise<Map<string, string[]>> {
  const fieldRows = await db
    .select({ collectionId: fields.collectionId, name: fields.name, translatable: fields.translatable })
    .from(fields)
    .where(eq(fields.siteId, siteId));
  const byCollection = new Map<string, string[]>();
  for (const field of fieldRows) {
    if (!isTranslatableField(field)) continue;
    byCollection.set(field.collectionId, [...(byCollection.get(field.collectionId) ?? []), field.name]);
  }
  return byCollection;
}

/** SQL: the item holds a non-empty value for `name` in `code`. */
function hasLocaleValue(name: string, code: string): SQL {
  return sql`(jsonb_typeof(${items.data} -> ${name}) = 'object' and nullif(btrim(${items.data} -> ${name} ->> ${code}), '') is not null)`;
}

/** How complete the site's content is in one language. */
export interface LanguageCompleteness {
  code: string;
  /** Translatable values present in this language. */
  filled: number;
  /** Translatable values there could be: items × translatable fields. */
  total: number;
  /** `filled / total`, 0–100. 100 when the site has nothing to translate. */
  percent: number;
}

/**
 * Content completeness per registered language, over every translatable
 * field of every live item of the site. One aggregate query per collection.
 */
export async function languageCompleteness(db: Db, siteId: string): Promise<LanguageCompleteness[]> {
  const registry = await readLanguageRegistry(db, siteId);
  const codes = registry.languages.map((language) => language.code);
  const byCollection = await translatableFieldsByCollection(db, siteId);
  const filled = new Map<string, number>(codes.map((code) => [code, 0]));
  let total = 0;
  for (const [collectionId, names] of byCollection) {
    const columns: Record<string, SQL<number>> = { items: sql<number>`count(*)::int` };
    codes.forEach((code, index) => {
      const perField = names.map((name) => sql`(${hasLocaleValue(name, code)})::int`);
      columns[`c${index}`] = sql<number>`coalesce(sum(${sql.join(perField, sql` + `)}), 0)::int`;
    });
    const [row] = await db
      .select(columns)
      .from(items)
      .where(and(eq(items.siteId, siteId), eq(items.collectionId, collectionId), isNull(items.deletedAt)));
    total += Number(row?.['items'] ?? 0) * names.length;
    codes.forEach((code, index) => filled.set(code, filled.get(code)! + Number(row?.[`c${index}`] ?? 0)));
  }
  return codes.map((code) => ({
    code,
    filled: filled.get(code)!,
    total,
    percent: total === 0 ? 100 : Math.round((filled.get(code)! / total) * 100),
  }));
}

/** How much content and how many translation strings exist in `code`. */
export async function languageUsage(db: Db, siteId: string, codeInput: string): Promise<LanguageUsage> {
  const code = requireCode(codeInput);
  const byCollection = await translatableFieldsByCollection(db, siteId);
  let itemCount = 0;
  if (byCollection.size > 0) {
    const perCollection: SQL[] = [];
    for (const [collectionId, names] of byCollection) {
      const anyField = or(...names.map((name) => hasLocaleValue(name, code)))!;
      perCollection.push(and(eq(items.collectionId, collectionId), anyField)!);
    }
    const [row] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(items)
      .where(and(eq(items.siteId, siteId), isNull(items.deletedAt), or(...perCollection)));
    itemCount = Number(row?.count ?? 0);
  }
  const [strings] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(translations)
    .where(and(eq(translations.siteId, siteId), eq(translations.language, code)));
  return { items: itemCount, strings: Number(strings?.count ?? 0) };
}

/**
 * Remove a language from the registry. Content is never deleted: the values
 * stay in the items and the strings stay in `lumibase_translations`. When any
 * exist the call is refused with the counts until `confirm` is set. Other
 * languages that fell back to the removed one lose that link.
 */
export async function removeLanguage(
  db: Db,
  siteId: string,
  codeInput: string,
  opts: { confirm?: boolean } = {},
): Promise<{ registry: LanguageRegistryView; usage: LanguageUsage }> {
  const code = requireCode(codeInput);
  const registry = await readLanguageRegistry(db, siteId);
  if (!registry.languages.some((language) => language.code === code)) throw notFound(code);
  if (registry.defaultLanguage === code) {
    throw new LanguageRegistryError(
      'LANGUAGE_IS_DEFAULT',
      `"${code}" is the default language. Make another language the default before removing it.`,
      409,
    );
  }
  const usage = await languageUsage(db, siteId, code);
  if (!opts.confirm && (usage.items > 0 || usage.strings > 0)) {
    throw new LanguageRegistryError(
      'LANGUAGE_IN_USE',
      `"${code}" has content: ${usage.items} item(s) and ${usage.strings} translation string(s). ` +
        'Removing the language keeps them stored but no longer served. Repeat with confirm=true to continue.',
      409,
      { usage },
    );
  }
  const next = registry.languages
    .filter((language) => language.code !== code)
    .map((language) => ({ ...language, fallback: language.fallback.filter((target) => target !== code) }));
  assertValid(next, registry.defaultLanguage);
  await writeLanguages(db, siteId, next);
  return { registry: await readLanguageRegistry(db, siteId), usage };
}

/**
 * Register `code` if the site does not have it yet (idempotent). Used by the
 * locale generator, which adds the language it is about to fill.
 */
export async function ensureLanguage(db: Db, siteId: string, codeInput: string): Promise<string[]> {
  const code = requireCode(codeInput);
  const registry = await readLanguageRegistry(db, siteId);
  if (registry.languages.some((language) => language.code === code)) {
    return registry.languages.map((language) => language.code);
  }
  const next = [...registry.languages, defaultSiteLanguage(code)];
  assertValid(next, registry.defaultLanguage);
  await writeLanguages(db, siteId, next);
  return next.map((language) => language.code);
}
