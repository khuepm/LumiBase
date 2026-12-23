/**
 * Hard caps on flow runs that start without a person (security hardening,
 * extension and flow tools): event, schedule and webhook runs.
 *
 * Nothing stops a flow from triggering itself: an event flow whose `http` step
 * writes an item through the CMS's own public API fires the same event again,
 * and a webhook flow can call its own trigger URL. There is no reliable hop
 * marker across an HTTP round trip, so instead of detecting the loop this caps
 * how often it can turn:
 *   FLOW_RUNS_PER_MINUTE     runs of one flow per clock minute     (60)
 *   FLOW_SITE_RUNS_PER_HOUR  unattended runs per site per clock hour (3000)
 * A loop then costs at most that many runs before it stalls, and one site's
 * flood cannot fill the shared `flow-events` queue for every other tenant.
 *
 * Counters are the runtime's atomic `CacheProvider.increment` (`quota-ledger.ts`),
 * keyed `fq:{siteId}:…` so each site has its own. Unavailable accounting fails
 * closed (the run is refused). `0` is a kill switch.
 */
import type { CacheProvider } from '@lumibase/runtime';
import { readBound } from './decision-provider';
import { HOUR_MS, secondsUntil, takeQuotaCounters } from './quota-ledger';

const MINUTE_MS = 60_000;

export interface FlowRunQuota {
  perFlowPerMinute: number;
  perSitePerHour: number;
}

export const DEFAULT_FLOW_RUN_QUOTA: FlowRunQuota = { perFlowPerMinute: 60, perSitePerHour: 3_000 };

export function flowRunQuotaFromEnv(env: Readonly<Record<string, string | undefined>> | undefined): FlowRunQuota {
  const d = DEFAULT_FLOW_RUN_QUOTA;
  return {
    perFlowPerMinute: readBound(env?.FLOW_RUNS_PER_MINUTE, d.perFlowPerMinute, 0, 100_000, 'FLOW_RUNS_PER_MINUTE'),
    perSitePerHour: readBound(env?.FLOW_SITE_RUNS_PER_HOUR, d.perSitePerHour, 0, 10_000_000, 'FLOW_SITE_RUNS_PER_HOUR'),
  };
}

export type FlowRunAdmission =
  | { admitted: true }
  | { admitted: false; code: 'FLOW_RUN_RATE_LIMITED' | 'FLOW_RUN_QUOTA_UNAVAILABLE'; message: string; retryAfterSeconds?: number };

class Refused extends Error {
  constructor(readonly admission: Extract<FlowRunAdmission, { admitted: false }>) {
    super(admission.message);
  }
}

/** Takes one run from the flow's and the site's counters, or says why not. Never throws. */
export async function admitFlowRun(
  cache: CacheProvider | undefined,
  siteId: string,
  flowId: string,
  env: Readonly<Record<string, string | undefined>> | undefined,
  now: number = Date.now(),
): Promise<FlowRunAdmission> {
  const unavailable = () => new Refused({ admitted: false, code: 'FLOW_RUN_QUOTA_UNAVAILABLE', message: 'Flow run accounting is unavailable.' });
  if (!cache) return unavailable().admission;
  const quota = flowRunQuotaFromEnv(env);
  const minute = Math.floor(now / MINUTE_MS);
  const hour = Math.floor(now / HOUR_MS);
  try {
    await takeQuotaCounters(
      cache,
      [
        {
          key: `fq:${siteId}:flow:${encodeURIComponent(flowId)}:${minute}`,
          by: 1,
          limit: quota.perFlowPerMinute,
          ttlSeconds: 180,
          exceeded: () => new Refused({
            admitted: false,
            code: 'FLOW_RUN_RATE_LIMITED',
            message: `This flow reached its limit of ${quota.perFlowPerMinute} runs per minute.`,
            retryAfterSeconds: secondsUntil(now, (minute + 1) * MINUTE_MS),
          }),
        },
        {
          key: `fq:${siteId}:run:${hour}`,
          by: 1,
          limit: quota.perSitePerHour,
          ttlSeconds: HOUR_MS / 1000 + 600,
          exceeded: () => new Refused({
            admitted: false,
            code: 'FLOW_RUN_RATE_LIMITED',
            message: `This site reached its limit of ${quota.perSitePerHour} unattended flow runs per hour.`,
            retryAfterSeconds: secondsUntil(now, (hour + 1) * HOUR_MS),
          }),
        },
      ],
      unavailable,
      'flow-run-quota',
    );
    return { admitted: true };
  } catch (err) {
    if (err instanceof Refused) return err.admission;
    return unavailable().admission;
  }
}
