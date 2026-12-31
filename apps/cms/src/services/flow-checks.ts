/**
 * Read-only checks of the flows of one site (E06), shared by the doctor
 * (`flow-doctor.ts`) and the feature descriptor (`modules/flows`), so both
 * report the same codes. Light on purpose: no harness, router or email code.
 * Every query filters on `siteId`; results hold counts, never site content.
 */
import { analyzeFlowUpgrade, type FlowUpgradeFinding } from '@lumibase/contracts/schemas';
import { flowMailSends, flows, settings, type Database } from '@lumibase/database';
import { and, count, eq, lt } from 'drizzle-orm';
import { FLOWS_MAIL_SETTING_KEY, validateFlowMailSetting } from './flow-mail-policy';

export type FlowCheckOutcome =
  | { status: 'pass'; data?: Record<string, number | string | boolean | null> }
  | { status: 'fail' | 'warn'; code: string; message: string; data?: Record<string, number | string | boolean | null> };

export interface FlowUpgradeEntry {
  id: string;
  name: string;
  status: string;
  updatedAt: Date;
  findings: FlowUpgradeFinding[];
}

/** Every flow of the site that has something to look at after an upgrade. */
export async function flowUpgradeReport(db: Database, siteId: string): Promise<FlowUpgradeEntry[]> {
  const rows = await db
    .select({ id: flows.id, name: flows.name, status: flows.status, updatedAt: flows.updatedAt, graph: flows.graph })
    .from(flows)
    .where(eq(flows.siteId, siteId))
    .orderBy(flows.name, flows.id);
  return rows
    .map(({ graph, ...flow }) => ({ ...flow, findings: analyzeFlowUpgrade(graph) }))
    .filter((flow) => flow.findings.length > 0);
}

const tally = (report: FlowUpgradeEntry[], wanted: (f: FlowUpgradeFinding) => boolean) => {
  const hits = report.map((flow) => flow.findings.filter(wanted).length).filter((n) => n > 0);
  return { flows: hits.length, nodes: hits.reduce((sum, n) => sum + n, 0) };
};

/** Active flows whose `mail` step names no body: they start to fail once mail is switched on. */
export function checkLegacyMailNodes(report: FlowUpgradeEntry[]): FlowCheckOutcome {
  const data = tally(report.filter((f) => f.status === 'active'), (f) => f.code === 'MAIL_LEGACY_NODE');
  return data.nodes === 0
    ? { status: 'pass', data }
    : {
        status: 'warn', code: 'MAIL_LEGACY_NODE', data,
        message: 'Send Mail steps without a body fail with FLOW_MAIL_BODY_REQUIRED once flows.mail is on.',
      };
}

/** Conditions stored without branches, and graphs in the old canvas shape. */
export function checkLegacyConditions(report: FlowUpgradeEntry[]): FlowCheckOutcome {
  const data = tally(report, (f) => f.code !== 'MAIL_LEGACY_NODE');
  return data.nodes === 0
    ? { status: 'pass', data }
    : {
        status: 'warn', code: 'CONDITION_LEGACY', data,
        message: 'Condition steps without branches go the same way for true and false. Choose per step; nothing is changed for you.',
      };
}

const MAIL_UNFINISHED_AFTER_MS = 60 * 60 * 1000;

/** Sends claimed but never settled: the process stopped in between. They are not sent again. */
export async function checkUnfinishedMail(db: Database, siteId: string, now: Date): Promise<FlowCheckOutcome> {
  const [row] = await db
    .select({ n: count() })
    .from(flowMailSends)
    .where(
      and(
        eq(flowMailSends.siteId, siteId),
        eq(flowMailSends.status, 'sending'),
        lt(flowMailSends.createdAt, new Date(now.getTime() - MAIL_UNFINISHED_AFTER_MS)),
      ),
    );
  const data = { sending: row?.n ?? 0 };
  return data.sending === 0
    ? { status: 'pass', data }
    : {
        status: 'warn', code: 'FLOW_MAIL_UNFINISHED', data,
        message: 'Some mails were started and never confirmed. They may or may not have been delivered, and are not sent again.',
      };
}

/** The stored `flowsMail` value: a malformed field is read as its tightest value, which blocks mail. */
export async function checkMailPolicy(db: Database, siteId: string): Promise<FlowCheckOutcome> {
  const [row] = await db
    .select({ value: settings.value })
    .from(settings)
    .where(and(eq(settings.siteId, siteId), eq(settings.key, FLOWS_MAIL_SETTING_KEY)))
    .limit(1);
  return !row || validateFlowMailSetting(row.value) === null
    ? { status: 'pass' }
    : {
        status: 'warn', code: 'FLOW_MAIL_POLICY_INVALID',
        message: 'The stored flowsMail setting has an invalid field. That field is read as its tightest value.',
      };
}
