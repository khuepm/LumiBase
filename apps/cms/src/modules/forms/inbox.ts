import { and, desc, eq, gte, lt, sql } from 'drizzle-orm';
import { formConsentVersions, formSubmissions, type Database } from '@lumibase/database';
import type { KeyProvider } from '@lumibase/runtime';
import type { FormSubmissionStatus } from '@lumibase/contracts/schemas';
import { maskAnswers, openAnswers, sensitiveNames } from './crypto';
import { applyFieldMask } from '../../services/permission-dsl';
import { FormError } from './errors';
import { LEFT_OUT_NOTE } from './notify-policy';
import type { FormDefinition } from './service';

/** The submission inbox for staff (#923, #924). Personal data is masked unless the caller reveals it. */

export interface SubmissionView {
  id: string;
  status: FormSubmissionStatus;
  data: Record<string, unknown>;
  /** Fields whose value is personal data. */
  sensitiveFields: string[];
  masked: boolean;
  /** The stored values could not be decrypted (missing key or damaged row). */
  unreadable: boolean;
  consent: { accepted: boolean; version: number | null } | null;
  flags: string[];
  /** `leftOut`: recipients of the form who got no email because they are not staff of the site. */
  notify: { status: string; attempts: number; error: string | null; leftOut: number };
  createdAt: string;
}

export interface ListOptions {
  status?: FormSubmissionStatus;
  /** Received at or after / before this instant. */
  from?: Date;
  to?: Date;
  limit: number;
  cursor?: string;
  reveal: boolean;
  /** Field whitelist of the caller's grant; everything when absent. */
  fields?: string[];
}

/** One export file stops after this many rows or bytes; the next one continues at `nextCursor`. */
export const EXPORT_LIMIT = 10_000;
const EXPORT_MAX_BYTES = 10 * 1024 * 1024;
const EXPORT_PAGE = 100;

function parseCursor(cursor: string): { createdAt: string; id: string } {
  const at = cursor.indexOf('_');
  const createdAt = cursor.slice(0, at);
  const id = cursor.slice(at + 1);
  if (at < 1 || !id || !/^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(createdAt) || Number.isNaN(Date.parse(createdAt))) {
    throw new FormError('INVALID_CURSOR', 400, 'Invalid cursor.');
  }
  return { createdAt, id };
}

function notifyView(row: Pick<typeof formSubmissions.$inferSelect, 'notifyStatus' | 'notifyAttempts' | 'notifyError'>): SubmissionView['notify'] {
  const leftOut = row.notifyError?.startsWith(LEFT_OUT_NOTE) ? Number(row.notifyError.slice(LEFT_OUT_NOTE.length)) || 0 : 0;
  return { status: row.notifyStatus, attempts: row.notifyAttempts, error: leftOut > 0 ? null : row.notifyError, leftOut };
}

export class SubmissionInbox {
  constructor(private readonly deps: { db: Database; siteId: string; keys?: KeyProvider }) {}

  private where(form: FormDefinition) {
    return and(eq(formSubmissions.siteId, this.deps.siteId), eq(formSubmissions.formId, form.id));
  }

  async list(form: FormDefinition, o: ListOptions): Promise<{ rows: SubmissionView[]; nextCursor: string | null }> {
    const after = o.cursor ? parseCursor(o.cursor) : null;
    // Microseconds survive in the cursor, so rows stored in the same millisecond are not skipped.
    const exact = sql<string>`to_char(${formSubmissions.createdAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
    const rows = await this.deps.db
      .select({ row: formSubmissions, version: formConsentVersions.version, exact })
      .from(formSubmissions)
      .leftJoin(formConsentVersions, eq(formConsentVersions.id, formSubmissions.consentVersionId))
      .where(
        and(
          this.where(form),
          o.status ? eq(formSubmissions.status, o.status) : undefined,
          o.from ? gte(formSubmissions.createdAt, o.from) : undefined,
          o.to ? lt(formSubmissions.createdAt, o.to) : undefined,
          after ? sql`(${formSubmissions.createdAt}, ${formSubmissions.id}) < (${after.createdAt}::timestamptz, ${after.id})` : undefined,
        ),
      )
      .orderBy(desc(formSubmissions.createdAt), desc(formSubmissions.id))
      .limit(o.limit + 1);
    const page = rows.slice(0, o.limit);
    const last = page.at(-1);
    return {
      rows: await Promise.all(page.map((r) => this.view(r.row, r.version, o))),
      nextCursor: rows.length > o.limit && last ? `${last.exact}_${last.row.id}` : null,
    };
  }

  /** Page by page, so one export never holds more than a page of ciphertext beside its result. */
  async export(form: FormDefinition, o: Omit<ListOptions, 'limit'>, maxBytes = EXPORT_MAX_BYTES): Promise<{ rows: SubmissionView[]; nextCursor: string | null }> {
    const rows: SubmissionView[] = [];
    let cursor = o.cursor;
    let bytes = 0;
    for (;;) {
      const page = await this.list(form, { ...o, cursor, limit: EXPORT_PAGE });
      rows.push(...page.rows);
      for (const r of page.rows) bytes += JSON.stringify(r.data).length;
      if (page.nextCursor === null || bytes >= maxBytes || rows.length >= EXPORT_LIMIT) return { rows, nextCursor: page.nextCursor };
      cursor = page.nextCursor;
    }
  }

  private async view(row: typeof formSubmissions.$inferSelect, version: number | null, { reveal, fields }: ListOptions): Promise<SubmissionView> {
    const visible = new Set(applyFieldMask(Object.keys(row.data as object), fields ?? ['*']));
    const sensitiveFields = sensitiveNames(row).filter((n) => visible.has(n));
    let data = maskAnswers(row);
    let unreadable = false;
    if (reveal && sensitiveFields.length > 0) {
      try {
        data = await openAnswers(this.deps.keys, row);
      } catch {
        unreadable = true;
      }
    }
    return {
      id: row.id,
      status: row.status as FormSubmissionStatus,
      data: Object.fromEntries(Object.entries(data).filter(([n]) => visible.has(n))),
      sensitiveFields,
      masked: sensitiveFields.length > 0 && (!reveal || unreadable),
      unreadable,
      consent: row.consentAccepted === null ? null : { accepted: row.consentAccepted, version },
      flags: row.flags as string[],
      notify: notifyView(row),
      createdAt: row.createdAt.toISOString(),
    };
  }

  async counts(form: FormDefinition): Promise<Record<string, number>> {
    const rows = await this.deps.db
      .select({ status: formSubmissions.status, n: sql<number>`count(*)::int` })
      .from(formSubmissions)
      .where(this.where(form))
      .groupBy(formSubmissions.status);
    return Object.fromEntries(rows.map((r) => [r.status, Number(r.n)]));
  }

  /** Returns whether the submission still has to be routed. */
  async setStatus(form: FormDefinition, id: string, status: FormSubmissionStatus): Promise<boolean> {
    const updated = await this.deps.db
      .update(formSubmissions)
      .set({
        status,
        // A submission caught as spam was never routed, so nobody was told about it.
        ...(status !== 'spam' && form.settings.notifyEmails.length > 0
          ? { notifyStatus: sql`case when ${formSubmissions.dispatchedAt} is null and ${formSubmissions.notifyStatus} = 'none' then 'pending' else ${formSubmissions.notifyStatus} end` }
          : {}),
      })
      .where(and(this.where(form), eq(formSubmissions.id, id)))
      .returning({ dispatchedAt: formSubmissions.dispatchedAt });
    if (updated.length === 0) throw new FormError('NOT_FOUND', 404, 'Submission not found.');
    return status !== 'spam' && updated[0]!.dispatchedAt === null;
  }

  async remove(form: FormDefinition, id: string): Promise<void> {
    const gone = await this.deps.db.delete(formSubmissions).where(and(this.where(form), eq(formSubmissions.id, id))).returning({ id: formSubmissions.id });
    if (gone.length === 0) throw new FormError('NOT_FOUND', 404, 'Submission not found.');
  }
}

/**
 * One CSV cell. A text that a spreadsheet would run as a formula gets a leading
 * apostrophe: the file holds what strangers typed, and staff open it in Excel.
 */
export function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '""';
  let text = Array.isArray(value) ? value.map(String).join('; ') : String(value);
  if (typeof value !== 'number' && typeof value !== 'boolean' && /^[\s]*[=+\-@]|^[\t\r\n]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

export function toCsv(form: FormDefinition, rows: SubmissionView[]): string {
  const names = new Set(form.fields.map((f) => f.name));
  // Answers to fields the form no longer has are kept in the file.
  for (const r of rows) for (const n of Object.keys(r.data)) names.add(n);
  const columns = [...names];
  const lines = [['id', 'submitted_at', 'status', 'consent_version', 'consent_accepted', ...columns].map(csvCell).join(',')];
  for (const r of rows) {
    lines.push([r.id, r.createdAt, r.status, r.consent?.version, r.consent?.accepted, ...columns.map((n) => r.data[n])].map(csvCell).join(','));
  }
  return `﻿${lines.join('\r\n')}\r\n`;
}
