import { patchSchema } from '../utils/patch-schema';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { validatePreviewUrlTemplate } from '@lumibase/contracts';
import type { AppEnv } from '../env';
import { SchemaService, SchemaServiceError } from '../services/schema-service';
import { requireSchemaPermission } from './schema-permissions';
import { formatSafeError } from '@lumibase/contracts/utils';
import { ItemServiceError, resolveFieldPath } from '../services/item-service';
import { buildJsonPathIndexAdvice, castKindForFieldType, type CastKind } from '../services/json-filter-cast';

/**
 * /collections, /fields, /relations — Phase A schema admin surface.
 *
 * Schema management routes require explicit `schema:*` actions in addition
 * to site scoping.
 */

export const collectionInputSchema = z.object({
  name: z
    .string()
    .min(1)
    .max(63)
    .regex(/^[a-z][a-z0-9_]{0,62}$/)
    // `lumibase_` = system tables (ADR-010); `mat_` = materialized tables.
    .refine((name) => !name.startsWith('lumibase_') && !name.startsWith('mat_'), {
      message: 'Names starting with "lumibase_" or "mat_" are reserved for system tables.',
    }),
  label: z.string().nullable().optional(),
  pluralLabel: z.string().nullable().optional(),
  hidden: z.boolean().optional(),
  system: z.boolean().optional(),
  singleton: z.boolean().optional(),
  icon: z.string().nullable().optional(),
  color: z.string().nullable().optional(),
  note: z.string().nullable().optional(),
  primaryKeyField: z
    .string()
    .min(1)
    .max(63)
    .regex(/^[a-z][a-z0-9_]{0,62}$/)
    .optional(),
  primaryKeyType: z.enum(['nanoid', 'uuid', 'integer', 'bigInteger', 'string']).optional(),
  storageMode: z.enum(['jsonb', 'materialized', 'physical', 'external']).optional(),
  displayTemplate: z.string().nullable().optional(),
  sortField: z.string().nullable().optional(),
  archiveField: z.string().nullable().optional(),
  archiveValue: z.string().nullable().optional(),
  unarchiveValue: z.string().nullable().optional(),
  itemDuplicationFields: z.array(z.string()).optional(),
  translations: z.record(z.string(), z.unknown()).optional(),
  accountability: z.enum(['all', 'activity', 'none']).optional(),
  versioning: z.boolean().optional(),
  meta: z
    .record(z.string(), z.unknown())
    .superRefine((meta, ctx) => {
      // `meta.previewUrl` (epic #667): absolute http(s) URL template with only
      // the known placeholders — a `javascript:` template must never reach the
      // Studio preview pane or a "Preview" link.
      // `meta.pageBlock` (V06 #684) registers the collection as a page block.
      if (meta.pageBlock !== undefined && typeof meta.pageBlock !== 'boolean') {
        ctx.addIssue({ code: 'custom', path: ['pageBlock'], message: 'pageBlock must be a boolean.' });
      }
      const template = meta.previewUrl;
      if (template === undefined || template === null) return;
      if (typeof template !== 'string') {
        ctx.addIssue({ code: 'custom', path: ['previewUrl'], message: 'previewUrl must be a string.' });
        return;
      }
      const issue = validatePreviewUrlTemplate(template);
      if (issue) ctx.addIssue({ code: 'custom', path: ['previewUrl'], message: issue.message });
    })
    .optional(),
});

export const collectionPatchSchema = patchSchema(collectionInputSchema.omit({ name: true }));

export const fieldInputSchema = z.object({
  name: z
    .string()
    .min(1)
    .max(63)
    .regex(/^[a-z][a-z0-9_]{0,62}$/),
  type: z.string().min(1),
  interface: z.string().min(1),
  display: z.string().nullable().optional(),
  label: z.string().nullable().optional(),
  note: z.string().nullable().optional(),
  defaultValue: z.unknown().optional(),
  nullable: z.boolean().optional(),
  unique: z.boolean().optional(),
  indexed: z.boolean().optional(),
  searchable: z.boolean().optional(),
  length: z.number().int().positive().nullable().optional(),
  precision: z.number().int().positive().nullable().optional(),
  scale: z.number().int().min(0).nullable().optional(),
  special: z.array(z.string()).optional(),
  options: z.record(z.string(), z.unknown()).optional(),
  displayOptions: z.record(z.string(), z.unknown()).optional(),
  validation: z.record(z.string(), z.unknown()).optional(),
  conditions: z.array(z.unknown()).optional(),
  /** Per-language label and note, `{ "<code>": { label?, note? } }` — same shape as a collection's. */
  translations: z.record(z.string(), z.unknown()).optional(),
  required: z.boolean().optional(),
  readonly: z.boolean().optional(),
  hidden: z.boolean().optional(),
  encrypted: z.boolean().optional(),
  /** Stores one value per language (ADR-1164 §2). Changing it converts stored values. */
  translatable: z.boolean().optional(),
  classification: z.enum(['none', 'internal', 'pii', 'phi']).optional(),
  versioned: z.boolean().optional(),
  rawEnabled: z.boolean().optional(),
  width: z.enum(['half', 'full', 'fill']).optional(),
  group: z.string().nullable().optional(),
  sortOrder: z.number().int().optional(),
  renameFrom: z.string().min(1).max(63).regex(/^[a-z][a-z0-9_]{0,62}$/).optional(),
  migrationPlan: z.record(z.string(), z.unknown()).optional(),
  confirmRiskyChange: z.boolean().optional(),
});

export const schemaInputSchema = patchSchema(collectionInputSchema.extend({
    fields: z.array(fieldInputSchema).optional(),
    relations: z.array(z.object({
      manyCollection: z.string().min(1),
      manyField: z.string().min(1),
      oneCollection: z.string().min(1),
      oneField: z.string().nullable().optional(),
      junctionCollection: z.string().nullable().optional(),
      type: z.enum(['m2o', 'o2m', 'm2m', 'm2a']).optional(),
      aliasField: z.string().nullable().optional(),
      relatedDisplayTemplate: z.string().nullable().optional(),
      junctionManyField: z.string().nullable().optional(),
      junctionOneField: z.string().nullable().optional(),
      sortField: z.string().nullable().optional(),
      onDelete: z.enum(['restrict', 'cascade', 'set null', 'no action']).optional(),
      meta: z.record(z.string(), z.unknown()).optional(),
    })).optional(),
  }));

const buildService = (c: Context<AppEnv>) => {
  const auth = c.get('auth');
  return new SchemaService({
    db: c.get('db') as never,
    siteId: c.get('siteId') as unknown as string,
    cache: c.get('runtime').cache,
    // Change-feed capture of schema DDL (collections.* / fields.*). The queue
    // is the latency path; the dispatcher sweep is the correctness backstop.
    queue: c.get('runtime').queue,
    cdcActor: auth?.apiKeyId
      ? { type: 'api_key', id: auth.apiKeyId }
      : auth?.userId
        ? { type: 'user', id: auth.userId }
        : undefined,
    events: {
      emit: async (event) => {
        await c.get('runtime').queue.enqueue('schema-events', event.type, event, { priority: 'normal' });
      },
    },
  });
};

const toError = (err: unknown) => {
  if (err instanceof SchemaServiceError) {
    return { status: err.status, body: { errors: [{ code: err.code, message: err.message }] } };
  }
  console.error('[schema] unexpected error', formatSafeError(err));
  return {
    status: 500 as const,
    body: { errors: [{ code: 'INTERNAL', message: 'Unhandled schema error.' }] },
  };
};

export const collectionsRouter = new Hono<AppEnv>();

collectionsRouter.get('/', async (c) => {
  const denied = await requireSchemaPermission(c, 'schema:read');
  if (denied) return denied;
  try {
    const data = await buildService(c).listCollections();
    return c.json({ data });
  } catch (err) {
    const { status, body } = toError(err);
    return c.json(body, status as 400);
  }
});

collectionsRouter.post('/', async (c) => {
  const denied = await requireSchemaPermission(c, 'schema:create');
  if (denied) return denied;
  const parsed = collectionInputSchema.safeParse(await c.req.json());
  if (!parsed.success) {
    return c.json(
      { errors: parsed.error.issues.map((i) => ({ code: 'VALIDATION', message: i.message, path: i.path.map(String) })) },
      400,
    );
  }
  try {
    const data = await buildService(c).createCollection(parsed.data);
    return c.json({ data }, 201);
  } catch (err) {
    const { status, body } = toError(err);
    return c.json(body, status as 400);
  }
});

collectionsRouter.get('/:name', async (c) => {
  const denied = await requireSchemaPermission(c, 'schema:read');
  if (denied) return denied;
  const data = await buildService(c).getCollection(c.req.param('name'));
  if (!data) {
    return c.json({ errors: [{ code: 'NOT_FOUND', message: 'Collection not found.' }] }, 404);
  }
  return c.json({ data });
});

collectionsRouter.patch('/:name', async (c) => {
  const denied = await requireSchemaPermission(c, 'schema:update');
  if (denied) return denied;
  const parsed = collectionPatchSchema.safeParse(await c.req.json());
  if (!parsed.success) {
    return c.json(
      { errors: parsed.error.issues.map((i) => ({ code: 'VALIDATION', message: i.message })) },
      400,
    );
  }
  try {
    const data = await buildService(c).updateCollection(c.req.param('name'), parsed.data);
    return c.json({ data });
  } catch (err) {
    const { status, body } = toError(err);
    return c.json(body, status as 400);
  }
});

collectionsRouter.delete('/:name', async (c) => {
  const denied = await requireSchemaPermission(c, 'schema:delete');
  if (denied) return denied;
  try {
    await buildService(c).deleteCollection(c.req.param('name'));
    return c.body(null, 204);
  } catch (err) {
    const { status, body } = toError(err);
    return c.json(body, status as 400);
  }
});

// ---------- Fields nested under collection ----------

collectionsRouter.get('/:name/fields', async (c) => {
  const denied = await requireSchemaPermission(c, 'schema:read');
  if (denied) return denied;
  try {
    const data = await buildService(c).listFields(c.req.param('name'));
    return c.json({ data });
  } catch (err) {
    const { status, body } = toError(err);
    return c.json(body, status as 400);
  }
});

collectionsRouter.put('/:name/fields/:field', async (c) => {
  const denied = await requireSchemaPermission(c, 'schema:update');
  if (denied) return denied;
  const parsed = fieldInputSchema.safeParse({ ...(await c.req.json<Record<string, unknown>>()), name: c.req.param('field') });
  if (!parsed.success) {
    return c.json(
      { errors: parsed.error.issues.map((i) => ({ code: 'VALIDATION', message: i.message })) },
      400,
    );
  }
  try {
    const data = await buildService(c).upsertField(c.req.param('name'), parsed.data);
    return c.json({ data });
  } catch (err) {
    const { status, body } = toError(err);
    return c.json(body, status as 400);
  }
});

collectionsRouter.delete('/:name/fields/:field', async (c) => {
  const denied = await requireSchemaPermission(c, 'schema:delete');
  if (denied) return denied;
  try {
    await buildService(c).deleteField(c.req.param('name'), c.req.param('field'), {
      force: c.req.query('force') === 'true',
      backupToRevisions: c.req.query('backupToRevisions') === 'true',
      confirmRiskyChange: c.req.query('confirmRiskyChange') === 'true',
    });
    return c.body(null, 204);
  } catch (err) {
    const { status, body } = toError(err);
    return c.json(body, status as 400);
  }
});

// ---------- Translatable fields (#1164 LM4) ----------

const fieldNameSchema = z.string().min(1).max(63).regex(/^[a-z][a-z0-9_]{0,62}$/);
export const translatableChangeSchema = z
  .object({
    enable: z.array(fieldNameSchema).max(200).optional(),
    disable: z.array(fieldNameSchema).max(200).optional(),
  })
  .refine((v) => (v.enable?.length ?? 0) + (v.disable?.length ?? 0) > 0, {
    message: 'Name at least one field under "enable" or "disable".',
  });

/** What turning translations on/off would do, per field: item counts and refusals. Writes nothing. */
collectionsRouter.post('/:name/translatable/preview', async (c) => {
  const denied = await requireSchemaPermission(c, 'schema:read');
  if (denied) return denied;
  const parsed = translatableChangeSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ errors: parsed.error.issues.map((i) => ({ code: 'VALIDATION', message: i.message })) }, 400);
  }
  try {
    const data = await buildService(c).previewTranslatableChange(c.req.param('name'), parsed.data);
    return c.json({ data });
  } catch (err) {
    const { status, body } = toError(err);
    return c.json(body, status as 400);
  }
});

/** Turn translations on and/or off for several fields; stored values are converted with the definition. */
collectionsRouter.post('/:name/translatable', async (c) => {
  const denied = await requireSchemaPermission(c, 'schema:update');
  if (denied) return denied;
  const parsed = translatableChangeSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ errors: parsed.error.issues.map((i) => ({ code: 'VALIDATION', message: i.message })) }, 400);
  }
  try {
    const data = await buildService(c).applyTranslatableChange(c.req.param('name'), parsed.data);
    return c.json({ data });
  } catch (err) {
    const { status, body } = toError(err);
    return c.json(body, status as 400);
  }
});

// ---------- Compiled (read-only convenience) ----------

collectionsRouter.get('/:name/compiled', async (c) => {
  const denied = await requireSchemaPermission(c, 'schema:read');
  if (denied) return denied;
  const data = await buildService(c).getCompiled(c.req.param('name'));
  if (!data) {
    return c.json({ errors: [{ code: 'NOT_FOUND', message: 'Collection not found.' }] }, 404);
  }
  return c.json({ data });
});

// ---------- Form layout: tabs / groups / dividers + conditions (#750) ----------

collectionsRouter.get('/:name/form-layout', async (c) => {
  const denied = await requireSchemaPermission(c, 'schema:read');
  if (denied) return denied;
  try {
    const layout = await buildService(c).getFormLayout(c.req.param('name'));
    return c.json({ data: { layout } });
  } catch (err) {
    const { status, body } = toError(err);
    return c.json(body, status as 400);
  }
});

const formLayoutBodySchema = z.object({ layout: z.unknown() }).strict();

collectionsRouter.put('/:name/form-layout', async (c) => {
  const denied = await requireSchemaPermission(c, 'schema:update');
  if (denied) return denied;
  const parsed = formLayoutBodySchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ errors: [{ code: 'VALIDATION', message: 'Body must be { "layout": FormLayout | null }.' }] }, 400);
  }
  try {
    const layout = await buildService(c).setFormLayout(c.req.param('name'), parsed.data.layout ?? null);
    return c.json({ data: { layout } });
  } catch (err) {
    const { status, body } = toError(err);
    return c.json(body, status as 400);
  }
});

// ---------- JSON path index advisor (#729) ----------

const CAST_KINDS = ['numeric', 'boolean', 'timestamp', 'text'] as const;

/**
 * Advise an expression index for filtering `items.data` on a JSON path with
 * the Cast_Rule's typed comparison. Read-only: returns DDL for an operator to
 * review and run; it never executes it. `cast` defaults to the declared type
 * of a top-level field; nested paths must name it (the schema cannot say).
 */
collectionsRouter.get('/:name/index-advice', async (c) => {
  const denied = await requireSchemaPermission(c, 'schema:read');
  if (denied) return denied;
  const path = c.req.query('path') ?? '';
  const castParam = c.req.query('cast');
  if (castParam !== undefined && !(CAST_KINDS as readonly string[]).includes(castParam)) {
    return c.json({ errors: [{ code: 'VALIDATION', message: `cast must be one of ${CAST_KINDS.join(', ')}.` }] }, 400);
  }
  let segments: string[];
  try {
    segments = resolveFieldPath(path);
  } catch (err) {
    const message = err instanceof ItemServiceError ? err.message : 'Invalid path.';
    return c.json({ errors: [{ code: 'VALIDATION', message: path ? message : 'path is required.' }] }, 400);
  }
  const compiled = await buildService(c).getCompiled(c.req.param('name'));
  if (!compiled) {
    return c.json({ errors: [{ code: 'NOT_FOUND', message: 'Collection not found.' }] }, 404);
  }
  const field = compiled.fields.find((f) => f.name === segments[0]);
  if (!field) {
    return c.json({ errors: [{ code: 'NOT_FOUND', message: `Field "${segments[0]}" not found.` }] }, 404);
  }
  const declared = segments.length === 1 ? castKindForFieldType(field.type) : null;
  const cast = (castParam as CastKind | undefined) ?? declared;
  if (!cast) {
    return c.json(
      { errors: [{ code: 'VALIDATION', message: 'cast is required for nested or json paths (numeric, boolean, timestamp, text).' }] },
      400,
    );
  }
  const data = buildJsonPathIndexAdvice({
    collectionId: compiled.id,
    collectionName: compiled.name,
    segments,
    cast,
  });
  return c.json({ data });
});

// ---------- Diff and atomic schema update ----------

collectionsRouter.post('/diff', async (c) => {
  const denied = await requireSchemaPermission(c, 'schema:read');
  if (denied) return denied;
  const body = await c.req.json<{ name?: string }>();
  const { name } = body;
  if (!name) {
    return c.json({ errors: [{ code: 'VALIDATION', message: 'name is required' }] }, 400);
  }
  const parsed = schemaInputSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      { errors: parsed.error.issues.map((i) => ({ code: 'VALIDATION', message: i.message })) },
      400,
    );
  }
  try {
    const data = await buildService(c).diffSchema(name, parsed.data as never);
    return c.json({ data });
  } catch (err) {
    const { status, body } = toError(err);
    return c.json(body, status as 400);
  }
});

collectionsRouter.put('/:name/schema', async (c) => {
  const denied = await requireSchemaPermission(c, 'schema:migrate');
  if (denied) return denied;
  const parsed = schemaInputSchema.safeParse(await c.req.json());
  if (!parsed.success) {
    return c.json(
      { errors: parsed.error.issues.map((i) => ({ code: 'VALIDATION', message: i.message })) },
      400,
    );
  }
  try {
    const data = await buildService(c).updateSchema(c.req.param('name'), parsed.data as never);
    return c.json({ data });
  } catch (err) {
    const { status, body } = toError(err);
    return c.json(body, status as 400);
  }
});
