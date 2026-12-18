/**
 * Site setting `auth.anonymous`: whether visitors of this site may create an
 * anonymous (guest) account, and how long a never-upgraded one lives.
 *
 *   {
 *     "enabled": true,               // default false: no guest accounts
 *     "ttlHours": 168,               // lifetime of a never-upgraded guest (1–2160, default 7 days)
 *     "maxPerIpPerHour": 10          // sign-ups per client IP per hour (1–1000, default 10)
 *   }
 *
 * Validated on write through the settings store (`settings-write-guard.ts`)
 * and again on read, where anything absent or invalid reads as disabled:
 * guest accounts are opt-in, so a broken value must never turn them on.
 */
import { and, eq } from 'drizzle-orm';
import { scopeSite, settings, type Database } from '@lumibase/database';

export const ANONYMOUS_SETTING_KEY = 'auth.anonymous';

export const ANONYMOUS_DEFAULT_TTL_HOURS = 168;
export const ANONYMOUS_MAX_TTL_HOURS = 2160;
export const ANONYMOUS_DEFAULT_MAX_PER_IP_PER_HOUR = 10;

export interface AnonymousPolicy {
  enabled: boolean;
  ttlHours: number;
  maxPerIpPerHour: number;
}

export const ANONYMOUS_OFF: AnonymousPolicy = Object.freeze({
  enabled: false,
  ttlHours: ANONYMOUS_DEFAULT_TTL_HOURS,
  maxPerIpPerHour: ANONYMOUS_DEFAULT_MAX_PER_IP_PER_HOUR,
});

const KNOWN_KEYS = new Set(['enabled', 'ttlHours', 'maxPerIpPerHour']);

export type AnonymousValidation = { ok: true; policy: AnonymousPolicy } | { ok: false; problem: string };

function intIn(value: unknown, min: number, max: number): boolean {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

/** Strict validation, used on write. */
export function validateAnonymousSetting(value: unknown): AnonymousValidation {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, problem: `${ANONYMOUS_SETTING_KEY} must be an object.` };
  }
  const v = value as Record<string, unknown>;
  for (const key of Object.keys(v)) {
    if (!KNOWN_KEYS.has(key)) return { ok: false, problem: `${ANONYMOUS_SETTING_KEY}: unknown field "${key}".` };
  }
  if (typeof v.enabled !== 'boolean') return { ok: false, problem: `${ANONYMOUS_SETTING_KEY}.enabled must be a boolean.` };
  if (v.ttlHours !== undefined && !intIn(v.ttlHours, 1, ANONYMOUS_MAX_TTL_HOURS)) {
    return { ok: false, problem: `${ANONYMOUS_SETTING_KEY}.ttlHours must be an integer from 1 to ${ANONYMOUS_MAX_TTL_HOURS}.` };
  }
  if (v.maxPerIpPerHour !== undefined && !intIn(v.maxPerIpPerHour, 1, 1000)) {
    return { ok: false, problem: `${ANONYMOUS_SETTING_KEY}.maxPerIpPerHour must be an integer from 1 to 1000.` };
  }
  return {
    ok: true,
    policy: {
      enabled: v.enabled,
      ttlHours: (v.ttlHours as number | undefined) ?? ANONYMOUS_DEFAULT_TTL_HOURS,
      maxPerIpPerHour: (v.maxPerIpPerHour as number | undefined) ?? ANONYMOUS_DEFAULT_MAX_PER_IP_PER_HOUR,
    },
  };
}

/** Lenient read: absent or invalid reads as disabled. */
export function parseAnonymousSetting(value: unknown): AnonymousPolicy {
  if (value === undefined || value === null) return ANONYMOUS_OFF;
  const result = validateAnonymousSetting(value);
  return result.ok ? result.policy : ANONYMOUS_OFF;
}

/** The site's policy; a read failure reads as disabled (fail closed: no guest accounts). */
export async function loadAnonymousPolicy(db: Database, siteId: string | undefined): Promise<AnonymousPolicy> {
  if (!siteId) return ANONYMOUS_OFF;
  try {
    const [row] = await db
      .select({ value: settings.value })
      .from(settings)
      .where(and(scopeSite(settings.siteId, siteId), eq(settings.key, ANONYMOUS_SETTING_KEY)))
      .limit(1);
    return parseAnonymousSetting(row?.value);
  } catch {
    return ANONYMOUS_OFF;
  }
}
