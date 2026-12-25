import { settings, type Database } from '@lumibase/database';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';

export const SITE_DOCTOR_SETTINGS_KEY = 'siteDoctor';

export const siteDoctorFields = {
  sloThreshold: z.number().int().min(1).max(100),
  alertMinSeverity: z.enum(['blocker', 'warning']),
  alertsPerHour: z.number().int().min(0).max(60),
  mutedCodes: z.array(z.string().max(100)).max(50),
};

export interface SiteDoctorSettings {
  readonly sloThreshold: number;
  readonly alertMinSeverity: 'blocker' | 'warning';
  readonly alertsPerHour: number;
  readonly mutedCodes: readonly string[];
}

export const SITE_DOCTOR_DEFAULTS: SiteDoctorSettings = {
  sloThreshold: 90,
  alertMinSeverity: 'blocker',
  alertsPerHour: 6,
  mutedCodes: [],
};

/** Each field on its own: one malformed value does not reset the others. */
export function parseSiteDoctorSettings(value: unknown): SiteDoctorSettings {
  const stored = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>;
  const valid = Object.entries(siteDoctorFields).flatMap(([key, schema]) => {
    const parsed = schema.safeParse(stored[key]);
    return parsed.success ? [[key, parsed.data]] : [];
  });
  return { ...SITE_DOCTOR_DEFAULTS, ...Object.fromEntries(valid) };
}

export async function readSiteDoctorSettings(db: Database, siteId: string): Promise<SiteDoctorSettings> {
  const [row] = await db
    .select({ value: settings.value })
    .from(settings)
    .where(and(eq(settings.siteId, siteId), eq(settings.key, SITE_DOCTOR_SETTINGS_KEY)))
    .limit(1);
  return parseSiteDoctorSettings(row?.value);
}
