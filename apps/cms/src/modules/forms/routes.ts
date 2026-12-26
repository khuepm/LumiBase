/**
 * Forms, staff plane (`/api/v1/forms`, epic #870).
 *
 *   GET    /                list forms (meta.counts = submissions per status)
 *   POST   /                create
 *   GET    /:id             one form
 *   PATCH  /:id             update; `settings` is merged key by key
 *   DELETE /:id             delete the form and its submissions
 *
 *   GET    /:id/submissions              inbox; `?reveal=true` shows personal data (audited)
 *   GET    /:id/submissions/export       `?format=csv|json`, same filters and masking; a large export continues at `cursor`
 *   PATCH  /:id/submissions/:submissionId  `{ status }`
 *   DELETE /:id/submissions/:submissionId
 *
 * Rights: `access.ts`. The public endpoints live in `public-routes.ts`.
 */

import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { FORM_SUBMISSION_STATUSES, FormCreateSchema } from '@lumibase/contracts/schemas';
import type { AppEnv } from '../../env';
import { formatSafeError } from '@lumibase/contracts/utils';
import { requireSiteAdmin } from '../../middleware/site-admin';
import { applyFieldMask } from '../../services/permission-dsl';
import { SchemaService } from '../../services/schema-service';
import { runDetached } from '../../lib/detached';
import { EmailService } from '../../services/email/email-service';
import { AuditLogger } from '../audit/logger';
import { formRight, requireSettingsRights, requireSubmissionRight } from './access';
import { formCapabilities } from './capabilities';
import { FormError, formErrorResponse } from './errors';
import { SubmissionInbox, toCsv } from './inbox';
import { installFormBlock } from './form-block';
import { notifyHourlyLimit } from './limits';
import { notifyMailsPerDay, refusedRecipientCount, refusedRecipients } from './notify-policy';
import { purgeCachedForms } from './public-cache';
import { routeSubmission } from './routing';
import { FormPatchSchema, FormService, type FormDefinition } from './service';

type C = Context<AppEnv>;

export function handle(fn: (c: C) => Promise<Response>) {
  return async (c: C) => {
    try {
      return await fn(c);
    } catch (err) {
      return formErrorResponse(c, err);
    }
  };
}

export async function formService(c: C): Promise<FormService> {
  return new FormService({
    db: c.get('db'),
    siteId: c.get('siteId'),
    userId: c.get('auth')?.userId ?? null,
    capabilities: await formCapabilities(c),
  });
}

export async function auditForm(c: C, event: string, metadata: Record<string, unknown>): Promise<void> {
  await new AuditLogger({ db: c.get('db'), siteId: c.get('siteId') }).write({
    event,
    actorEmail: c.get('auth')?.email ?? null,
    ip: c.get('ip') ?? null,
    userAgent: c.get('userAgent') ?? null,
    requestId: c.get('requestId') ?? null,
    metadata: { ...metadata, actorId: c.get('auth')?.userId ?? c.get('auth')?.apiKeyId ?? null },
  });
}

/** Route a stored submission after the response (#922). The minute sweep is the backstop. */
export function startRouting(c: C, submissionId: string): void {
  const runtime = c.get('runtime');
  const deps = { db: c.get('db'), emailService: EmailService.fromEnv(c.env ?? ({} as AppEnv['Bindings'])), queue: runtime?.queue, cache: runtime?.cache, rateLimiter: runtime?.rateLimiter, notifyHourlyLimit: notifyHourlyLimit(c.env), notifyMailsPerDay: notifyMailsPerDay(c.env) };
  runDetached(
    c,
    routeSubmission(deps, c.get('siteId'), submissionId).catch((err) => {
      console.error('[forms] routing failed', { submissionId, err: formatSafeError(err) });
    }),
  );
}

/**
 * A form writes to staff of its site. A new recipient is refused when the form
 * is saved, so staff see it at once; `routing.ts` checks every recipient again
 * for every email, since people leave. An address already on the form is not
 * asked about here, so a form saved before this rule can still be edited: such
 * a recipient simply gets no email, and the inbox says so.
 */
async function requireOwnRecipients(c: C, before: readonly string[], after: readonly string[] | undefined): Promise<void> {
  const known = new Set(before.map((e) => e.trim().toLowerCase()));
  const added = (after ?? []).filter((e) => !known.has(e.trim().toLowerCase()));
  if (added.length === 0) return;
  const refused = await refusedRecipientCount(c.get('db'), c.get('siteId'), added);
  if (refused === 0) return;
  throw new FormError('NOTIFY_RECIPIENT_NOT_ALLOWED', 422, 'Notification emails can only go to active Studio users of this site.', [
    { code: 'NOTIFY_RECIPIENT_NOT_ALLOWED', field: 'settings.notifyEmails', message: `${refused} of ${added.length} new recipients are not active Studio users of this site.` },
  ]);
}

const body = (c: C) => c.req.json().catch(() => null) as Promise<unknown>;
const notFound = () => new FormError('NOT_FOUND', 404, 'Form not found.');

export const formsRouter = new Hono<AppEnv>();

formsRouter.get(
  '/',
  handle(async (c) => {
    const can = await formRight(c, 'read');
    const svc = await formService(c);
    const forms = (await svc.list()).filter(can);
    const counts = await svc.counts();
    return c.json({ data: forms, meta: { counts: Object.fromEntries(forms.map((f) => [f.id, counts[f.id] ?? {}])) } });
  }),
);

formsRouter.post(
  '/',
  handle(async (c) => {
    const can = await formRight(c, 'create');
    const input = FormCreateSchema.parse(await body(c));
    if (!can({ id: '', ...input })) throw new FormError('FORBIDDEN', 403, 'You may not create this form.');
    await requireSettingsRights(c, { id: '', ...input }, null, input.settings);
    await requireOwnRecipients(c, [], input.settings.notifyEmails);
    const form = await (await formService(c)).create(input);
    await auditForm(c, 'form_created', { formId: form.id, key: form.key });
    return c.json({ data: form }, 201);
  }),
);

/** The form, or 404 when it does not exist or the caller may not act on it. */
async function authorised(c: C, svc: FormService, action: 'read' | 'update' | 'delete'): Promise<FormDefinition> {
  const can = await formRight(c, action);
  const form = await svc.get(c.req.param('id')!);
  if (!can(form)) throw notFound();
  return form;
}

/** Adds the `form_embed` block collection to the site. Changing the data model is an admin's job. */
formsRouter.post(
  '/block/install',
  requireSiteAdmin(),
  handle(async (c) => {
    const runtime = c.get('runtime');
    const data = await installFormBlock(new SchemaService({ db: c.get('db'), siteId: c.get('siteId'), cache: runtime?.cache, queue: runtime?.queue }));
    return c.json({ data }, data.created ? 201 : 200);
  }),
);

formsRouter.get(
  '/:id',
  handle(async (c) => c.json({ data: await authorised(c, await formService(c), 'read') })),
);

/**
 * The recipients on the form who get no email: not, or no longer, active
 * Studio users of the site. The editor shows them. Only addresses that are on
 * the form already are answered about, to someone who may read the form.
 */
formsRouter.get(
  '/:id/notify-recipients',
  handle(async (c) => {
    const form = await authorised(c, await formService(c), 'read');
    c.header('Cache-Control', 'no-store');
    return c.json({ data: { excluded: await refusedRecipients(c.get('db'), c.get('siteId'), form.settings.notifyEmails) } });
  }),
);

formsRouter.patch(
  '/:id',
  handle(async (c) => {
    const svc = await formService(c);
    const form = await authorised(c, svc, 'update');
    const patch = FormPatchSchema.parse(await body(c));
    // A row rule also holds for the result: an editor cannot rename a form out of reach.
    if (!(await formRight(c, 'update'))({ ...form, ...patch, id: form.id })) throw new FormError('FORBIDDEN', 403, 'You may not make this change.');
    await requireSettingsRights(c, form, form.settings, patch.settings ?? {});
    await requireOwnRecipients(c, form.settings.notifyEmails, patch.settings?.notifyEmails);
    const updated = await svc.update(form.id, patch);
    await purgeCachedForms(c.get('runtime'), c.get('siteId'));
    await auditForm(c, 'form_updated', { formId: form.id, key: updated.key, changed: Object.keys(patch) });
    return c.json({ data: updated });
  }),
);

formsRouter.delete(
  '/:id',
  handle(async (c) => {
    const svc = await formService(c);
    const form = await authorised(c, svc, 'delete');
    // The answers go with the form, so deleting them must be allowed as well.
    if (Object.keys(await inbox(c).counts(form)).length > 0) await requireSubmissionRight(c, form, 'delete');
    const { submissions } = await svc.remove(form.id);
    await purgeCachedForms(c.get('runtime'), c.get('siteId'));
    await auditForm(c, 'form_deleted', { formId: form.id, key: form.key, submissions });
    return c.json({ data: null });
  }),
);

// ── Submissions ──────────────────────────────────────────────────────────────

const flag = z.enum(['true', 'false']).default('false').transform((v) => v === 'true');
const instant = z.string().datetime({ offset: true }).transform((v) => new Date(v)).optional();
const FilterQuery = z.object({
  status: z.enum(FORM_SUBMISSION_STATUSES).optional(),
  from: instant,
  to: instant,
  cursor: z.string().max(200).optional(),
  reveal: flag,
});
const ListQuery = FilterQuery.extend({ limit: z.coerce.number().int().min(1).max(100).default(50) });
const ExportQuery = FilterQuery.extend({ format: z.enum(['csv', 'json']).default('csv') });

const inbox = (c: C) => new SubmissionInbox({ db: c.get('db'), siteId: c.get('siteId'), keys: c.get('runtime')?.keys });

/** The form and the readable fields, when the caller may read its submissions (and reveal them, if asked). */
async function inboxForm(c: C, reveal: boolean): Promise<{ form: FormDefinition; fields: string[] }> {
  const form = await (await formService(c)).get(c.req.param('id')!);
  const names = form.fields.map((f) => f.name);
  let fields = await requireSubmissionRight(c, form, 'read');
  if (reveal) {
    const clear = await requireSubmissionRight(c, form, 'read_decrypted');
    // Both grants must cover a field. Two full grants keep `*`, which also covers removed questions.
    if (!(clear.length === 1 && clear[0] === '*')) {
      const open = new Set(applyFieldMask(names, clear));
      fields = applyFieldMask(names, fields).filter((n) => open.has(n));
    }
  }
  return { form, fields };
}

formsRouter.get(
  '/:id/submissions',
  handle(async (c) => {
    const query = ListQuery.parse(c.req.query());
    const { form, fields } = await inboxForm(c, query.reveal);
    const { rows, nextCursor } = await inbox(c).list(form, { ...query, fields });
    if (query.reveal && rows.length > 0) {
      await auditForm(c, 'form_submissions_revealed', { formId: form.id, key: form.key, submissionIds: rows.map((r) => r.id) });
    }
    c.header('Cache-Control', 'no-store');
    return c.json({ data: rows, meta: { nextCursor, counts: await inbox(c).counts(form) } });
  }),
);

formsRouter.get(
  '/:id/submissions/export',
  handle(async (c) => {
    const query = ExportQuery.parse(c.req.query());
    const { form, fields } = await inboxForm(c, query.reveal);
    const { rows, nextCursor } = await inbox(c).export(form, { ...query, fields });
    await auditForm(c, 'form_submissions_exported', { formId: form.id, key: form.key, count: rows.length, format: query.format, revealed: query.reveal });
    c.header('Cache-Control', 'no-store');
    if (nextCursor) c.header('X-LumiBase-Next-Cursor', nextCursor);
    c.header('Content-Disposition', `attachment; filename="${form.key}-submissions.${query.format}"`);
    if (query.format === 'json') return c.json({ data: rows, meta: { nextCursor } });
    c.header('Content-Type', 'text/csv; charset=utf-8');
    return c.body(toCsv(form, rows));
  }),
);

formsRouter.patch(
  '/:id/submissions/:submissionId',
  handle(async (c) => {
    const { status } = z.strictObject({ status: z.enum(FORM_SUBMISSION_STATUSES) }).parse(await body(c));
    const form = await (await formService(c)).get(c.req.param('id')!);
    await requireSubmissionRight(c, form, 'update');
    const id = c.req.param('submissionId')!;
    // Out of spam: what the first pass skipped happens now.
    if (await inbox(c).setStatus(form, id, status)) startRouting(c, id);
    return c.json({ data: { id, status } });
  }),
);

formsRouter.delete(
  '/:id/submissions/:submissionId',
  handle(async (c) => {
    const form = await (await formService(c)).get(c.req.param('id')!);
    await requireSubmissionRight(c, form, 'delete');
    const id = c.req.param('submissionId')!;
    await inbox(c).remove(form, id);
    await auditForm(c, 'form_submission_deleted', { formId: form.id, key: form.key, submissionId: id });
    return c.json({ data: null });
  }),
);
