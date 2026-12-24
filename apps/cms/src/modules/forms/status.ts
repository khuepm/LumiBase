import { and, eq, sql } from 'drizzle-orm';
import { formDefinitions, formSubmissions, type Database } from '@lumibase/database';
import { rateLimiterFallbackStatus, type KeyProvider, type RateLimiterProvider } from '@lumibase/runtime';
import type { AppEnv } from '../../env';
import { consumeRateLimit } from '../../middleware/rate-limit-helper';
import { EmailService } from '../../services/email/email-service';
import { hasEncryption } from './capabilities';
import { challengeConfig } from './challenge';
import { dueWhere } from './due';
import { challengeFinding, emailFinding, encryptionFinding, routingFinding, type Finding } from './status-checks';

/** Can forms be switched on here, and do they work? One answer for REST and for agents (E07 R6). */

export type CheckStatus = 'ok' | 'warn' | 'fail';
export interface FormsCheck {
  id: 'release' | 'site' | 'migration' | 'rate_limiter' | 'encryption' | 'challenge' | 'email' | 'client_ip' | 'routing';
  status: CheckStatus;
  code: string | null;
  message: string | null;
}
export interface FormsCounts {
  forms: { draft: number; active: number; closed: number };
  submissions: { received: number; processed: number; spam: number };
  routingDue: number;
  notifyFailed: number;
}
export interface FormsStatus {
  released: boolean;
  enabled: boolean;
  /** The worst of `checks`. */
  status: CheckStatus;
  checks: FormsCheck[];
  /** `null` while the tables are missing. */
  counts: FormsCounts | null;
}

export interface FormsStatusDeps {
  db: Database;
  siteId: string;
  keys?: KeyProvider;
  rateLimiter?: RateLimiterProvider;
  env: AppEnv['Bindings'] | undefined;
  flag: { released: boolean; enabled: boolean };
  /** As the limits of this request would see it; `unknown` when it cannot be told. */
  clientIp: string;
  now?: Date;
}

const check = (id: FormsCheck['id'], bad: 'warn' | 'fail', finding: Finding): FormsCheck =>
  finding ? { id, status: bad, ...finding } : { id, status: 'ok', code: null, message: null };

async function tablesExist(db: Database): Promise<boolean> {
  const result: unknown = await db.execute(sql`select to_regclass('lumibase_form_definitions') is not null as "exists"`);
  const rows = (result as { rows?: unknown[] }).rows ?? (result as unknown[]);
  return (rows[0] as { exists?: boolean } | undefined)?.exists === true;
}

/** Takes one unit of a key nothing else uses. Writes no data of the site. */
async function rateLimiterFinding(limiter: RateLimiterProvider | undefined, siteId: string): Promise<Finding> {
  const before = rateLimiterFallbackStatus().memoryFallbackCount;
  const { status } = await consumeRateLimit(limiter, `rl:forms:status:${siteId}`, 1_000_000, 60);
  if (status === 'unavailable') return { code: 'RATE_LIMIT_UNAVAILABLE', message: 'The rate limiter does not answer. Public forms refuse every submission until it does.' };
  if (rateLimiterFallbackStatus().memoryFallbackCount > before) {
    return { code: 'RATE_LIMIT_NOT_SHARED', message: 'The rate limiter counts in the memory of each instance, so the limits of public forms do not hold. Configure the shared counter.' };
  }
  return null;
}

async function readCounts(db: Database, siteId: string, now: Date): Promise<FormsCounts> {
  const n = sql<number>`count(*)::int`;
  const [forms, submissions, [due], [failed]] = await Promise.all([
    db.select({ status: formDefinitions.status, n }).from(formDefinitions).where(eq(formDefinitions.siteId, siteId)).groupBy(formDefinitions.status),
    db.select({ status: formSubmissions.status, n }).from(formSubmissions).where(eq(formSubmissions.siteId, siteId)).groupBy(formSubmissions.status),
    db.select({ n }).from(formSubmissions).where(and(eq(formSubmissions.siteId, siteId), dueWhere(now))),
    db.select({ n }).from(formSubmissions).where(and(eq(formSubmissions.siteId, siteId), eq(formSubmissions.notifyStatus, 'failed'))),
  ]);
  const of = (rows: Array<{ status: string; n: number }>, status: string) => Number(rows.find((r) => r.status === status)?.n ?? 0);
  return {
    forms: { draft: of(forms, 'draft'), active: of(forms, 'active'), closed: of(forms, 'closed') },
    submissions: { received: of(submissions, 'received'), processed: of(submissions, 'processed'), spam: of(submissions, 'spam') },
    routingDue: Number(due?.n ?? 0),
    notifyFailed: Number(failed?.n ?? 0),
  };
}

export async function formsStatus(deps: FormsStatusDeps): Promise<FormsStatus> {
  const { db, siteId, flag } = deps;
  const now = deps.now ?? new Date();
  const env = deps.env ?? ({} as AppEnv['Bindings']);
  const migrated = await tablesExist(db);
  const checks: FormsCheck[] = [
    check('release', 'fail', flag.released ? null : { code: 'FORMS_NOT_RELEASED', message: 'Forms are not released on this deployment. An operator releases them with LUMIBASE_RELEASE_FLAGS=forms=on.' }),
    check('site', 'warn', flag.enabled ? null : { code: 'FORMS_DISABLED', message: 'Forms are switched off for this site. A site admin switches them on under release flags.' }),
    check('migration', 'fail', migrated ? null : { code: 'FORMS_MIGRATION_MISSING', message: 'The tables of forms do not exist. Run the database migrations.' }),
    check('rate_limiter', 'fail', await rateLimiterFinding(deps.rateLimiter, siteId)),
    check('encryption', 'warn', encryptionFinding(await hasEncryption(deps.keys))),
    check('client_ip', 'warn', deps.clientIp === 'unknown' ? { code: 'CLIENT_IP_UNKNOWN', message: 'The address of this request is unknown, so all visitors share one limit. Set LUMIBASE_TRUSTED_PROXIES to the proxies in front of the CMS.' } : null),
  ];
  let counts: FormsCounts | null = null;
  if (migrated) {
    checks.push(
      check('challenge', 'warn', await challengeFinding(deps, challengeConfig(env) !== null)),
      check('email', 'warn', await emailFinding(deps, EmailService.fromEnv(env) !== null)),
      // While the site is off its submissions wait on purpose (R4).
      check('routing', 'warn', flag.enabled ? await routingFinding(deps, now) : null),
    );
    counts = await readCounts(db, siteId, now);
  }
  const worst = (['fail', 'warn'] as const).find((s) => checks.some((c) => c.status === s)) ?? 'ok';
  return { released: flag.released, enabled: flag.enabled, status: worst, checks, counts };
}
