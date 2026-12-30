/**
 * Flows doctor (E06, Req 8): preflight, verify and upgrade report of one site
 * in one read-only answer. REST (`GET /flows/doctor`) and the `checkFlows`
 * skill return the same payload.
 */
import { flowRuns, type Database } from '@lumibase/database';
import type { CacheProvider } from '@lumibase/runtime';
import { and, count, eq, lt, sql } from 'drizzle-orm';
import { formatSafeError } from '@lumibase/contracts/utils';
import type { AppEnv } from '../env';
import { resolveStoredSiteFlags } from '../modules/release-flags/gate';
import { loadSiteReleaseValues } from '../modules/release-flags/service';
import { EmailService } from './email/email-service';
import { environmentNotificationsAllowed } from './environments/isolation';
import {
  checkLegacyConditions,
  checkLegacyMailNodes,
  checkMailPolicy,
  checkUnfinishedMail,
  flowUpgradeReport,
  type FlowCheckOutcome,
  type FlowUpgradeEntry,
} from './flow-checks';
import { FLOWS_MAIL_FLAG, readFlowMailPolicy } from './flow-mail-policy';
import { flowRunLeaseMs } from './flow-run-service';

export const FLOW_UPGRADE_REPORT_MAX = 200;
const PENDING_STALE_MS = 60 * 60 * 1000;

export interface FlowDoctorCheck {
  id: string;
  status: 'pass' | 'warn' | 'fail' | 'off';
  code?: string;
  message?: string;
  detail?: Record<string, unknown>;
}

export interface FlowDoctorReport {
  /** No check failed. A switched-off feature is not a failure. */
  ok: boolean;
  checks: FlowDoctorCheck[];
  upgrade: { flows: FlowUpgradeEntry[]; truncated: boolean };
}

export interface FlowDoctorDeps {
  db: Database;
  siteId: string;
  /** Full bindings of the deployment (Workers) or `process.env`-like record. */
  env: Readonly<Record<string, unknown>> | undefined;
  cache?: CacheProvider;
  now?: Date;
}

const E06_TABLES = ['lumibase_flow_revisions', 'lumibase_flow_mail_sends'];

export async function runFlowDoctor(deps: FlowDoctorDeps): Promise<FlowDoctorReport> {
  const { db, siteId, cache } = deps;
  const env = deps.env ?? {};
  const now = deps.now ?? new Date();
  const checks: FlowDoctorCheck[] = [];
  const add = (id: string, outcome: FlowCheckOutcome) => {
    const { data, ...rest } = outcome;
    checks.push({ id, ...rest, ...(data ? { detail: data } : {}) });
  };

  // The switch, and what the rest of the mail checks weigh against it: a
  // missing transport only fails a site that wants to send.
  const values = await loadSiteReleaseValues(db, cache, siteId);
  const flag = (await resolveStoredSiteFlags(db, { [FLOWS_MAIL_FLAG]: values[FLOWS_MAIL_FLAG] === true })).get(FLOWS_MAIL_FLAG);
  const mailOn = flag?.enabled === true;
  const detail = {
    released: flag?.released === true,
    siteEnabled: values[FLOWS_MAIL_FLAG] === true,
    changeableBy: flag?.released === true ? 'site-admin' : 'operator',
  };
  checks.push(mailOn ? { id: 'mail.flag', status: 'pass', detail } : { id: 'mail.flag', status: 'off', code: 'FLOW_MAIL_DISABLED', detail });
  const problem = mailOn ? 'fail' : 'warn';

  add('mail.environment', (await environmentNotificationsAllowed(db, siteId))
    ? { status: 'pass' }
    : { status: 'warn', code: 'FLOW_MAIL_ENVIRONMENT', message: 'This site is a Content Environment with notifications off: Send Mail steps are skipped.' });

  const email = EmailService.fromEnv(env as unknown as AppEnv['Bindings']);
  add('mail.transport', email
    ? { status: 'pass', data: { transport: email.transportKind } }
    : { status: problem, code: 'FLOW_MAIL_NOT_CONFIGURED', message: 'This deployment has no email transport (LUMIBASE_SMTP_URL, or LUMIBASE_MAIL_ENABLED is false).' });
  add('mail.from', typeof env['LUMIBASE_MAIL_FROM'] === 'string' && env['LUMIBASE_MAIL_FROM'] !== ''
    ? { status: 'pass' }
    : { status: 'warn', code: 'FLOW_MAIL_FROM_DEFAULT', message: 'LUMIBASE_MAIL_FROM is not set. Mail providers usually refuse the built-in sender address.' });
  add('mail.quota', (await cacheAnswers(cache, siteId))
    ? { status: 'pass' }
    : { status: problem, code: 'FLOW_MAIL_QUOTA_UNAVAILABLE', message: 'Recipients cannot be counted without the cache, so no mail is sent.' });

  const policy = await readFlowMailPolicy(db, siteId, env);
  const { allowedRecipients, ...limits } = policy;
  const stored = await checkMailPolicy(db, siteId);
  add('mail.policy', { ...stored, data: { allowedRecipients: allowedRecipients.length, ...limits } });

  const missing: string[] = [];
  for (const table of E06_TABLES) {
    const found = await db.execute(sql`SELECT to_regclass(${`public.${table}`}) IS NOT NULL AS ok`);
    const rows = (Array.isArray(found) ? found : (found as { rows: unknown[] }).rows) as Array<{ ok: boolean }>;
    if (rows[0]?.ok !== true) missing.push(table);
  }
  add('schema.tables', missing.length === 0
    ? { status: 'pass' }
    : { status: 'fail', code: 'FLOW_TABLES_MISSING', message: `Run the database migrations: ${missing.join(', ')} not found.` });
  if (missing.length === 0) add('mail.unfinished', await checkUnfinishedMail(db, siteId, now));

  const report = await flowUpgradeReport(db, siteId);
  add('mail.legacyNodes', checkLegacyMailNodes(report));
  add('upgrade.conditions', checkLegacyConditions(report));

  const older = async (status: 'running' | 'pending', ms: number) => {
    const since = status === 'running' ? sql`coalesce(${flowRuns.startedAt}, ${flowRuns.createdAt})` : sql`${flowRuns.createdAt}`;
    const [row] = await db
      .select({ n: count() })
      .from(flowRuns)
      .where(and(eq(flowRuns.siteId, siteId), eq(flowRuns.status, status), lt(since, sql`${new Date(now.getTime() - ms).toISOString()}::timestamp`)));
    return row?.n ?? 0;
  };
  const stale = {
    running: await older('running', flowRunLeaseMs(env as Record<string, string | undefined>)),
    pending: await older('pending', PENDING_STALE_MS),
  };
  add('runs.stale', stale.running + stale.pending === 0
    ? { status: 'pass', data: stale }
    : { status: 'warn', code: 'FLOW_RUNS_STALE', data: stale, message: 'Some runs never ended. The hourly sweep closes running ones; pending ones were never picked up by a worker.' });

  return {
    ok: checks.every((check) => check.status !== 'fail'),
    checks,
    upgrade: { flows: report.slice(0, FLOW_UPGRADE_REPORT_MAX), truncated: report.length > FLOW_UPGRADE_REPORT_MAX },
  };
}

/** A read, not a counter bump: the doctor changes nothing. */
async function cacheAnswers(cache: CacheProvider | undefined, siteId: string): Promise<boolean> {
  if (!cache) return false;
  try {
    await cache.get(`fm:${siteId}:doctor`);
    return true;
  } catch (err) {
    console.warn('[flow-doctor] cache unavailable', formatSafeError(err));
    return false;
  }
}
