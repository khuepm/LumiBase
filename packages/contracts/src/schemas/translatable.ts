/**
 * The `translatable` field flag (ADR-1164 §2).
 *
 * A translatable field stores one value per language inside the item:
 * `data[field][languageCode]`. The field's `type` describes the value of ONE
 * language; the stored value is a map of that type.
 *
 * `isTranslatableField` is the one place that answers "does this field hold a
 * per-language map?". CMS, Studio, SDK typegen and the CLI all ask it; nothing
 * else compares the interface id.
 */

// From the dependency-free module, so `@lumibase/contracts/field` can re-export
// this file without pulling the Zod schemas into a client bundle.
import { isLanguageCode } from '../field/language-code';

/** Interface that renders a translatable string. Fields using it predate the flag. */
export const TRANSLATABLE_TEXT_INTERFACE = 'translatable-text';

/** Storage types whose value carries language, so the flag is allowed on them. */
export const TRANSLATABLE_FIELD_TYPES = ['string', 'text', 'richtext', 'json', 'file'] as const;
export type TranslatableFieldType = (typeof TRANSLATABLE_FIELD_TYPES)[number];

/** Interfaces that edit a relation. A relation is never translatable. */
const RELATION_INTERFACE_PATTERN = /(^|-)(m2o|o2m|m2m|m2a)($|-)|relation|^translations$/;

export interface TranslatableFieldLike {
  translatable?: boolean | null;
}

/** True when the field stores a per-language map. */
export function isTranslatableField(field: TranslatableFieldLike | null | undefined): boolean {
  return field?.translatable === true;
}

/**
 * The flag a field definition ends up with when it is written. A field that
 * uses the `translatable-text` interface stores a map by construction, so it
 * is translatable even when an older client or manifest does not send the flag.
 */
export function resolveTranslatableFlag(field: {
  translatable?: boolean | null;
  interface?: string | null;
}): boolean {
  if (field.interface === TRANSLATABLE_TEXT_INTERFACE) return true;
  return field.translatable === true;
}

export type TranslatableRefusalCode =
  | 'TRANSLATABLE_TYPE_UNSUPPORTED'
  | 'TRANSLATABLE_RELATION'
  | 'TRANSLATABLE_ENCRYPTED'
  | 'TRANSLATABLE_PRIMARY_KEY';

export interface TranslatableRefusal {
  code: TranslatableRefusalCode;
  message: string;
}

export interface TranslatableCandidate {
  name?: string;
  type: string;
  interface?: string | null;
  encrypted?: boolean | null;
  classification?: string | null;
  /** True for the collection's primary key or a system field. */
  system?: boolean;
}

/**
 * Whether the flag may be set on this field. Returns `null` when it may, or
 * the reason it may not. The same check runs on the server (authoritative)
 * and in Studio (to grey out fields in the wizard).
 */
export function translatableRefusal(field: TranslatableCandidate): TranslatableRefusal | null {
  const label = field.name ? `Field "${field.name}"` : 'This field';
  if (field.system) {
    return { code: 'TRANSLATABLE_PRIMARY_KEY', message: `${label} is a system field and cannot be translatable.` };
  }
  if (field.encrypted || field.classification === 'pii' || field.classification === 'phi') {
    return {
      code: 'TRANSLATABLE_ENCRYPTED',
      message: `${label} is encrypted or classified pii/phi and cannot be translatable.`,
    };
  }
  if (field.interface && field.interface !== TRANSLATABLE_TEXT_INTERFACE && RELATION_INTERFACE_PATTERN.test(field.interface)) {
    return {
      code: 'TRANSLATABLE_RELATION',
      message: `${label} is a relation. Relations are not translatable; use a translatable file field or separate items.`,
    };
  }
  if (!(TRANSLATABLE_FIELD_TYPES as readonly string[]).includes(field.type)) {
    return {
      code: 'TRANSLATABLE_TYPE_UNSUPPORTED',
      message: `${label} has type "${field.type}". Only ${TRANSLATABLE_FIELD_TYPES.join(', ')} fields can be translatable.`,
    };
  }
  return null;
}

export function canBeTranslatable(field: TranslatableCandidate): boolean {
  return translatableRefusal(field) === null;
}

export type TranslatableRequiredMode = 'default' | 'all';

/** The languages a write is checked against: taken from the site's registry. */
export interface ValidationLanguages {
  defaultLanguage: string;
  /** Enabled languages, in registry order. */
  enabled: readonly string[];
  /** Every language of the registry, enabled or not. A write may use any of them. */
  known: readonly string[];
}

/** `options.translatableRequired` of a field, defaulting to `default`. */
export function translatableRequiredMode(options: unknown): TranslatableRequiredMode {
  return (options as { translatableRequired?: unknown } | null | undefined)?.translatableRequired === 'all' ? 'all' : 'default';
}

/** The languages a required translatable field must be filled in. */
export function requiredLanguages(options: unknown, languages: ValidationLanguages): string[] {
  return translatableRequiredMode(options) === 'all'
    ? [...new Set([languages.defaultLanguage, ...languages.enabled])]
    : [languages.defaultLanguage];
}

/** A plain object whose keys are all language codes: the stored shape of a translatable value. */
export function isLocaleMap(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  return Object.keys(value).every((key) => isLanguageCode(key));
}

/**
 * An empty translation (ADR-1164 §4): missing, `null`, a blank string, an
 * empty array or object, or a rich-text document with no text.
 */
export function isEmptyTranslation(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === 'string') return value.trim().length === 0;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record);
    if (keys.length === 0) return true;
    if (record.type === 'doc') return !hasRichText(record);
  }
  return false;
}

function hasRichText(node: unknown): boolean {
  if (typeof node !== 'object' || node === null) return false;
  const record = node as Record<string, unknown>;
  if (typeof record.text === 'string' && record.text.trim().length > 0) return true;
  // A node with no text of its own still counts when it is content: an image, an embed.
  if (typeof record.type === 'string' && !Array.isArray(record.content) && record.type !== 'doc' && record.type !== 'paragraph' && record.type !== 'text' && record.type !== 'hardBreak') {
    return true;
  }
  return Array.isArray(record.content) && record.content.some(hasRichText);
}

/**
 * The value of a translatable field for a reader (ADR-1164 §4): the first
 * non-empty value along `chain` (requested language first, then its
 * fallbacks). `locale` is the language the value came from, or `null` when no
 * language of the chain has one. A value that is not a language map (saved
 * before the field was translatable) is returned as it is.
 */
export function pickTranslation(value: unknown, chain: readonly string[]): { value: unknown; locale: string | null } {
  if (value === null || value === undefined) return { value: null, locale: null };
  if (!isLocaleMap(value)) return { value, locale: null };
  for (const language of chain) {
    const candidate = value[language];
    if (!isEmptyTranslation(candidate)) return { value: candidate, locale: language };
  }
  return { value: null, locale: null };
}
