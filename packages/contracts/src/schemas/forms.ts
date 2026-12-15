import { z } from 'zod';

/**
 * Forms (epic #870, ADR-870): definition, public schema and submission
 * envelope, shared by the CMS, Studio and the SDK.
 *
 * A form field is a collection field reduced to what a public form needs: the
 * same `type`, `interface`, `options`, `validation.rules` and
 * `classification`. The CMS builds the submission validator with the item
 * validation code, so there is no second type system to keep in step.
 */

export const FORM_STATUSES = ['draft', 'active', 'closed'] as const;
export type FormStatus = (typeof FORM_STATUSES)[number];

export const FORM_SUBMISSION_STATUSES = ['received', 'processed', 'spam'] as const;
export type FormSubmissionStatus = (typeof FORM_SUBMISSION_STATUSES)[number];

/** Reserved permission collections (the `lumibase_` prefix is closed to user collections). */
export const FORMS_PERMISSION_COLLECTION = 'lumibase_forms';
export const FORM_SUBMISSIONS_PERMISSION_COLLECTION = 'lumibase_form_submissions';

/** Reserved erasure / subject-access scope: every submission of the site. */
export const FORM_SUBMISSIONS_SCOPE = 'forms:submissions';

export const MULTI_CHOICE_INTERFACES = ['select-multiple-checkbox', 'select-multiple-dropdown'] as const;
export const FORM_CHOICE_INTERFACES = ['select-radio', 'select-dropdown', ...MULTI_CHOICE_INTERFACES] as const;

/** Interfaces a form can render, per storage type. */
export const FORM_FIELD_INTERFACES = {
  string: ['input', 'select-radio', 'select-dropdown'],
  text: ['textarea'],
  integer: ['input'],
  decimal: ['input'],
  boolean: ['boolean'],
  date: ['datetime'],
  json: [...MULTI_CHOICE_INTERFACES],
} as const satisfies Record<string, readonly string[]>;
export type FormFieldType = keyof typeof FORM_FIELD_INTERFACES;
export const FORM_FIELD_TYPES = Object.keys(FORM_FIELD_INTERFACES) as [FormFieldType, ...FormFieldType[]];

export const FORM_MAX_FIELDS = 100;
export const FORM_MAX_CHOICES = 500;
/** Longest value accepted for a text answer, whatever the field says. */
export const FORM_TEXT_LIMIT = 10_000;
/** Longest value a `regex` rule is run against (bounds a slow pattern). */
export const FORM_REGEX_INPUT_LIMIT = 1_000;
const FORM_REGEX_MAX_LENGTH = 200;

/**
 * Patterns that can backtrack exponentially: a quantified group that itself
 * contains a quantifier or an alternation, or a back-reference. Conservative on
 * purpose, because the pattern runs against anonymous input.
 */
export function isUnsafeFormPattern(pattern: string): boolean {
  if (pattern.length > FORM_REGEX_MAX_LENGTH) return true;
  if (/\\[1-9]|\\k</.test(pattern)) return true;
  const stack: boolean[] = [];
  let inClass = false;
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (inClass) {
      if (ch === ']') inClass = false;
      continue;
    }
    if (ch === '[') inClass = true;
    else if (ch === '(') stack.push(false);
    else if (ch === '|' || ch === '*' || ch === '+' || ch === '{') {
      if (stack.length > 0) stack[stack.length - 1] = true;
    } else if (ch === ')') {
      const risky = stack.pop() ?? false;
      const next = pattern[i + 1];
      if (risky && (next === '*' || next === '+' || next === '{')) return true;
      if (risky && stack.length > 0) stack[stack.length - 1] = true;
    }
  }
  return false;
}

const FormRuleSchema = z
  .object({
    rule: z.enum(['min', 'max', 'regex', 'email', 'url']),
    options: z.union([z.number(), z.string()]).optional(),
    message: z.string().max(300).optional(),
  })
  .strict()
  .superRefine((r, ctx) => {
    if ((r.rule === 'min' || r.rule === 'max') && (typeof r.options !== 'number' || !Number.isFinite(r.options))) {
      ctx.addIssue({ code: 'custom', path: ['options'], message: `${r.rule} needs a number.` });
    }
    if (r.rule !== 'regex') return;
    if (typeof r.options !== 'string' || r.options.length === 0) {
      ctx.addIssue({ code: 'custom', path: ['options'], message: 'regex needs a pattern.' });
      return;
    }
    try {
      new RegExp(r.options);
    } catch {
      ctx.addIssue({ code: 'custom', path: ['options'], message: 'Invalid regular expression.' });
      return;
    }
    if (isUnsafeFormPattern(r.options)) {
      ctx.addIssue({
        code: 'custom',
        path: ['options'],
        message: 'This pattern can be too slow on public input. Remove nested repetition and back-references.',
      });
    }
  });

const FormChoiceSchema = z.object({ value: z.string().min(1).max(200), text: z.string().min(1).max(300) }).strict();

export const FormFieldSchema = z
  .object({
    name: z
      .string()
      .regex(/^[a-z][a-z0-9_]{0,62}$/, 'Use lowercase letters, digits and underscores, starting with a letter.')
      .refine((n) => n !== 'constructor' && n !== 'prototype', 'This name is reserved.'),
    type: z.enum(FORM_FIELD_TYPES),
    interface: z.string().min(1).max(64),
    label: z.string().trim().min(1).max(300),
    note: z.string().max(1_000).nullable().optional(),
    required: z.boolean().default(false),
    options: z
      .object({
        placeholder: z.string().max(300).optional(),
        choices: z.array(FormChoiceSchema).min(1).max(FORM_MAX_CHOICES).optional(),
        minLength: z.number().int().min(0).max(FORM_TEXT_LIMIT).optional(),
        maxLength: z.number().int().min(1).max(FORM_TEXT_LIMIT).optional(),
      })
      .strict()
      .default({}),
    validation: z.object({ rules: z.array(FormRuleSchema).max(10).default([]) }).strict().default({ rules: [] }),
    classification: z.enum(['none', 'internal', 'pii', 'phi']).default('none'),
  })
  .strict()
  .superRefine((f, ctx) => {
    if (!(FORM_FIELD_INTERFACES[f.type] as readonly string[]).includes(f.interface)) {
      ctx.addIssue({ code: 'custom', path: ['interface'], message: `"${f.interface}" does not work with type "${f.type}" in a form.` });
    }
    const isChoice = (FORM_CHOICE_INTERFACES as readonly string[]).includes(f.interface);
    if (isChoice && !f.options.choices) ctx.addIssue({ code: 'custom', path: ['options', 'choices'], message: 'Add at least one choice.' });
    if (f.options.choices && new Set(f.options.choices.map((c) => c.value)).size !== f.options.choices.length) {
      ctx.addIssue({ code: 'custom', path: ['options', 'choices'], message: 'Choice values must be unique.' });
    }
    if (f.options.minLength !== undefined && f.options.maxLength !== undefined && f.options.minLength > f.options.maxLength) {
      ctx.addIssue({ code: 'custom', path: ['options', 'minLength'], message: 'minLength is larger than maxLength.' });
    }
    for (const [i, r] of f.validation.rules.entries()) {
      const text = f.type === 'string' || f.type === 'text';
      const number = f.type === 'integer' || f.type === 'decimal';
      const fits = r.rule === 'min' || r.rule === 'max' ? text || number : text;
      if (!fits) ctx.addIssue({ code: 'custom', path: ['validation', 'rules', i], message: `Rule "${r.rule}" does not apply to type "${f.type}".` });
    }
  })
  .transform((f) =>
    // An email address identifies a person, whatever the author chose.
    isEmailField(f) && f.classification !== 'phi' ? { ...f, classification: 'pii' as const } : f,
  );
export type FormField = z.output<typeof FormFieldSchema>;

/** Whether the field holds an email address (the subject key for erasure and SAR). */
export function isEmailField(field: { validation?: { rules?: ReadonlyArray<{ rule: string }> } }): boolean {
  return (field.validation?.rules ?? []).some((r) => r.rule === 'email');
}

/** Fields whose values are encrypted at rest and masked by default. */
export function isSensitiveFormField(field: { classification: string }): boolean {
  return field.classification === 'pii' || field.classification === 'phi';
}

const FormFieldsSchema = z
  .array(FormFieldSchema)
  .max(FORM_MAX_FIELDS)
  .superRefine((fields, ctx) => {
    const seen = new Set<string>();
    fields.forEach((f, i) => {
      if (seen.has(f.name)) ctx.addIssue({ code: 'custom', path: [i, 'name'], message: `Duplicate field "${f.name}".` });
      seen.add(f.name);
    });
  });

const httpUrl = z
  .string()
  .max(2_000)
  .url()
  .refine((u) => /^https?:\/\//i.test(u), 'Use an http or https address.');

/** An http(s) URL or a path on the embedding site; never `//host` or another scheme. */
const redirectTarget = z.union([httpUrl, z.string().max(2_000).regex(/^\/(?![/\\])[^\s\\]*$/, 'Use a path that starts with a single "/".')]);

export const FormSettingsSchema = z
  .object({
    successMessage: z.string().max(2_000).nullable().default(null),
    redirectUrl: redirectTarget.nullable().default(null),
    /** Who is told about a new submission. Set by staff only, never by a submission. */
    notifyEmails: z.array(z.string().trim().email().max(254)).max(20).default([]),
    /** What happens to a submission the bot checks catch: keep it as spam, or drop it. */
    spamAction: z.enum(['store', 'drop']).default('store'),
    minFillSeconds: z.number().int().min(0).max(300).default(2),
    retentionDays: z.number().int().min(1).max(3_650).default(365),
    /** Needs a challenge provider on the deployment. */
    requireChallenge: z.boolean().default(false),
    /** When set, a browser submission from any other origin is refused. */
    allowedOrigins: z
      .array(
        z.string().refine((o) => {
          try {
            return new URL(o).origin === o && /^https?:/.test(o);
          } catch {
            return false;
          }
        }, 'Use an origin such as https://example.com, without a path.'),
      )
      .max(50)
      .default([]),
  })
  .strict();
export type FormSettings = z.output<typeof FormSettingsSchema>;

export const FormConsentSchema = z
  .object({ text: z.string().trim().min(1).max(5_000), url: httpUrl.nullable().default(null), required: z.boolean().default(true) })
  .strict();
export type FormConsent = z.output<typeof FormConsentSchema>;

export const FORM_KEY_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;

export const FormCreateSchema = z
  .object({
    key: z.string().regex(FORM_KEY_PATTERN, 'Use lowercase letters, digits and dashes.'),
    name: z.string().trim().min(1).max(200),
    status: z.enum(FORM_STATUSES).default('draft'),
    fields: FormFieldsSchema.default([]),
    consent: FormConsentSchema.nullable().default(null),
    settings: FormSettingsSchema.default(FormSettingsSchema.parse({})),
  })
  .strict();
export type FormCreate = z.output<typeof FormCreateSchema>;

/** Config-as-Code entry, keyed by `key`. Notification recipients stay on the instance. */
export const FormConfigSchema = FormCreateSchema.extend({
  settings: FormSettingsSchema.omit({ notifyEmails: true }).strict(),
});
export type FormConfig = z.output<typeof FormConfigSchema>;

/**
 * What a browser sends. `website` is the honeypot: a hidden input people never
 * fill in. `elapsedMs` is the time from showing the form to sending it.
 */
export const FormSubmissionInputSchema = z
  .object({
    data: z.record(z.string(), z.unknown()),
    consent: z.object({ version: z.number().int().min(1), accepted: z.boolean() }).strict().optional(),
    website: z.string().max(2_000).optional(),
    elapsedMs: z.number().min(0).optional(),
    challengeToken: z.string().min(1).max(4_096).optional(),
    idempotencyKey: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/).optional(),
  })
  .strict();
export type FormSubmissionInput = z.output<typeof FormSubmissionInputSchema>;

export interface PublicFormField {
  name: string;
  type: FormFieldType;
  interface: string;
  label: string;
  note: string | null;
  required: boolean;
  options: FormField['options'];
  rules: FormField['validation']['rules'];
}

/** What an anonymous visitor may know about a form. No recipients, retention or spam settings. */
export interface PublicForm {
  id: string;
  key: string;
  name: string;
  fields: PublicFormField[];
  consent: { version: number; text: string; url: string | null; required: boolean } | null;
  success: { message: string | null; redirectUrl: string | null };
  challenge: { provider: 'turnstile' | 'hcaptcha'; siteKey: string } | null;
}

/** Block collection that places a form in a page (#925). */
export const FORM_BLOCK = 'form_embed';

/** Feed event for a stored submission; a consumer must name the form to receive it. */
export const FORM_SUBMISSION_EVENT = 'form.submission.created';
export const FORM_EVENT_COLLECTION_PREFIX = 'form:';
export const formEventCollection = (formKey: string): string => `${FORM_EVENT_COLLECTION_PREFIX}${formKey}`;
