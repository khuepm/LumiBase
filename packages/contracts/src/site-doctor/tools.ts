import { z } from 'zod';

/** Agent tools of the site doctor, for site admins. No argument: an agent cannot ask for a probe that costs money. */
export const SiteDoctorToolSchemas = {
  diagnoseSite: z.object({}).strict(),
} as const satisfies Record<string, z.ZodType>;

export const SITE_DOCTOR_TOOL_NAMES = Object.keys(SiteDoctorToolSchemas) as (keyof typeof SiteDoctorToolSchemas)[];
