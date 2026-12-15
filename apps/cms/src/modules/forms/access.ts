import type { Context } from 'hono';
import { FORM_SUBMISSIONS_PERMISSION_COLLECTION, FORMS_PERMISSION_COLLECTION, type FormSettings } from '@lumibase/contracts/schemas';
import type { AppEnv } from '../../env';
import { isSiteAdmin } from '../../middleware/site-admin';
import { buildRequestPermissionContext, permissionServiceForRequest } from '../../services/item-service-factory';
import { evaluate } from '../../services/permission-dsl';
import { FormError } from './errors';

/**
 * Rights on forms (ADR-870). Managing a form and reading what people sent are
 * two grants: `lumibase_forms::<action>` and
 * `lumibase_form_submissions::<action>`. `read_decrypted` on the second one
 * unmasks personal data. A grant's row rule is tested against
 * `{ id, key, name, status }` of the form. Site admins hold every right.
 */

export type FormAction = 'read' | 'create' | 'update' | 'delete';
export type SubmissionAction = 'read' | 'update' | 'delete' | 'read_decrypted';
interface FormSubject {
  id: string;
  key: string;
  name: string;
  status: string;
}

interface Right {
  allows: (form: FormSubject) => boolean;
  /** Field whitelist of the grant. */
  fields: string[];
}

/** What the caller may do, or `null` when they have no such right at all. */
async function resolveRight(c: Context<AppEnv>, collection: string, action: FormAction | SubmissionAction): Promise<Right | null> {
  const auth = c.get('auth');
  if (!auth || auth.type === 'anonymous') return null;
  if (await isSiteAdmin(c)) return { allows: () => true, fields: ['*'] };
  const perm = await permissionServiceForRequest(c).canAccess(collection, action);
  if (!perm) return null;
  const headers: Record<string, string> = {};
  c.req.raw.headers.forEach((value, key) => {
    headers[key.toLowerCase()] = value;
  });
  const ctx = buildRequestPermissionContext({ auth, siteId: c.get('siteId'), headers, ip: c.get('ip') ?? null });
  return {
    allows: (form) => evaluate(perm.rule ?? undefined, { id: form.id, key: form.key, name: form.name, status: form.status }, ctx),
    fields: perm.fields,
  };
}

const denied = () => new FormError('FORBIDDEN', 403, 'You do not have access to this form action.');

export async function formRight(c: Context<AppEnv>, action: FormAction): Promise<(form: FormSubject) => boolean> {
  const right = await resolveRight(c, FORMS_PERMISSION_COLLECTION, action);
  if (!right) throw denied();
  return right.allows;
}

/** Throws unless the caller holds the right; returns the fields it covers. */
export async function requireSubmissionRight(c: Context<AppEnv>, form: FormSubject, action: SubmissionAction): Promise<string[]> {
  const right = await resolveRight(c, FORM_SUBMISSIONS_PERMISSION_COLLECTION, action);
  if (!right?.allows(form)) throw denied();
  return right.fields;
}

/**
 * Settings that reach into the submissions need the right on submissions too:
 * a new recipient reads every later answer, and a shorter retention deletes.
 */
export async function requireSettingsRights(c: Context<AppEnv>, form: FormSubject, before: FormSettings | null, after: Partial<FormSettings>): Promise<void> {
  const known = new Set((before?.notifyEmails ?? []).map((e) => e.toLowerCase()));
  if (after.notifyEmails?.some((e) => !known.has(e.toLowerCase()))) await requireSubmissionRight(c, form, 'read');
  if (before && after.retentionDays !== undefined && after.retentionDays < before.retentionDays) await requireSubmissionRight(c, form, 'delete');
}
