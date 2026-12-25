/**
 * Who a flow may write to and how much (E06, B243): the `flowsMail` site
 * setting under the platform ceilings
 *   FLOW_MAIL_SITE_RECIPIENTS_PER_DAY    recipients per site per UTC day   (500)
 *   FLOW_MAIL_FLOW_RECIPIENTS_PER_HOUR   recipients per flow per clock hour (60)
 * A site can only tighten them. `0` is a kill switch.
 *
 * Light on purpose (no router, no email code): the settings write guard, the
 * doctor and the feature descriptor import it.
 */
import { settings, type Database } from '@lumibase/database';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { readBound } from './decision-provider';
import { checkSiteLimits, parseSiteLimits } from './quota-ledger';

/** `lumibase_settings` key of the policy. */
export const FLOWS_MAIL_SETTING_KEY = 'flowsMail';
/** Release flag of the sending `mail` node. */
export const FLOWS_MAIL_FLAG = 'flows.mail';

/** Most recipients one `mail` node may ever address, whatever a site sets. */
export const FLOW_MAIL_MAX_RECIPIENTS = 50;
export const FLOW_MAIL_MAX_ALLOWED = 100;

export interface FlowMailCeilings {
  recipientsPerDay: number;
  perFlowRecipientsPerHour: number;
}

export interface FlowMailPolicy extends FlowMailCeilings {
  /** Addresses, or `@domain` entries, allowed besides the site's own users. Lower case. */
  allowedRecipients: string[];
  maxRecipientsPerSend: number;
}

export const DEFAULT_FLOW_MAIL_POLICY: Readonly<FlowMailPolicy> = {
  allowedRecipients: [],
  maxRecipientsPerSend: 10,
  recipientsPerDay: 500,
  perFlowRecipientsPerHour: 60,
};

const NUMBER_MINIMUMS = { maxRecipientsPerSend: 1, recipientsPerDay: 0, perFlowRecipientsPerHour: 0 } as const;

/** One plain address: no display name, list, comment or control character. */
const plainEmail = z.email().max(254);
export function isPlainEmail(value: string): boolean {
  return plainEmail.safeParse(value).success;
}

/** An allow-list entry: a whole address or `@` and one exact domain. No wildcard. */
export function isAllowedRecipientEntry(entry: unknown): entry is string {
  if (typeof entry !== 'string' || entry !== entry.toLowerCase()) return false;
  return isPlainEmail(entry.startsWith('@') ? `x${entry}` : entry);
}

export function flowMailCeilingsFromEnv(env: Readonly<Record<string, unknown>> | undefined): FlowMailCeilings {
  const read = (key: string) => (typeof env?.[key] === 'string' ? (env[key] as string) : undefined);
  const d = DEFAULT_FLOW_MAIL_POLICY;
  return {
    recipientsPerDay: readBound(
      read('FLOW_MAIL_SITE_RECIPIENTS_PER_DAY'), d.recipientsPerDay, 0, 1_000_000, 'FLOW_MAIL_SITE_RECIPIENTS_PER_DAY',
    ),
    perFlowRecipientsPerHour: readBound(
      read('FLOW_MAIL_FLOW_RECIPIENTS_PER_HOUR'), d.perFlowRecipientsPerHour, 0, 100_000, 'FLOW_MAIL_FLOW_RECIPIENTS_PER_HOUR',
    ),
  };
}

/** Splits the list from the numbers, which `quota-ledger` reads and checks. */
function split(value: unknown): { list: unknown; numbers: unknown } {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return { list: undefined, numbers: value };
  const { allowedRecipients: list, ...numbers } = value as Record<string, unknown>;
  return { list, numbers };
}

/** The policy in force. A malformed field reads as its tightest value; it never widens anything. */
export function resolveFlowMailPolicy(value: unknown, ceilings: FlowMailCeilings): FlowMailPolicy {
  const { list, numbers } = split(value);
  const own = parseSiteLimits(numbers, NUMBER_MINIMUMS, 'flow-mail', FLOWS_MAIL_SETTING_KEY);
  const entries = Array.isArray(list) ? list.slice(0, FLOW_MAIL_MAX_ALLOWED).filter(isAllowedRecipientEntry) : [];
  return {
    allowedRecipients: entries,
    maxRecipientsPerSend: Math.min(own.maxRecipientsPerSend ?? DEFAULT_FLOW_MAIL_POLICY.maxRecipientsPerSend, FLOW_MAIL_MAX_RECIPIENTS),
    recipientsPerDay: Math.min(own.recipientsPerDay ?? ceilings.recipientsPerDay, ceilings.recipientsPerDay),
    perFlowRecipientsPerHour: Math.min(
      own.perFlowRecipientsPerHour ?? ceilings.perFlowRecipientsPerHour, ceilings.perFlowRecipientsPerHour,
    ),
  };
}

export async function readFlowMailPolicy(
  db: Database,
  siteId: string,
  env: Readonly<Record<string, unknown>> | undefined,
): Promise<FlowMailPolicy> {
  const [row] = await db
    .select({ value: settings.value })
    .from(settings)
    .where(and(eq(settings.siteId, siteId), eq(settings.key, FLOWS_MAIL_SETTING_KEY)))
    .limit(1);
  return resolveFlowMailPolicy(row?.value ?? {}, flowMailCeilingsFromEnv(env));
}

/** Write-time check of the shape: what the reader would have to tighten is refused instead. */
export function validateFlowMailSetting(value: unknown): string | null {
  const { list, numbers } = split(value);
  const problem = checkSiteLimits(numbers, NUMBER_MINIMUMS, FLOWS_MAIL_SETTING_KEY);
  if (problem) return problem;
  if (list === undefined) return null;
  if (!Array.isArray(list) || list.length > FLOW_MAIL_MAX_ALLOWED || !list.every(isAllowedRecipientEntry)) {
    return `${FLOWS_MAIL_SETTING_KEY}.allowedRecipients must be a list of at most ${FLOW_MAIL_MAX_ALLOWED} lower-case addresses or "@domain" entries, without wildcards.`;
  }
  return null;
}

/** A limit above the platform's, or `null`. Without `env` only the fixed ceiling is known; the reader clamps anyway. */
export function flowMailSettingAboveCeiling(value: unknown, env: Readonly<Record<string, unknown>> | undefined): string | null {
  const numbers = split(value).numbers as Partial<Record<keyof typeof NUMBER_MINIMUMS, number>>;
  const ceilings = { maxRecipientsPerSend: FLOW_MAIL_MAX_RECIPIENTS, ...(env ? flowMailCeilingsFromEnv(env) : {}) };
  for (const [field, ceiling] of Object.entries(ceilings)) {
    const own = numbers[field as keyof typeof NUMBER_MINIMUMS];
    if (own !== undefined && own > ceiling) {
      return `${FLOWS_MAIL_SETTING_KEY}.${field} may only lower the platform limit (${ceiling}).`;
    }
  }
  return null;
}
