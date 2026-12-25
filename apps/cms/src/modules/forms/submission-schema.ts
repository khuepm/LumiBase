import { z, type ZodTypeAny } from 'zod';
import {
  FORM_REGEX_INPUT_LIMIT,
  FORM_TEXT_LIMIT,
  MULTI_CHOICE_INTERFACES,
  type FormField,
} from '@lumibase/contracts/schemas';
import type { CompiledField } from '../../services/schema-service';
import { buildFieldSchema, type SchemaContext } from '../../services/validation';

/**
 * Submission validator of a form (#920). Each answer goes through the item
 * validator (`buildFieldSchema`), so types and rules mean the same as on a
 * collection field. On top of it come the bounds anonymous input needs:
 * declared choices only, a length ceiling, and no unknown keys.
 */

const CONTEXT: SchemaContext = { blockTemplates: new Map(), depth: 0 };

function toCompiled(field: FormField): CompiledField {
  return {
    id: field.name,
    name: field.name,
    type: field.type,
    interface: field.interface,
    display: null,
    label: field.label,
    note: field.note ?? null,
    defaultValue: null,
    nullable: !field.required,
    unique: false,
    indexed: false,
    searchable: false,
    length: null,
    precision: null,
    scale: null,
    special: [],
    translations: {},
    options: field.options as Record<string, unknown>,
    displayOptions: {},
    validation: field.validation as unknown as Record<string, unknown>,
    conditions: [],
    required: true, // requiredness is applied here, after blank → undefined
    readonly: false,
    hidden: false,
    encrypted: false,
    classification: field.classification,
    versioned: false,
    rawEnabled: false,
    width: 'full',
    group: null,
    sortOrder: 0,
  };
}

function isCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(value);
}

/** Postgres refuses U+0000 and half a surrogate pair in jsonb, so they are a wrong answer, not a failed insert. */
const UNSTORABLE = /\u0000|\p{Surrogate}/u;

function answerSchema(field: FormField): ZodTypeAny {
  const choices = field.options.choices ? new Set(field.options.choices.map((c) => c.value)) : null;

  if ((MULTI_CHOICE_INTERFACES as readonly string[]).includes(field.interface)) {
    return z
      .array(z.string().refine((v) => choices?.has(v) ?? false, 'Not one of the choices.'))
      .max(choices?.size ?? 0)
      .refine((v) => new Set(v).size === v.length, 'A choice was sent twice.');
  }

  let schema = buildFieldSchema(toCompiled(field), CONTEXT);
  if (field.type === 'string' || field.type === 'text') {
    const limit = field.validation.rules.some((r) => r.rule === 'regex') ? FORM_REGEX_INPUT_LIMIT : FORM_TEXT_LIMIT;
    // The ceiling runs first, so a pattern never sees an oversized value.
    schema = z.string().max(limit).pipe(schema as z.ZodType<string, string>);
  }
  if (field.type === 'decimal') schema = schema.refine((v) => Number.isFinite(v as number), 'Expected a number.');
  if (field.type === 'date') schema = schema.refine((v) => isCalendarDate(String(v)), 'Use a date such as 2026-12-31.');
  if (choices) schema = schema.refine((v) => choices.has(v as string), 'Not one of the choices.');
  return schema.refine((v) => typeof v !== 'string' || !UNSTORABLE.test(v), 'Contains a character that cannot be stored.');
}

/** Surrounding spaces are noise, and a blank answer counts as "not answered". */
function cleanAnswer(value: unknown, field: FormField): unknown {
  if (typeof value === 'string' && value.trim() !== '' && !field.options.choices) return value.trim();
  if (value === null || (typeof value === 'string' && value.trim() === '')) return undefined;
  if (Array.isArray(value) && value.length === 0) return undefined;
  return value;
}

/** Zod schema for the `data` of one submission; unknown keys are refused. */
export function buildSubmissionSchema(form: { fields: readonly FormField[] }): z.ZodType<Record<string, unknown>> {
  const shape: Record<string, ZodTypeAny> = {};
  for (const field of form.fields) {
    const answer = answerSchema(field);
    shape[field.name] = z.preprocess(
      (value) => cleanAnswer(value, field),
      field.required
        ? z.any().superRefine((v, ctx) => {
            if (v === undefined) ctx.addIssue({ code: 'custom', message: 'Required' });
          }).pipe(answer)
        : answer.optional(),
    );
  }
  return z.strictObject(shape) as unknown as z.ZodType<Record<string, unknown>>;
}
