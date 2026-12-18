/**
 * Site language registry (epic #1164, ADR-1164 §3).
 *
 * The registry is the value of the site setting `locales`:
 * `{ version, languages[], supported[] }`. This module is the one place that
 * knows its shape: the CMS validates writes with it, Studio and the SDK type
 * the API with it, and older values (`{ supported: string[] }`) are read
 * through {@link normalizeLanguageRegistry}.
 */
import { z } from 'zod';

/** Settings key that holds the registry. */
export const LANGUAGE_REGISTRY_SETTING_KEY = 'locales';
export const LANGUAGE_REGISTRY_VERSION = 1;
/** Most languages one site may register. */
export const MAX_SITE_LANGUAGES = 100;
/** Longest fallback chain of one language. */
export const MAX_LANGUAGE_FALLBACKS = 8;

export type LanguageDirection = 'ltr' | 'rtl';

// ── BCP-47 ──────────────────────────────────────────────────────────────────

/**
 * language[-script][-region][-variant…]. Extension and private-use subtags
 * are refused on purpose: a content locale is a key in every translated value,
 * so it stays short and predictable.
 */
const BCP47_SHAPE = /^[a-z]{2,3}(-[a-z]{4})?(-(?:[a-z]{2}|[0-9]{3}))?(-(?:[a-z0-9]{5,8}|[0-9][a-z0-9]{3}))*$/i;

/**
 * Canonical form of a BCP-47 tag (`pt-br` → `pt-BR`, `zh_hant_tw` → `zh-Hant-TW`),
 * or `null` when the input is not a well-formed tag.
 */
export function canonicalizeLanguageCode(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const tag = input.trim().replace(/_/g, '-');
  if (tag.length === 0 || tag.length > 35 || !BCP47_SHAPE.test(tag)) return null;
  return tag
    .split('-')
    .map((part, index) => {
      if (index === 0) return part.toLowerCase();
      if (/^[a-z]{4}$/i.test(part)) return part[0]!.toUpperCase() + part.slice(1).toLowerCase();
      if (/^[a-z]{2}$/i.test(part)) return part.toUpperCase();
      return part.toLowerCase();
    })
    .join('-');
}

export function isLanguageCode(input: unknown): input is string {
  return typeof input === 'string' && canonicalizeLanguageCode(input) === input;
}

/** Base language of a tag: `pt-BR` → `pt`. */
export function baseLanguageOf(code: string): string {
  return code.split(/[-_]/)[0]!.toLowerCase();
}

// ── Direction ───────────────────────────────────────────────────────────────

/** Languages written right-to-left in their default script. */
export const RTL_LANGUAGE_CODES: ReadonlySet<string> = new Set([
  'ar', 'arc', 'ckb', 'dv', 'fa', 'he', 'iw', 'ks', 'mzn', 'pnb', 'ps', 'sd', 'syr', 'ug', 'ur', 'yi',
]);

/** ISO 15924 scripts written right-to-left. */
export const RTL_SCRIPT_CODES: ReadonlySet<string> = new Set([
  'adlm', 'arab', 'hebr', 'mand', 'nkoo', 'rohg', 'samr', 'syrc', 'thaa',
]);

/**
 * Direction a tag is written in. A script subtag wins (`az-Arab` is RTL),
 * then the base language. Unknown tags are LTR. A fixed table, not
 * `Intl.Locale#getTextInfo()`, so every runtime gives the same answer.
 */
export function languageDirectionOf(code: unknown): LanguageDirection {
  if (typeof code !== 'string') return 'ltr';
  const [language, ...rest] = code.trim().toLowerCase().split(/[-_]/).filter(Boolean);
  if (!language) return 'ltr';
  const script = rest.find((part) => /^[a-z]{4}$/.test(part));
  if (script) return RTL_SCRIPT_CODES.has(script) ? 'rtl' : 'ltr';
  return RTL_LANGUAGE_CODES.has(language) ? 'rtl' : 'ltr';
}

// ── Catalogue ───────────────────────────────────────────────────────────────

export interface LanguageCatalogEntry {
  code: string;
  /** English name. */
  name: string;
  /** Name in the language itself. */
  nativeName: string;
}

/** Languages offered by the "Add language" picker. Any valid BCP-47 tag may still be added by hand. */
export const LANGUAGE_CATALOG: readonly LanguageCatalogEntry[] = [
  { code: 'af', name: 'Afrikaans', nativeName: 'Afrikaans' },
  { code: 'am', name: 'Amharic', nativeName: 'አማርኛ' },
  { code: 'ar', name: 'Arabic', nativeName: 'العربية' },
  { code: 'az', name: 'Azerbaijani', nativeName: 'Azərbaycanca' },
  { code: 'be', name: 'Belarusian', nativeName: 'Беларуская' },
  { code: 'bg', name: 'Bulgarian', nativeName: 'Български' },
  { code: 'bn', name: 'Bengali', nativeName: 'বাংলা' },
  { code: 'bs', name: 'Bosnian', nativeName: 'Bosanski' },
  { code: 'ca', name: 'Catalan', nativeName: 'Català' },
  { code: 'cs', name: 'Czech', nativeName: 'Čeština' },
  { code: 'cy', name: 'Welsh', nativeName: 'Cymraeg' },
  { code: 'da', name: 'Danish', nativeName: 'Dansk' },
  { code: 'de', name: 'German', nativeName: 'Deutsch' },
  { code: 'de-AT', name: 'German (Austria)', nativeName: 'Deutsch (Österreich)' },
  { code: 'de-CH', name: 'German (Switzerland)', nativeName: 'Deutsch (Schweiz)' },
  { code: 'el', name: 'Greek', nativeName: 'Ελληνικά' },
  { code: 'en', name: 'English', nativeName: 'English' },
  { code: 'en-AU', name: 'English (Australia)', nativeName: 'English (Australia)' },
  { code: 'en-GB', name: 'English (United Kingdom)', nativeName: 'English (United Kingdom)' },
  { code: 'en-US', name: 'English (United States)', nativeName: 'English (United States)' },
  { code: 'es', name: 'Spanish', nativeName: 'Español' },
  { code: 'es-419', name: 'Spanish (Latin America)', nativeName: 'Español (Latinoamérica)' },
  { code: 'es-MX', name: 'Spanish (Mexico)', nativeName: 'Español (México)' },
  { code: 'et', name: 'Estonian', nativeName: 'Eesti' },
  { code: 'eu', name: 'Basque', nativeName: 'Euskara' },
  { code: 'fa', name: 'Persian', nativeName: 'فارسی' },
  { code: 'fi', name: 'Finnish', nativeName: 'Suomi' },
  { code: 'fil', name: 'Filipino', nativeName: 'Filipino' },
  { code: 'fr', name: 'French', nativeName: 'Français' },
  { code: 'fr-CA', name: 'French (Canada)', nativeName: 'Français (Canada)' },
  { code: 'ga', name: 'Irish', nativeName: 'Gaeilge' },
  { code: 'gl', name: 'Galician', nativeName: 'Galego' },
  { code: 'gu', name: 'Gujarati', nativeName: 'ગુજરાતી' },
  { code: 'he', name: 'Hebrew', nativeName: 'עברית' },
  { code: 'hi', name: 'Hindi', nativeName: 'हिन्दी' },
  { code: 'hr', name: 'Croatian', nativeName: 'Hrvatski' },
  { code: 'hu', name: 'Hungarian', nativeName: 'Magyar' },
  { code: 'hy', name: 'Armenian', nativeName: 'Հայերեն' },
  { code: 'id', name: 'Indonesian', nativeName: 'Bahasa Indonesia' },
  { code: 'is', name: 'Icelandic', nativeName: 'Íslenska' },
  { code: 'it', name: 'Italian', nativeName: 'Italiano' },
  { code: 'ja', name: 'Japanese', nativeName: '日本語' },
  { code: 'ka', name: 'Georgian', nativeName: 'ქართული' },
  { code: 'kk', name: 'Kazakh', nativeName: 'Қазақша' },
  { code: 'km', name: 'Khmer', nativeName: 'ខ្មែរ' },
  { code: 'kn', name: 'Kannada', nativeName: 'ಕನ್ನಡ' },
  { code: 'ko', name: 'Korean', nativeName: '한국어' },
  { code: 'lo', name: 'Lao', nativeName: 'ລາວ' },
  { code: 'lt', name: 'Lithuanian', nativeName: 'Lietuvių' },
  { code: 'lv', name: 'Latvian', nativeName: 'Latviešu' },
  { code: 'mk', name: 'Macedonian', nativeName: 'Македонски' },
  { code: 'ml', name: 'Malayalam', nativeName: 'മലയാളം' },
  { code: 'mn', name: 'Mongolian', nativeName: 'Монгол' },
  { code: 'mr', name: 'Marathi', nativeName: 'मराठी' },
  { code: 'ms', name: 'Malay', nativeName: 'Bahasa Melayu' },
  { code: 'my', name: 'Burmese', nativeName: 'မြန်မာ' },
  { code: 'nb', name: 'Norwegian Bokmål', nativeName: 'Norsk bokmål' },
  { code: 'ne', name: 'Nepali', nativeName: 'नेपाली' },
  { code: 'nl', name: 'Dutch', nativeName: 'Nederlands' },
  { code: 'pa', name: 'Punjabi', nativeName: 'ਪੰਜਾਬੀ' },
  { code: 'pl', name: 'Polish', nativeName: 'Polski' },
  { code: 'ps', name: 'Pashto', nativeName: 'پښتو' },
  { code: 'pt', name: 'Portuguese', nativeName: 'Português' },
  { code: 'pt-BR', name: 'Portuguese (Brazil)', nativeName: 'Português (Brasil)' },
  { code: 'pt-PT', name: 'Portuguese (Portugal)', nativeName: 'Português (Portugal)' },
  { code: 'ro', name: 'Romanian', nativeName: 'Română' },
  { code: 'ru', name: 'Russian', nativeName: 'Русский' },
  { code: 'si', name: 'Sinhala', nativeName: 'සිංහල' },
  { code: 'sk', name: 'Slovak', nativeName: 'Slovenčina' },
  { code: 'sl', name: 'Slovenian', nativeName: 'Slovenščina' },
  { code: 'sq', name: 'Albanian', nativeName: 'Shqip' },
  { code: 'sr', name: 'Serbian', nativeName: 'Српски' },
  { code: 'sv', name: 'Swedish', nativeName: 'Svenska' },
  { code: 'sw', name: 'Swahili', nativeName: 'Kiswahili' },
  { code: 'ta', name: 'Tamil', nativeName: 'தமிழ்' },
  { code: 'te', name: 'Telugu', nativeName: 'తెలుగు' },
  { code: 'th', name: 'Thai', nativeName: 'ไทย' },
  { code: 'tr', name: 'Turkish', nativeName: 'Türkçe' },
  { code: 'uk', name: 'Ukrainian', nativeName: 'Українська' },
  { code: 'ur', name: 'Urdu', nativeName: 'اردو' },
  { code: 'uz', name: 'Uzbek', nativeName: 'Oʻzbekcha' },
  { code: 'vi', name: 'Vietnamese', nativeName: 'Tiếng Việt' },
  { code: 'zh', name: 'Chinese', nativeName: '中文' },
  { code: 'zh-Hans', name: 'Chinese (Simplified)', nativeName: '简体中文' },
  { code: 'zh-Hant', name: 'Chinese (Traditional)', nativeName: '繁體中文' },
  { code: 'zh-HK', name: 'Chinese (Hong Kong)', nativeName: '中文（香港）' },
  { code: 'zh-TW', name: 'Chinese (Taiwan)', nativeName: '中文（台灣）' },
];

const CATALOG_BY_CODE = new Map(LANGUAGE_CATALOG.map((entry) => [entry.code, entry]));

/** Display name for a code: the catalogue's native name, the base language's, or the code itself. */
export function defaultLanguageName(code: string): string {
  return (CATALOG_BY_CODE.get(code) ?? CATALOG_BY_CODE.get(baseLanguageOf(code)))?.nativeName ?? code;
}

// ── Schema ──────────────────────────────────────────────────────────────────

const languageCode = z
  .string()
  .transform((value, ctx) => {
    const canonical = canonicalizeLanguageCode(value);
    if (!canonical) {
      ctx.addIssue({ code: 'custom', message: `"${value}" is not a valid BCP-47 language tag.` });
      return z.NEVER;
    }
    return canonical;
  });

export const LanguageCodeSchema = languageCode;

export const SiteLanguageSchema = z.object({
  code: languageCode,
  name: z.string().trim().min(1).max(80),
  direction: z.enum(['ltr', 'rtl']),
  enabled: z.boolean(),
  /** Ordered codes tried when this language has no value. The default language is always tried last. */
  fallback: z.array(languageCode).max(MAX_LANGUAGE_FALLBACKS),
});
export type SiteLanguage = z.infer<typeof SiteLanguageSchema>;

/** Body of `POST /languages`: only `code` is required. */
export const SiteLanguageCreateSchema = z.object({
  code: languageCode,
  name: z.string().trim().min(1).max(80).optional(),
  direction: z.enum(['ltr', 'rtl']).optional(),
  enabled: z.boolean().optional(),
  fallback: z.array(languageCode).max(MAX_LANGUAGE_FALLBACKS).optional(),
});
export type SiteLanguageCreateInput = z.infer<typeof SiteLanguageCreateSchema>;

/** The keys `PATCH /languages/:code` may change. The route wraps it so omitted keys are left alone. */
export const SiteLanguageMutableSchema = SiteLanguageSchema.omit({ code: true });
export type SiteLanguagePatchInput = Partial<z.infer<typeof SiteLanguageMutableSchema>>;

export interface LanguageRegistry {
  version: typeof LANGUAGE_REGISTRY_VERSION;
  languages: SiteLanguage[];
  /** Codes of the enabled languages, in order. Derived; kept for readers of `locales.supported`. */
  supported: string[];
}

/** The registry as the API returns it. */
export interface LanguageRegistryView extends LanguageRegistry {
  defaultLanguage: string;
}

export type LanguageRegistryProblemCode =
  | 'LANGUAGE_DUPLICATE'
  | 'LANGUAGE_LIMIT'
  | 'LANGUAGE_DEFAULT_MISSING'
  | 'LANGUAGE_DEFAULT_DISABLED'
  | 'LANGUAGE_FALLBACK_SELF'
  | 'LANGUAGE_FALLBACK_UNKNOWN'
  | 'LANGUAGE_FALLBACK_DISABLED'
  | 'LANGUAGE_FALLBACK_CYCLE';

export interface LanguageRegistryProblem {
  code: LanguageRegistryProblemCode;
  message: string;
  /** The language the problem is about. */
  language?: string;
}

/**
 * Rules that span the whole list (ADR-1164 §3). Returns the first problem, or
 * `null` when the list is a valid registry. `defaultLanguage` omitted skips
 * the two default-language rules (the generic settings writer has no site row).
 */
export function checkLanguageRegistry(
  languages: readonly SiteLanguage[],
  defaultLanguage?: string,
): LanguageRegistryProblem | null {
  if (languages.length > MAX_SITE_LANGUAGES) {
    return { code: 'LANGUAGE_LIMIT', message: `A site can register at most ${MAX_SITE_LANGUAGES} languages.` };
  }
  const byCode = new Map<string, SiteLanguage>();
  for (const language of languages) {
    if (byCode.has(language.code)) {
      return { code: 'LANGUAGE_DUPLICATE', message: `Language "${language.code}" is listed twice.`, language: language.code };
    }
    byCode.set(language.code, language);
  }
  if (defaultLanguage !== undefined) {
    const def = byCode.get(defaultLanguage);
    if (!def) {
      return {
        code: 'LANGUAGE_DEFAULT_MISSING',
        message: `The default language "${defaultLanguage}" must stay in the registry. Make another language the default first.`,
        language: defaultLanguage,
      };
    }
    if (!def.enabled) {
      return {
        code: 'LANGUAGE_DEFAULT_DISABLED',
        message: `The default language "${defaultLanguage}" cannot be disabled. Make another language the default first.`,
        language: defaultLanguage,
      };
    }
  }
  for (const language of languages) {
    for (const target of language.fallback) {
      if (target === language.code) {
        return { code: 'LANGUAGE_FALLBACK_SELF', message: `"${language.code}" cannot fall back to itself.`, language: language.code };
      }
      const other = byCode.get(target);
      if (!other) {
        return {
          code: 'LANGUAGE_FALLBACK_UNKNOWN',
          message: `"${language.code}" falls back to "${target}", which is not a language of this site.`,
          language: language.code,
        };
      }
      if (!other.enabled) {
        return {
          code: 'LANGUAGE_FALLBACK_DISABLED',
          message: `"${language.code}" falls back to "${target}", which is disabled.`,
          language: language.code,
        };
      }
    }
  }
  // Cycle check over the fallback graph (a → b → a).
  const state = new Map<string, 'visiting' | 'done'>();
  const visit = (code: string): string | null => {
    const seen = state.get(code);
    if (seen === 'done') return null;
    if (seen === 'visiting') return code;
    state.set(code, 'visiting');
    for (const target of byCode.get(code)?.fallback ?? []) {
      const hit = visit(target);
      if (hit) return hit;
    }
    state.set(code, 'done');
    return null;
  };
  for (const language of languages) {
    const hit = visit(language.code);
    if (hit) {
      return { code: 'LANGUAGE_FALLBACK_CYCLE', message: `The fallback chain of "${hit}" loops back to itself.`, language: hit };
    }
  }
  return null;
}

/** Codes of the enabled languages, in registry order. */
export function supportedLanguageCodes(languages: readonly SiteLanguage[]): string[] {
  return languages.filter((language) => language.enabled).map((language) => language.code);
}

/** A language entry with catalogue defaults for everything but the code. */
export function defaultSiteLanguage(code: string): SiteLanguage {
  return { code, name: defaultLanguageName(code), direction: languageDirectionOf(code), enabled: true, fallback: [] };
}

/** The stored value for a list of languages. */
export function buildLanguageRegistry(languages: readonly SiteLanguage[]): LanguageRegistry {
  return {
    version: LANGUAGE_REGISTRY_VERSION,
    languages: languages.map((language) => ({ ...language, fallback: [...language.fallback] })),
    supported: supportedLanguageCodes(languages),
  };
}

const StoredRegistrySchema = z.object({ languages: z.array(SiteLanguageSchema) });

/**
 * Read any stored `locales` value as a registry.
 *
 * - the current shape (`languages[]`) is used as stored;
 * - the legacy shape (`{ supported: string[] }`) becomes enabled languages with
 *   catalogue names and directions;
 * - anything else (no setting, an unreadable value) is a registry of the
 *   default language alone.
 *
 * The default language is always present and enabled in the result: it is
 * prepended when the stored value forgot it. Invalid codes and repeats are
 * dropped, never thrown on, so a bad row cannot take every reader down.
 */
export function normalizeLanguageRegistry(raw: unknown, defaultLanguage: string): LanguageRegistryView {
  const fallbackDefault = canonicalizeLanguageCode(defaultLanguage) ?? 'en';
  let languages: SiteLanguage[] = [];
  const stored = StoredRegistrySchema.safeParse(raw);
  if (stored.success) {
    languages = stored.data.languages;
  } else if (raw && typeof raw === 'object' && Array.isArray((raw as { supported?: unknown }).supported)) {
    languages = ((raw as { supported: unknown[] }).supported)
      .map((code) => canonicalizeLanguageCode(code))
      .filter((code): code is string => code !== null)
      .map(defaultSiteLanguage);
  }
  const seen = new Set<string>();
  languages = languages.filter((language) => (seen.has(language.code) ? false : (seen.add(language.code), true)));
  if (!seen.has(fallbackDefault)) {
    languages = [defaultSiteLanguage(fallbackDefault), ...languages];
  }
  languages = languages.map((language) =>
    language.code === fallbackDefault && !language.enabled ? { ...language, enabled: true } : language,
  );
  // Drop fallback targets a hand-edited row may have left dangling.
  const enabled = new Set(supportedLanguageCodes(languages));
  languages = languages.map((language) => ({
    ...language,
    fallback: language.fallback.filter((target) => target !== language.code && enabled.has(target)),
  }));
  if (checkLanguageRegistry(languages, fallbackDefault)?.code === 'LANGUAGE_FALLBACK_CYCLE') {
    languages = languages.map((language) => ({ ...language, fallback: [] }));
  }
  return { ...buildLanguageRegistry(languages.slice(0, MAX_SITE_LANGUAGES)), defaultLanguage: fallbackDefault };
}

/**
 * Languages tried, in order, after `locale` has no value (ADR-1164 §4): the
 * language's own chain, each target's chain in turn, then the default
 * language. Never contains `locale` itself or a repeat.
 */
export function resolveFallbackChain(registry: LanguageRegistryView, locale: string): string[] {
  const byCode = new Map(registry.languages.map((language) => [language.code, language]));
  const out: string[] = [];
  const seen = new Set<string>([locale]);
  const walk = (code: string) => {
    for (const target of byCode.get(code)?.fallback ?? []) {
      if (seen.has(target)) continue;
      seen.add(target);
      out.push(target);
      walk(target);
    }
  };
  walk(locale);
  if (!seen.has(registry.defaultLanguage)) out.push(registry.defaultLanguage);
  return out;
}

/**
 * Validate a value written to the `locales` key through the generic settings
 * store. Accepts the registry shape and the legacy `{ supported }` shape;
 * returns the value to store (always the registry shape) or the problem.
 */
export function validateLanguageRegistrySetting(
  value: unknown,
  defaultLanguage?: string,
): { ok: true; value: LanguageRegistry } | { ok: false; problem: string } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, problem: 'The locales setting must be an object with a "languages" list.' };
  }
  const record = value as Record<string, unknown>;
  let languages: SiteLanguage[];
  if (Array.isArray(record['languages'])) {
    const parsed = z.array(SiteLanguageSchema).safeParse(record['languages']);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return { ok: false, problem: `languages.${issue?.path.join('.') ?? ''}: ${issue?.message ?? 'invalid'}` };
    }
    languages = parsed.data;
  } else if (Array.isArray(record['supported'])) {
    const codes: string[] = [];
    for (const code of record['supported']) {
      const canonical = canonicalizeLanguageCode(code);
      if (!canonical) return { ok: false, problem: `"${String(code)}" is not a valid BCP-47 language tag.` };
      codes.push(canonical);
    }
    languages = codes.map(defaultSiteLanguage);
  } else {
    return { ok: false, problem: 'The locales setting must contain "languages" (or the legacy "supported" list).' };
  }
  const problem = checkLanguageRegistry(languages, defaultLanguage);
  if (problem) return { ok: false, problem: problem.message };
  return { ok: true, value: buildLanguageRegistry(languages) };
}
