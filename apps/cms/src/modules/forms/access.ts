import type { Context } from 'hono';
import { FORM_SUBMISSIONS_PERMISSION_COLLECTION, FORMS_PERMISSION_COLLECTION } from '@lumibase/contracts/schemas';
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

/** A predicate over forms, or `null` when the caller has no such right at all. */
async function resolveRight(c: Context<AppEnv>, collection: string, action: FormAction | SubmissionAction): Promise<((form: FormSubject) => boolean) | null> {
  const auth = c.get('auth');
  if (!auth || auth.type === 'anonymous') return null;
  if (await isSiteAdmin(c)) return () => true;
  const perm = await permissionServiceForRequest(c).canAccess(collection, action);
  if (!perm) return null;
  const headers: Record<string, string> = {};
  c.req.raw.headers.forEach((value, key) => {
    headers[key.toLowerCase()] = value;
  });
  const ctx = buildRequestPermissionContext({ auth, siteId: c.get('siteId'), headers, ip: c.get('ip') ?? null });
  return (form) => evaluate(perm.rule ?? undefined, { id: form.id, key: form.key, name: form.name, status: form.status }, ctx);
}

const denied = () => new FormError('FORBIDDEN', 403, 'You do not have access to this form action.');

export async function formRight(c: Context<AppEnv>, action: FormAction): Promise<(form: FormSubject) => boolean> {
  const right = await resolveRight(c, FORMS_PERMISSION_COLLECTION, action);
  if (!right) throw denied();
  return right;
}

export async function requireSubmissionRight(c: Context<AppEnv>, form: FormSubject, action: SubmissionAction): Promise<void> {
  if (!(await hasSubmissionRight(c, form, action))) throw denied();
}

export async function hasSubmissionRight(c: Context<AppEnv>, form: FormSubject, action: SubmissionAction): Promise<boolean> {
  return (await resolveRight(c, FORM_SUBMISSIONS_PERMISSION_COLLECTION, action))?.(form) ?? false;
}
