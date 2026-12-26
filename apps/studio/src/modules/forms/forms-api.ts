import type { FormCreate, FormField, FormStatus, FormSubmissionStatus } from '@lumibase/contracts/schemas';
import { LumiError } from '@lumibase/sdk';
import { getApiClient } from '@/lib/api';

/** `/api/v1/forms` for Studio (#924). Everything goes through `getApiClient()` (native host contract). */

const BASE = '/api/v1/forms';

export interface FormRow extends Omit<FormCreate, 'consent'> {
  id: string;
  consent: { id: string; version: number; text: string; url: string | null; required: boolean } | null;
  updatedAt: string;
}

export interface SubmissionRow {
  id: string;
  status: FormSubmissionStatus;
  data: Record<string, unknown>;
  sensitiveFields: string[];
  masked: boolean;
  unreadable: boolean;
  consent: { accepted: boolean; version: number | null } | null;
  flags: string[];
  notify: { status: string; attempts: number; error: string | null; leftOut?: number };
  createdAt: string;
}

export interface InboxFilter {
  status: FormSubmissionStatus | '';
  from: string;
  to: string;
  reveal: boolean;
}

const at = (id: string) => `${BASE}/${encodeURIComponent(id)}`;

export async function listForms(): Promise<{ forms: FormRow[]; counts: Record<string, Partial<Record<FormSubmissionStatus, number>>> }> {
  const res = await getApiClient().rawRequest<FormRow[]>(BASE);
  return { forms: res.data, counts: (res as { meta?: { counts?: Record<string, Partial<Record<FormSubmissionStatus, number>>> } }).meta?.counts ?? {} };
}

export async function createForm(body: { key: string; name: string }): Promise<FormRow> {
  return (await getApiClient().rawRequest<FormRow>(BASE, { method: 'POST', body: JSON.stringify(body) })).data;
}

export async function saveForm(id: string, body: FormCreate): Promise<FormRow> {
  return (await getApiClient().rawRequest<FormRow>(at(id), { method: 'PATCH', body: JSON.stringify(body) })).data;
}

/** Recipients on the form who get no email: not, or no longer, active Studio users of the site. */
export async function listExcludedRecipients(id: string): Promise<string[]> {
  return (await getApiClient().rawRequest<{ excluded: string[] }>(`${at(id)}/notify-recipients`)).data.excluded;
}

export async function deleteForm(id: string): Promise<void> {
  await getApiClient().rawRequest(at(id), { method: 'DELETE' });
}

/** Local days become instants, so the filter means the reader's own calendar. */
function inboxQuery(filter: InboxFilter): URLSearchParams {
  const q = new URLSearchParams();
  if (filter.status) q.set('status', filter.status);
  if (filter.from) q.set('from', new Date(`${filter.from}T00:00:00`).toISOString());
  if (filter.to) {
    const end = new Date(`${filter.to}T00:00:00`);
    end.setDate(end.getDate() + 1);
    q.set('to', end.toISOString());
  }
  if (filter.reveal) q.set('reveal', 'true');
  return q;
}

export async function listSubmissions(id: string, filter: InboxFilter, cursor: string | null) {
  const q = inboxQuery(filter);
  if (cursor) q.set('cursor', cursor);
  const res = await getApiClient().rawRequest<SubmissionRow[]>(`${at(id)}/submissions?${q}`);
  const meta = (res as { meta?: { nextCursor: string | null; counts: Partial<Record<FormSubmissionStatus, number>> } }).meta;
  return { rows: res.data, nextCursor: meta?.nextCursor ?? null, counts: meta?.counts ?? {} };
}

export async function setSubmissionStatus(formId: string, id: string, status: FormSubmissionStatus): Promise<void> {
  await getApiClient().rawRequest(`${at(formId)}/submissions/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ status }) });
}

export async function deleteSubmission(formId: string, id: string): Promise<void> {
  await getApiClient().rawRequest(`${at(formId)}/submissions/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export async function downloadSubmissions(form: FormRow, filter: InboxFilter, format: 'csv' | 'json'): Promise<void> {
  const q = inboxQuery(filter);
  q.set('format', format);
  // The server ends a large file early and names where the next one starts.
  for (let part = 1; ; part += 1) {
    const res = await getApiClient().rawFetch(`${at(form.id)}/submissions/export?${q}`);
    const href = URL.createObjectURL(await res.blob());
    const a = document.createElement('a');
    a.href = href;
    a.download = `${form.key}-submissions${part > 1 ? `-${part}` : ''}.${format}`;
    a.click();
    URL.revokeObjectURL(href);
    const next = res.headers.get('X-LumiBase-Next-Cursor');
    if (!next) return;
    q.set('cursor', next);
  }
}

export const isForbidden = (err: unknown): boolean => err instanceof LumiError && err.status === 403;

export function messageOf(err: unknown, fallback: string): string {
  if (err instanceof LumiError) {
    const errors = (err.body as { errors?: Array<{ message?: string; field?: string }> } | undefined)?.errors;
    if (errors?.length) return errors.map((e) => [e.field, e.message].filter(Boolean).join(': ')).join(' ');
  }
  return err instanceof Error && err.message ? err.message : fallback;
}

// ── Answer types ─────────────────────────────────────────────────────────────

export const FIELD_KINDS = ['text', 'email', 'url', 'textarea', 'integer', 'decimal', 'boolean', 'date', 'radio', 'dropdown', 'checkboxes'] as const;
export type FieldKind = (typeof FIELD_KINDS)[number];

const SHAPE: Record<FieldKind, Pick<FormField, 'type' | 'interface'>> = {
  text: { type: 'string', interface: 'input' },
  email: { type: 'string', interface: 'input' },
  url: { type: 'string', interface: 'input' },
  textarea: { type: 'text', interface: 'textarea' },
  integer: { type: 'integer', interface: 'input' },
  decimal: { type: 'decimal', interface: 'input' },
  boolean: { type: 'boolean', interface: 'boolean' },
  date: { type: 'date', interface: 'datetime' },
  radio: { type: 'string', interface: 'select-radio' },
  dropdown: { type: 'string', interface: 'select-dropdown' },
  checkboxes: { type: 'json', interface: 'select-multiple-checkbox' },
};

const has = (f: FormField, rule: string) => f.validation.rules.some((r) => r.rule === rule);

export function kindOf(f: FormField): FieldKind {
  if (f.interface === 'select-multiple-checkbox' || f.interface === 'select-multiple-dropdown') return 'checkboxes';
  if (f.interface === 'select-radio') return 'radio';
  if (f.interface === 'select-dropdown') return 'dropdown';
  if (f.type === 'text') return 'textarea';
  if (f.type === 'string') return has(f, 'email') ? 'email' : has(f, 'url') ? 'url' : 'text';
  return f.type as FieldKind;
}

export const isChoiceKind = (kind: FieldKind) => kind === 'radio' || kind === 'dropdown' || kind === 'checkboxes';

/** The field with another answer type; options and rules that no longer fit are dropped. */
export function withKind(f: FormField, kind: FieldKind): FormField {
  const choices = isChoiceKind(kind);
  const { choices: kept, minLength: _min, maxLength: _max, ...rest } = f.options;
  return {
    ...f,
    ...SHAPE[kind],
    options: choices ? { ...rest, choices: kept ?? [] } : rest,
    validation: { rules: kind === 'email' || kind === 'url' ? [{ rule: kind }] : [] },
    classification: kind === 'email' && f.classification !== 'phi' ? 'pii' : f.classification,
  };
}

export function setRule(f: FormField, rule: 'min' | 'max' | 'regex', options: number | string | undefined): FormField {
  const rules = f.validation.rules.filter((r) => r.rule !== rule);
  if (options !== undefined && options !== '') rules.push({ rule, options });
  return { ...f, validation: { rules } };
}

export function newField(existing: readonly FormField[]): FormField {
  const names = new Set(existing.map((f) => f.name));
  let n = existing.length + 1;
  while (names.has(`question_${n}`)) n += 1;
  return { name: `question_${n}`, type: 'string', interface: 'input', label: '', note: null, required: false, options: {}, validation: { rules: [] }, classification: 'none' };
}

export type { FormField, FormStatus, FormSubmissionStatus };
