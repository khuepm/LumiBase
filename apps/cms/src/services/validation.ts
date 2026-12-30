import { z, type ZodTypeAny } from 'zod';
import { checkSlug, codePointLength, type SlugPolicy } from '@lumibase/contracts/field';
import {
  SINGLE_CHOICE_INTERFACES,
  TEXT_LENGTH_FIELD_TYPES,
  isEmptyTranslation,
  isLanguageCode,
  isTranslatableField,
  requiredLanguages,
  type ValidationLanguages,
} from '@lumibase/contracts/schemas';
import {
  isZonedDateTimeField,
  normalizeZonedDateTime,
  ZonedDateTimeError,
  type ZonedDateTimeFieldOptions,
} from '@lumibase/contracts/field';
import {
  requiredSkippedFields,
  resolveFormVisibility,
  type FormLayout,
} from '@lumibase/contracts/form-layout';
import { GeoPointSchema, richTextValueSchema } from '@lumibase/contracts/schemas';
import {
  RICHTEXT_FIELD_TYPE,
  RICHTEXT_INTERFACE,
  isRichTextDocument,
  readRichTextFieldOptions,
  sanitizeRichTextDocument,
} from '@lumibase/contracts/richtext';
import type { CompiledField } from './schema-service';
import {
  BLOCK_ID_PATTERN,
  BLOCK_KEYS,
  MAX_BLOCK_DEPTH,
  MAX_BLOCKS_PER_FIELD,
  isBlocksField,
  newBlockId,
  readBlocksOptions,
  type BlockTemplateMap,
} from './blocks';

/**
 * Validation pipeline. Walks the compiled field manifest and builds a Zod
 * schema, then runs the payload through it. JSONata-like rules from
 * `field.validation.rules` are translated into refinements.
 *
 * Phase B keeps it minimal: type-aware base + required/min/max/regex/choices.
 * JSONata expression evaluation lands in Phase B.2 once `jsonata` is wired.
 */

export interface ValidationIssue {
  /** Dotted path, e.g. `sections.2.data.title`. */
  field: string;
  code: string;
  message: string;
  /** Path segments (array indices stay numbers) — precise for nested blocks. */
  path?: Array<string | number>;
  /** Language the issue is about, for a translatable field (#1164). */
  locale?: string;
}

export interface ValidateItemOptions {
  partial?: boolean;
  /**
   * Block templates reachable from these fields (see `resolveBlockTemplates`).
   * A `blocks` field whose template is absent here rejects that block — the
   * validator fails closed rather than accepting unchecked data.
   */
  blockTemplates?: BlockTemplateMap;
  /** Current `blocks` nesting depth (internal; 0 at the item level). */
  depth?: number;
  /**
   * Collection form layout (#750). A field hidden by a layout condition
   * skips the required check only when it (or an ancestor node) sets
   * `skipRequiredWhenHidden: true`; type and rule checks still run on any
   * value it carries.
   */
  layout?: FormLayout | null;
  /**
   * The full record conditions are evaluated against. On a PATCH this is the
   * stored item merged with the patch; defaults to `data`.
   */
  context?: Record<string, unknown>;
  /** Stored item data before this write (updates only) — enables `allowClear: false` (#751). */
  current?: Record<string, unknown> | null;
  /**
   * The site's languages (#1164). With them a translatable field refuses a
   * language that is not in the registry and `required` is checked per
   * language. Without them only the shape of the map is checked.
   */
  languages?: ValidationLanguages;
}

export interface SchemaContext {
  blockTemplates: BlockTemplateMap;
  depth: number;
  languages?: ValidationLanguages;
}

interface RuleObject {
  rule: string;
  options?: unknown;
  message?: string;
}

const TYPE_BASE: Record<string, () => ZodTypeAny> = {
  string: () => z.string(),
  text: () => z.string(),
  hash: () => z.string(),
  csv: () => z.string(),
  uuid: () => z.string().uuid(),
  integer: () => z.number().int(),
  bigInteger: () => z.number(),
  decimal: () => z.number(),
  boolean: () => z.boolean(),
  json: () => z.unknown(),
  date: () => z.string(),
  datetime: () => z.string(),
  time: () => z.string(),
  timestamp: () => z.string(),
  // `{ lat, lng }`, finite and in range (#746).
  geopoint: () => GeoPointSchema,
};

/**
 * Timezone-aware datetime (#747): accepts `{ instant, tz }`, `{ local, tz }`
 * or an ISO string and normalizes it to `{ instant, tz, offset }`. The
 * string/number rules (`min`, `regex`, …) do not apply to this shape.
 */
function buildZonedFieldSchema(field: CompiledField, skipRequired = false): ZodTypeAny {
  const required = field.required && !skipRequired;
  const options = field.options as ZonedDateTimeFieldOptions;
  const core = z.unknown().transform((value, ctx) => {
    if (value === null || value === undefined) {
      if (required) {
        ctx.addIssue({ code: 'custom', message: 'Required' });
        return z.NEVER;
      }
      return null;
    }
    try {
      return normalizeZonedDateTime(value, options);
    } catch (err) {
      if (err instanceof ZonedDateTimeError) {
        ctx.addIssue({ code: 'custom', message: `${err.code}: ${err.message}` });
        return z.NEVER;
      }
      throw err;
    }
  });
  return required ? core : core.optional();
}

/**
 * `richtext` field (#695 / #700): a portable document, validated with
 * limits, checked against the field's options (allowed blocks, marks,
 * heading levels, references, length) and stored sanitised. `null` clears
 * the field; a required field needs at least one block.
 */
function buildRichTextSchema(field: CompiledField, skipRequired = false): ZodTypeAny {
  const required = field.required && !skipRequired;
  const value = richTextValueSchema(readRichTextFieldOptions(field.options));
  const core = z.unknown().transform((input, ctx) => {
    if (input === null || input === undefined) {
      if (required) {
        ctx.addIssue({ code: 'custom', message: 'Required' });
        return z.NEVER;
      }
      return null;
    }
    const parsed = value.safeParse(input);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        const params = (issue as { params?: Record<string, unknown> }).params;
        ctx.addIssue({ code: 'custom', path: issue.path.filter((p): p is string | number => typeof p !== 'symbol'), message: issue.message, ...(params ? { params } : {}) });
      }
      return z.NEVER;
    }
    if (required && parsed.data.content.length === 0) {
      ctx.addIssue({ code: 'custom', message: 'Required' });
      return z.NEVER;
    }
    return parsed.data;
  });
  return required ? core : core.optional();
}

/**
 * A `json` field using the `richtext` interface (content migrated before the
 * field type existed, #728): values that are documents — or locale maps of
 * documents — are stored sanitised; anything else keeps `json` semantics.
 */
function sanitizeLegacyRichText(value: unknown): unknown {
  if (isRichTextDocument(value)) return sanitizeRichTextDocument(value).doc;
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length > 0 && entries.every(([, v]) => isRichTextDocument(v))) {
      return Object.fromEntries(entries.map(([k, v]) => [k, sanitizeRichTextDocument(v as Parameters<typeof sanitizeRichTextDocument>[0]).doc]));
    }
  }
  return value;
}

/**
 * A translatable field stores one value per language (ADR-1164 §2): the
 * field's own type, rules and options describe ONE language, and the stored
 * value is an object of those keyed by language code. A language may be
 * absent or `null`.
 *
 * With the site's languages (`ctx.languages`) a key outside the registry is
 * refused, and `required` asks for a non-empty value in the default language,
 * or in every enabled language when `options.translatableRequired` is `all`.
 * Without them `required` asks for the map itself. Every issue names its
 * language in `params.locale`.
 */
function buildTranslatableSchema(field: CompiledField, ctx: SchemaContext, skipRequired: boolean): ZodTypeAny {
  const oneLanguage = buildFieldSchema({ ...field, translatable: false, required: false }, ctx, true);
  const name = field.name;
  const required = field.required && !skipRequired;
  const languages = ctx.languages;
  const mustHave = required && languages ? requiredLanguages(field.options, languages) : [];
  const known = languages ? new Set(languages.known) : null;
  const map = z.unknown().transform((value, zctx) => {
    const missing = (language: string) =>
      zctx.addIssue({
        code: 'custom',
        path: [language],
        params: { code: 'required', locale: language },
        message: `Field "${name}" is required in ${language}.`,
      });
    if (value === null || value === undefined) {
      if (required && mustHave.length > 0) mustHave.forEach(missing);
      else if (required) {
        zctx.addIssue({ code: 'custom', params: { code: 'invalid_type' }, message: `Field "${name}" is required.` });
      }
      return value;
    }
    if (typeof value !== 'object' || Array.isArray(value)) {
      zctx.addIssue({
        code: 'custom',
        params: { code: 'translatable_map_expected' },
        message: `Field "${name}" is translatable: send an object keyed by language code, for example { "en": "…" }.`,
      });
      return value;
    }
    const out: Record<string, unknown> = {};
    for (const [language, raw] of Object.entries(value as Record<string, unknown>)) {
      if (!isLanguageCode(language)) {
        zctx.addIssue({
          code: 'custom',
          path: [language],
          params: { code: 'invalid_language_code' },
          message: `"${language}" is not a language code (field "${name}").`,
        });
        continue;
      }
      if (known && !known.has(language)) {
        // An empty value for an unknown language is dropped, not refused: a
        // language removed from the registry leaves such keys behind.
        if (isEmptyTranslation(raw)) continue;
        zctx.addIssue({
          code: 'custom',
          path: [language],
          params: { code: 'locale_not_supported', locale: language },
          message: `"${language}" is not a language of this site (field "${name}").`,
        });
        continue;
      }
      const parsed = oneLanguage.safeParse(raw);
      if (parsed.success) {
        out[language] = parsed.data === undefined ? null : parsed.data;
        continue;
      }
      for (const issue of parsed.error.issues) {
        const params = (issue as { params?: { code?: unknown } }).params;
        zctx.addIssue({
          code: 'custom',
          path: [language, ...issue.path.filter((seg): seg is string | number => typeof seg !== 'symbol')],
          params: { code: typeof params?.code === 'string' ? params.code : issue.code, locale: language },
          message: issue.message,
        });
      }
    }
    for (const language of mustHave) {
      if (isEmptyTranslation(out[language])) missing(language);
    }
    return out;
  });
  // Without `.optional()` an absent key is an error even for an optional field.
  return required ? map : map.optional();
}

/** Zod schema of one field; also builds the form submission validator (#920). */
export function buildFieldSchema(field: CompiledField, ctx: SchemaContext, skipRequired = false): ZodTypeAny {
  if (isTranslatableField(field)) return buildTranslatableSchema(field, ctx, skipRequired);
  // A field hidden by a layout condition with skipRequiredWhenHidden (#750)
  // validates as optional; blocks (#748) and zoned datetimes (#747) honour it too.
  if (isBlocksField(field)) return buildBlocksSchema(skipRequired ? { ...field, required: false } : field, ctx);
  if (isZonedDateTimeField(field)) return buildZonedFieldSchema(field, skipRequired);
  if (field.type === RICHTEXT_FIELD_TYPE) return buildRichTextSchema(field, skipRequired);
  let schema = (TYPE_BASE[field.type] ?? (() => z.unknown()))();

  const rules = (field.validation?.rules as RuleObject[] | undefined) ?? [];

  for (const rule of rules) {
    schema = applyRule(schema, rule);
  }

  schema = applyOptionParity(schema, field);
  if (field.type === 'json' && field.interface === RICHTEXT_INTERFACE) schema = schema.transform(sanitizeLegacyRichText);

  if (!field.required || skipRequired) schema = schema.nullable().optional();
  return schema;
}

const isEmptyValue = (v: unknown) => v === null || v === undefined || v === '';

/**
 * #751 — `options.minLength` / `options.maxLength` (Unicode code points, not
 * UTF-16 units) and `options.slug` (charset policy) on string/text fields.
 * An empty string counts as "no value" for `minLength` (use `required` to
 * forbid it). Fields without these options keep their previous behaviour.
 */
function applyOptionParity(schema: ZodTypeAny, field: CompiledField): ZodTypeAny {
  if (!(TEXT_LENGTH_FIELD_TYPES as readonly string[]).includes(field.type)) return schema;
  const opts = (field.options ?? {}) as Record<string, unknown>;
  const minLength = typeof opts.minLength === 'number' ? opts.minLength : undefined;
  const maxLength = typeof opts.maxLength === 'number' ? opts.maxLength : undefined;
  const slug = opts.slug && typeof opts.slug === 'object' ? (opts.slug as SlugPolicy) : undefined;
  if (minLength === undefined && maxLength === undefined && !slug) return schema;
  const name = field.name;
  return schema.superRefine((value: unknown, ctx) => {
    if (typeof value !== 'string') return;
    const len = codePointLength(value);
    if (maxLength !== undefined && len > maxLength) {
      ctx.addIssue({
        code: 'custom',
        params: { code: 'too_long' },
        message: `Field "${name}" must be at most ${maxLength} characters (Unicode code points); received ${len}.`,
      });
    }
    if (minLength !== undefined && value !== '' && len < minLength) {
      ctx.addIssue({
        code: 'custom',
        params: { code: 'too_short' },
        message: `Field "${name}" must be at least ${minLength} characters (Unicode code points); received ${len}.`,
      });
    }
    if (slug && value !== '') {
      const reason = checkSlug(value, slug);
      if (reason) {
        ctx.addIssue({
          code: 'custom',
          params: { code: 'invalid_slug' },
          message: `Field "${name}" ${reason} (slug charset "${slug.charset}").`,
        });
      }
    }
  });
}

/**
 * #751 — `options.allowClear === false` on a single-choice field: once the
 * stored value is set, a write may change it but not clear it (null / "").
 * Creation and still-empty items are unaffected. Independent of `required`
 * (which already rejects null on every write).
 */
function nonClearableIssues(
  compiledFields: CompiledField[],
  data: Record<string, unknown>,
  current: Record<string, unknown>,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  for (const f of compiledFields) {
    if (!(SINGLE_CHOICE_INTERFACES as readonly string[]).includes(f.interface)) continue;
    if ((f.options as Record<string, unknown> | undefined)?.allowClear !== false) continue;
    if (!Object.prototype.hasOwnProperty.call(data, f.name)) continue;
    if (!isEmptyValue(data[f.name]) || isEmptyValue(current[f.name])) continue;
    issues.push({
      field: f.name,
      code: 'not_clearable',
      message: `Field "${f.name}" cannot be cleared once set (allowClear: false); choose another value instead.`,
    });
  }
  return issues;
}

function applyRule(schema: ZodTypeAny, rule: RuleObject): ZodTypeAny {
  const message = rule.message;
  switch (rule.rule) {
    case 'min':
      if (schema instanceof z.ZodString) return schema.min(rule.options as number, { message });
      if (schema instanceof z.ZodNumber) return schema.min(rule.options as number, { message });
      return schema;
    case 'max':
      if (schema instanceof z.ZodString) return schema.max(rule.options as number, { message });
      if (schema instanceof z.ZodNumber) return schema.max(rule.options as number, { message });
      return schema;
    case 'regex':
      if (schema instanceof z.ZodString)
        return schema.regex(new RegExp(rule.options as string), { message });
      return schema;
    case 'choices': {
      const choices = rule.options as string[];
      if (!Array.isArray(choices) || choices.length === 0) return schema;
      const set = new Set(choices);
      return schema.refine((v: unknown) => set.has(v as string), {
        message: message ?? `Must be one of ${choices.join(', ')}`,
      });
    }
    case 'email':
      if (schema instanceof z.ZodString) return schema.email({ message });
      return schema;
    case 'url':
      if (schema instanceof z.ZodString) return schema.url({ message });
      return schema;
    default:
      return schema;
  }
}


export function validateItem(
  compiledFields: CompiledField[],
  data: Record<string, unknown>,
  options: ValidateItemOptions = {},
): { ok: true; data: Record<string, unknown> } | { ok: false; issues: ValidationIssue[] } {
  const skipped = options.layout
    ? requiredSkippedFields(resolveFormVisibility(options.layout, options.context ?? data))
    : new Set<string>();
  const ctx: SchemaContext = {
    blockTemplates: options.blockTemplates ?? new Map(),
    depth: options.depth ?? 0,
    languages: options.languages,
  };
  const shape: Record<string, ZodTypeAny> = {};
  for (const f of compiledFields) {
    if (options.partial && data[f.name] === undefined) continue;
    shape[f.name] = buildFieldSchema(f, ctx, skipped.has(f.name));
  }
  const schema = z.looseObject(shape);
  const result = schema.safeParse(data);
  const clearIssues = options.current ? nonClearableIssues(compiledFields, data, options.current) : [];
  if (result.success && clearIssues.length === 0) return { ok: true, data: result.data };

  const zodIssues: ValidationIssue[] = result.success
    ? []
    : result.error.issues.map((i) => {
        const path = i.path.filter((p): p is string | number => typeof p !== 'symbol');
        // Block (#748) and option-parity (#751) issues are raised as `custom`
        // with the semantic code in params.
        const params = (i as { params?: { code?: unknown; locale?: unknown } }).params;
        const code = typeof params?.code === 'string' ? params.code : i.code;
        const locale = typeof params?.locale === 'string' ? params.locale : undefined;
        return { field: path.join('.'), code, message: i.message, path, ...(locale ? { locale } : {}) };
      });
  return { ok: false, issues: [...zodIssues, ...clearIssues] };
}

// ---------------------------------------------------------------------------
// Dynamic zones (#748): `blocks` fields
// ---------------------------------------------------------------------------

type IssueSink = (path: Array<string | number>, message: string, code?: string, locale?: string) => void;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Zod schema for one `blocks` field. `null` normalises to `[]` (Strapi #26816
 * class: a null zone must never crash a reader); a missing optional value
 * stays missing. Each block is checked against its template's compiled fields
 * through `validateItem` itself, so nested `blocks` fields recurse — bounded
 * by `MAX_BLOCK_DEPTH`. Every issue carries the exact path
 * (`[index, 'data', field, …]`) relative to the field. Blocks without an id
 * get a fresh nanoid; the output is the canonical `{ id, type, data }` list.
 */
function buildBlocksSchema(field: CompiledField, ctx: SchemaContext): ZodTypeAny {
  const opts = readBlocksOptions(field.options);
  const allowed = new Set(opts.allowedBlocks);
  // A required zone needs at least one block — an empty list is "nothing".
  const min = field.required ? Math.max(opts.min ?? 0, 1) : opts.min;

  const inner = z.unknown().transform((value, zctx) => {
    let failed = false;
    const sink: IssueSink = (path, message, code = 'custom', locale) => {
      failed = true;
      zctx.addIssue({ code: 'custom', message, path, params: locale ? { code, locale } : { code } });
    };
    if (value === undefined) {
      sink([], 'Required', 'invalid_type');
      return z.NEVER;
    }
    if (!Array.isArray(value)) {
      sink([], 'Expected an array of blocks', 'invalid_type');
      return z.NEVER;
    }
    if (value.length > MAX_BLOCKS_PER_FIELD) {
      sink([], `At most ${MAX_BLOCKS_PER_FIELD} blocks are allowed in one field`, 'too_big');
      return z.NEVER;
    }
    if (value.length > 0 && ctx.depth >= MAX_BLOCK_DEPTH) {
      sink([], `Blocks may be nested at most ${MAX_BLOCK_DEPTH} levels deep`, 'too_big');
      return z.NEVER;
    }
    if (min !== undefined && value.length < min) {
      sink([], `Expected at least ${min} block${min === 1 ? '' : 's'}`, 'too_small');
    }
    if (opts.max !== undefined && value.length > opts.max) {
      sink([], `Expected at most ${opts.max} block${opts.max === 1 ? '' : 's'}`, 'too_big');
    }

    const seenIds = new Set<string>();
    const out: Array<{ id: string; type: string; data: Record<string, unknown> }> = [];
    value.forEach((raw, index) => {
      const block = validateBlock(raw, index, allowed, ctx, seenIds, sink);
      if (block) out.push(block);
    });
    return failed ? z.NEVER : out;
  });

  const schema = z.preprocess((v) => (v === null ? [] : v), inner);
  return field.required ? schema : schema.optional();
}

function validateBlock(
  raw: unknown,
  index: number,
  allowed: ReadonlySet<string>,
  ctx: SchemaContext,
  seenIds: Set<string>,
  sink: IssueSink,
): { id: string; type: string; data: Record<string, unknown> } | null {
  if (!isPlainObject(raw)) {
    sink([index], 'Block must be an object with `type` and `data`', 'invalid_type');
    return null;
  }
  let ok = true;
  const fail: IssueSink = (path, message, code, locale) => {
    ok = false;
    sink([index, ...path], message, code, locale);
  };

  for (const key of Object.keys(raw)) {
    if (!BLOCK_KEYS.has(key)) fail([key], `Unknown block property "${key}"`, 'unrecognized_keys');
  }

  // id — server-assigned nanoid when absent; stable across edits otherwise.
  let id: string;
  if (raw.id === undefined || raw.id === null) {
    id = newBlockId();
  } else if (typeof raw.id !== 'string' || !BLOCK_ID_PATTERN.test(raw.id)) {
    fail(['id'], 'Block id must be 1–64 URL-safe characters', 'invalid_format');
    id = '';
  } else {
    id = raw.id;
  }
  if (id) {
    if (seenIds.has(id)) fail(['id'], `Duplicate block id "${id}"`, 'custom');
    seenIds.add(id);
  }

  // type — must be allowed here AND resolve to an existing template.
  const type = raw.type;
  if (typeof type !== 'string' || type.length === 0) {
    fail(['type'], 'Block type is required', 'invalid_type');
    return null;
  }
  if (!allowed.has(type)) {
    const list = [...allowed].join(', ') || 'none';
    fail(['type'], `Block type "${type}" is not allowed here (allowed: ${list})`, 'invalid_value');
    return null;
  }
  const templateFields = ctx.blockTemplates.get(type);
  if (!templateFields) {
    fail(['type'], `Block template "${type}" does not exist`, 'invalid_value');
    return null;
  }

  // data — null/missing is an empty block, never a crash.
  const rawData = raw.data === undefined || raw.data === null ? {} : raw.data;
  if (!isPlainObject(rawData)) {
    fail(['data'], 'Block data must be an object', 'invalid_type');
    return null;
  }

  const known = new Map(templateFields.map((f) => [f.name, f]));
  for (const [key, v] of Object.entries(rawData)) {
    const f = known.get(key);
    if (!f) {
      fail(['data', key], `Unknown field "${key}" for block type "${type}"`, 'unrecognized_keys');
      continue;
    }
    // Field-level encryption is applied to top-level item fields only; a
    // value inside a block would be stored in clear. Fail closed.
    if ((f.encrypted || f.classification === 'pii' || f.classification === 'phi') && v !== null && v !== undefined) {
      fail(['data', key], 'Encrypted or pii/phi fields are not supported inside blocks', 'custom');
    }
  }

  const nested = validateItem(templateFields, rawData, {
    blockTemplates: ctx.blockTemplates,
    depth: ctx.depth + 1,
    languages: ctx.languages,
  });
  if (!nested.ok) {
    for (const issue of nested.issues) {
      fail(['data', ...(issue.path ?? issue.field.split('.'))], issue.message, issue.code, issue.locale);
    }
    return null;
  }
  return ok ? { id, type, data: nested.data } : null;
}
