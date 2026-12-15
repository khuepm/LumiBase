/**
 * Forms, staff plane (`/api/v1/forms`, epic #870).
 *
 *   GET    /                list forms (meta.counts = submissions per status)
 *   POST   /                create
 *   GET    /:id             one form
 *   PATCH  /:id             update; `settings` is merged key by key
 *   DELETE /:id             delete the form and its submissions
 *
 * Rights: `access.ts`. The public endpoints live in `public-routes.ts`.
 */

import { Hono, type Context } from 'hono';
import { FormCreateSchema } from '@lumibase/contracts/schemas';
import type { AppEnv } from '../../env';
import { AuditLogger } from '../audit/logger';
import { formRight } from './access';
import { formCapabilities } from './capabilities';
import { FormError, formErrorResponse } from './errors';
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

formsRouter.get(
  '/:id',
  handle(async (c) => c.json({ data: await authorised(c, await formService(c), 'read') })),
);

formsRouter.patch(
  '/:id',
  handle(async (c) => {
    const svc = await formService(c);
    const form = await authorised(c, svc, 'update');
    const patch = FormPatchSchema.parse(await body(c));
    // A row rule also holds for the result: an editor cannot rename a form out of reach.
    if (!(await formRight(c, 'update'))({ ...form, ...patch, id: form.id })) throw new FormError('FORBIDDEN', 403, 'You may not make this change.');
    const updated = await svc.update(form.id, patch);
    await auditForm(c, 'form_updated', { formId: form.id, key: updated.key, changed: Object.keys(patch) });
    return c.json({ data: updated });
  }),
);

formsRouter.delete(
  '/:id',
  handle(async (c) => {
    const svc = await formService(c);
    const form = await authorised(c, svc, 'delete');
    const { submissions } = await svc.remove(form.id);
    await auditForm(c, 'form_deleted', { formId: form.id, key: form.key, submissions });
    return c.json({ data: null });
  }),
);
