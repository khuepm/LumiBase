/**
 * Hard caps on flow runs that start without a person (security hardening,
 * extension and flow tools): event, schedule and webhook runs.
 *
 * Nothing stops a flow from triggering itself: an event flow whose `http` step
 * writes an item through the CMS's own public API fires the same event again,
 * and a webhook flow can call its own trigger URL. There is no reliable hop
 * marker across an HTTP round trip, so instead of detecting the loop this caps
 * how often it can turn:
 *   FLOW_RUNS_PER_MINUTE               runs of one flow per clock minute            (60)
 *   FLOW_SITE_RUNS_PER_HOUR            event + webhook runs per site per clock hour (3000)
 *   FLOW_SITE_SCHEDULED_RUNS_PER_HOUR  scheduled runs per site per clock hour       (1000)
 * Scheduled runs have their own site counter, so an event flood cannot starve
 * a site's schedules. A loop costs at most that many runs per window.
 *
 * The cap is taken when a job is CONSUMED, not when it is enqueued: it bounds
 * execution (runs, outbound calls, run rows), not the length of the queue. A
 * refused event or scheduled run is not dropped: `flow-dispatch.ts` re-enqueues
 * it with a delay to a later window (bounded), and a run that still cannot run
 * is recorded in the flow's run history as one aggregated `skipped` row per
 * flow per hour, and counted in `lumibase_flow_run_refusals_total`.
 *
 * Counters are the runtime's atomic `CacheProvider.increment` (`quota-ledger.ts`),
 * keyed `fq:{siteId}:…` so each site has its own. Unavailable accounting fails
 * closed (the run is refused, and a queued job is retried by the queue). `0`
 * is a kill switch.
 */
import type { CacheProvider } from '@lumibase/runtime';
import { readBound } from './decision-provider';
import { HOUR_MS, secondsUntil, takeQuotaCounters } from './quota-ledger';

const MINUTE_MS = 60_000;

export interface FlowRunQuota {
  perFlowPerMinute: number;
  perSitePerHour: number;
  perSiteScheduledPerHour: number;
}

export const DEFAULT_FLOW_RUN_QUOTA: FlowRunQuota = { perFlowPerMinute: 60, perSitePerHour: 3_000, perSiteScheduledPerHour: 1_000 };

/** What started the run: event and webhook runs share a site counter, scheduled runs have their own. */
export type FlowRunTrigger = 'event' | 'webhook' | 'schedule';

export function flowRunQuotaFromEnv(env: Readonly<Record<string, string | undefined>> | undefined): FlowRunQuota {
  const d = DEFAULT_FLOW_RUN_QUOTA;
  return {
    perFlowPerMinute: readBound(env?.FLOW_RUNS_PER_MINUTE, d.perFlowPerMinute, 0, 100_000, 'FLOW_RUNS_PER_MINUTE'),
    perSitePerHour: readBound(env?.FLOW_SITE_RUNS_PER_HOUR, d.perSitePerHour, 0, 10_000_000, 'FLOW_SITE_RUNS_PER_HOUR'),
    perSiteScheduledPerHour: readBound(
      env?.FLOW_SITE_SCHEDULED_RUNS_PER_HOUR,
      d.perSiteScheduledPerHour,
      0,
      10_000_000,
      'FLOW_SITE_SCHEDULED_RUNS_PER_HOUR',
    ),
  };
}

/** Which counter refused a rate-limited run, and its window (used to spread deferred runs). */
export interface FlowRunWindow {
  /** `flow` = the flow's minute counter; `site` / `schedule` = the site's hourly counters. */
  scope: 'flow' | 'site' | 'schedule';
  limit: number;
  windowSeconds: number;
  /** Index of the refusing window (minute or hour since the epoch). */
  index: number;
}

export type FlowRunAdmission =
  | { admitted: true }
  | { admitted: false; code: 'FLOW_RUN_RATE_LIMITED'; message: string; retryAfterSeconds: number; window: FlowRunWindow }
  | { admitted: false; code: 'FLOW_RUN_QUOTA_UNAVAILABLE'; message: string; retryAfterSeconds?: undefined; window?: undefined };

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
  trigger: FlowRunTrigger = 'event',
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
            window: { scope: 'flow', limit: quota.perFlowPerMinute, windowSeconds: MINUTE_MS / 1000, index: minute },
          }),
        },
        trigger === 'schedule'
          ? {
            key: `fq:${siteId}:sched:${hour}`,
            by: 1,
            limit: quota.perSiteScheduledPerHour,
            ttlSeconds: HOUR_MS / 1000 + 600,
            exceeded: () => new Refused({
              admitted: false,
              code: 'FLOW_RUN_RATE_LIMITED',
              message: `This site reached its limit of ${quota.perSiteScheduledPerHour} scheduled flow runs per hour.`,
              retryAfterSeconds: secondsUntil(now, (hour + 1) * HOUR_MS),
              window: { scope: 'schedule', limit: quota.perSiteScheduledPerHour, windowSeconds: HOUR_MS / 1000, index: hour },
            }),
          }
          : {
            key: `fq:${siteId}:run:${hour}`,
            by: 1,
            limit: quota.perSitePerHour,
            ttlSeconds: HOUR_MS / 1000 + 600,
            exceeded: () => new Refused({
              admitted: false,
              code: 'FLOW_RUN_RATE_LIMITED',
              message: `This site reached its limit of ${quota.perSitePerHour} unattended flow runs per hour.`,
              retryAfterSeconds: secondsUntil(now, (hour + 1) * HOUR_MS),
              window: { scope: 'site', limit: quota.perSitePerHour, windowSeconds: HOUR_MS / 1000, index: hour },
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
