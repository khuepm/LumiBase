import { and, asc, desc, eq, sql } from 'drizzle-orm';
import { formConsentVersions, formDefinitions, formSubmissions, type Database } from '@lumibase/database';
import {
  FormCreateSchema,
  FormFieldSchema,
  FormSettingsSchema,
  isSensitiveFormField,
  type FormConfig,
  type FormConsent,
  type FormCreate,
  type FormField,
  type FormSettings,
  type FormStatus,
} from '@lumibase/contracts/schemas';
import type { z } from 'zod';
import { patchSchema } from '../../utils/patch-schema';
import { isUniqueViolation } from '../members/errors';
import { FormError } from './errors';

/**
 * Form definitions (#920). Every query is scoped by `site_id`. A consent text
 * is never edited in place: changing it adds a version, so a stored submission
 * keeps naming the text its sender saw.
 */

type FormRow = typeof formDefinitions.$inferSelect;
type ConsentRow = typeof formConsentVersions.$inferSelect;
type TxDatabase = Database & { transaction?: <R>(fn: (tx: Database) => Promise<R>) => Promise<R> };

export interface FormDefinition {
  id: string;
  key: string;
  name: string;
  status: FormStatus;
  fields: FormField[];
  consent: (FormConsent & { id: string; version: number }) | null;
  settings: FormSettings;
  createdAt: string;
  updatedAt: string;
}

/** PATCH body: only what the caller sent; `settings` is merged key by key. */
export const FormPatchSchema = patchSchema(
  FormCreateSchema.extend({ settings: patchSchema(FormSettingsSchema) }),
);
export type FormPatch = z.output<typeof FormPatchSchema>;

/** What the deployment offers, checked when a form is opened to the public. */
export interface FormCapabilities {
  encryption: boolean;
  challenge: boolean;
}

export function assertPublishable(form: Pick<FormDefinition, 'status' | 'fields' | 'settings'>, caps: FormCapabilities): void {
  if (form.status !== 'active') return;
  if (form.fields.length === 0) throw new FormError('FORM_EMPTY', 422, 'Add at least one field before opening the form.');
  if (!caps.encryption && form.fields.some(isSensitiveFormField)) {
    throw new FormError('ENCRYPTION_UNAVAILABLE', 422, 'This form collects personal data, and no encryption key is configured on this deployment.');
  }
  if (form.settings.requireChallenge && !caps.challenge) {
    throw new FormError('CHALLENGE_NOT_CONFIGURED', 422, 'This form needs a challenge, and no challenge provider is configured on this deployment.');
  }
}

function view(row: FormRow, consent: ConsentRow | null): FormDefinition {
  return {
    id: row.id,
    key: row.key,
    name: row.name,
    status: row.status as FormStatus,
    fields: FormFieldSchema.array().parse(row.fields),
    consent: consent ? { id: consent.id, version: consent.version, text: consent.text, url: consent.url, required: consent.required } : null,
    settings: FormSettingsSchema.parse(row.settings),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

const sameConsent = (a: FormConsent, b: FormConsent) => a.text === b.text && a.url === b.url && a.required === b.required;

export class FormService {
  constructor(private readonly deps: { db: Database; siteId: string; userId?: string | null; capabilities: FormCapabilities }) {}

  private async inTransaction<R>(fn: (db: Database) => Promise<R>): Promise<R> {
    const db = this.deps.db as TxDatabase;
    return typeof db.transaction === 'function' ? db.transaction(fn) : fn(db);
  }

  private select(db: Database = this.deps.db) {
    return db
      .select({ form: formDefinitions, consent: formConsentVersions })
      .from(formDefinitions)
      .leftJoin(
        formConsentVersions,
        and(eq(formConsentVersions.id, formDefinitions.consentVersionId), eq(formConsentVersions.siteId, formDefinitions.siteId)),
      )
      .$dynamic();
  }

  async list(): Promise<FormDefinition[]> {
    const rows = await this.select().where(eq(formDefinitions.siteId, this.deps.siteId)).orderBy(asc(formDefinitions.name), asc(formDefinitions.id));
    return rows.map((r) => view(r.form, r.consent));
  }

  /** Submission totals per form and status, for the list. */
  async counts(): Promise<Record<string, Record<string, number>>> {
    const rows = await this.deps.db
      .select({ formId: formSubmissions.formId, status: formSubmissions.status, n: sql<number>`count(*)::int` })
      .from(formSubmissions)
      .where(eq(formSubmissions.siteId, this.deps.siteId))
      .groupBy(formSubmissions.formId, formSubmissions.status);
    const out: Record<string, Record<string, number>> = {};
    for (const r of rows) (out[r.formId] ??= {})[r.status] = Number(r.n);
    return out;
  }

  async find(id: string): Promise<FormDefinition | null> {
    const [row] = await this.select().where(and(eq(formDefinitions.siteId, this.deps.siteId), eq(formDefinitions.id, id))).limit(1);
    return row ? view(row.form, row.consent) : null;
  }

  /** By id, else by key: a key is the same on every environment, an id is not. */
  async resolve(ref: string): Promise<FormDefinition | null> {
    if (ref.includes('\u0000')) return null; // `%00` in a URL; Postgres would refuse the query
    const byId = await this.find(ref);
    if (byId) return byId;
    const [row] = await this.select().where(and(eq(formDefinitions.siteId, this.deps.siteId), eq(formDefinitions.key, ref))).limit(1);
    return row ? view(row.form, row.consent) : null;
  }

  async get(id: string): Promise<FormDefinition> {
    const form = await this.find(id);
    if (!form) throw new FormError('NOT_FOUND', 404, 'Form not found.');
    return form;
  }

  async create(input: FormCreate): Promise<FormDefinition> {
    assertPublishable(input, this.deps.capabilities);
    try {
      const id = await this.inTransaction(async (db) => {
        const [row] = await db
          .insert(formDefinitions)
          .values({
            siteId: this.deps.siteId,
            key: input.key,
            name: input.name,
            status: input.status,
            fields: input.fields,
            settings: input.settings,
            createdBy: this.deps.userId ?? null,
          })
          .returning({ id: formDefinitions.id });
        if (input.consent) await this.addConsent(db, row!.id, input.consent);
        return row!.id;
      });
      return await this.get(id);
    } catch (err) {
      if (isUniqueViolation(err)) throw new FormError('KEY_TAKEN', 409, `A form with the key "${input.key}" already exists.`);
      throw err;
    }
  }

  /** With `expectedUpdatedAt`, only while the form is still the one the caller read. */
  async update(id: string, patch: FormPatch, opts: { expectedUpdatedAt?: string } = {}): Promise<FormDefinition> {
    try {
      await this.inTransaction(async (db) => {
        // The row lock serialises edits, so consent versions stay gapless.
        const [locked] = await db
          .select({ id: formDefinitions.id })
          .from(formDefinitions)
          .where(and(eq(formDefinitions.siteId, this.deps.siteId), eq(formDefinitions.id, id)))
          .for('update');
        if (!locked) throw new FormError('NOT_FOUND', 404, 'Form not found.');
        const [row] = await this.select(db).where(and(eq(formDefinitions.siteId, this.deps.siteId), eq(formDefinitions.id, id))).limit(1);
        const current = view(row!.form, row!.consent);
        if (opts.expectedUpdatedAt !== undefined && Date.parse(opts.expectedUpdatedAt) !== Date.parse(current.updatedAt)) {
          throw new FormError('FORM_CHANGED', 409, 'The form was changed in the meantime. Read it again and repeat the change.');
        }
        const next = { ...current, ...patch, settings: { ...current.settings, ...(patch.settings ?? {}) } };
        assertPublishable(next, this.deps.capabilities);
        await db
          .update(formDefinitions)
          .set({
            key: next.key,
            name: next.name,
            status: next.status,
            fields: next.fields,
            settings: next.settings,
            updatedAt: new Date(),
            ...(patch.consent === null ? { consentVersionId: null } : {}),
          })
          .where(and(eq(formDefinitions.siteId, this.deps.siteId), eq(formDefinitions.id, id)));
        if (patch.consent && !(current.consent && sameConsent(current.consent, patch.consent))) await this.addConsent(db, id, patch.consent);
      });
      return await this.get(id);
    } catch (err) {
      if (isUniqueViolation(err)) throw new FormError('KEY_TAKEN', 409, `A form with the key "${patch.key}" already exists.`);
      throw err;
    }
  }

  private async addConsent(db: Database, formId: string, consent: FormConsent): Promise<void> {
    const [last] = await db
      .select({ version: formConsentVersions.version })
      .from(formConsentVersions)
      .where(and(eq(formConsentVersions.siteId, this.deps.siteId), eq(formConsentVersions.formId, formId)))
      .orderBy(desc(formConsentVersions.version))
      .limit(1);
    const [row] = await db
      .insert(formConsentVersions)
      .values({ siteId: this.deps.siteId, formId, version: (last?.version ?? 0) + 1, text: consent.text, url: consent.url, required: consent.required })
      .returning({ id: formConsentVersions.id });
    await db
      .update(formDefinitions)
      .set({ consentVersionId: row!.id })
      .where(and(eq(formDefinitions.siteId, this.deps.siteId), eq(formDefinitions.id, formId)));
  }

  /** Deletes the form with its submissions. */
  async remove(id: string): Promise<{ submissions: number }> {
    return this.inTransaction(async (db) => {
      const [n] = await db
        .select({ n: sql<number>`count(*)::int` })
        .from(formSubmissions)
        .where(and(eq(formSubmissions.siteId, this.deps.siteId), eq(formSubmissions.formId, id)));
      const gone = await db
        .delete(formDefinitions)
        .where(and(eq(formDefinitions.siteId, this.deps.siteId), eq(formDefinitions.id, id)))
        .returning({ id: formDefinitions.id });
      if (gone.length === 0) throw new FormError('NOT_FOUND', 404, 'Form not found.');
      return { submissions: Number(n?.n ?? 0) };
    });
  }
}

/** A form as Config-as-Code: no ids, no recipients. */
export function toFormConfig(form: FormDefinition): FormConfig {
  const { notifyEmails: _recipients, ...settings } = form.settings;
  return {
    key: form.key,
    name: form.name,
    status: form.status,
    fields: form.fields,
    consent: form.consent ? { text: form.consent.text, url: form.consent.url, required: form.consent.required } : null,
    settings,
  };
}
