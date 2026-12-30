import { z } from 'zod';
import { FORM_SUBMISSION_STATUSES, FormCreateSchema, FormSettingsSchema } from '../schemas/forms';

/**
 * Agent tool contracts for forms (#870, E07 R7): the same definition REST
 * accepts, so an approval shows the whole change. `patch` validates here and is
 * parsed again by the service, which keeps only the keys the caller sent.
 */

/** Form id or key. */
const form = z.string().min(1).max(64);

/** Most submissions one `listFormSubmissions` call returns; a larger `limit` is lowered to it. */
export const FORM_TOOL_SUBMISSION_LIMIT = 20;

export const FormToolSchemas = {
  listForms: z.object({}).strict(),
  createForm: FormCreateSchema,
  updateForm: z
    .object({
      form,
      /** `updatedAt` as `listForms` returned it: the change applies to that version or not at all. */
      expectedUpdatedAt: z.string().datetime(),
      patch: FormCreateSchema.extend({ settings: FormSettingsSchema.partial() }).partial(),
    })
    .strict(),
  listFormSubmissions: z
    .object({
      form,
      status: z.enum(FORM_SUBMISSION_STATUSES).optional(),
      cursor: z.string().min(1).max(200).optional(),
      limit: z.number().int().min(1).max(100).optional(),
    })
    .strict(),
} as const satisfies Record<string, z.ZodType>;

export const FORM_TOOL_NAMES = Object.keys(FormToolSchemas) as Array<keyof typeof FormToolSchemas>;
