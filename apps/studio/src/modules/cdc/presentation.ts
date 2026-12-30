/**
 * Pure presentation helpers shared by the Data sync screens (#1254; originally
 * ClickHouse CDC task 13.3). They return `dataSync` message keys, not copy, so
 * every screen renders them in the active language.
 */

import type { CdcConnectorType, PipelineMetrics, PipelineStatus, PipelineSummary } from './types';
import type { DataSyncT } from './data-sync-i18n';

/** Badge classes per status. Each badge also carries its label as text. */
const STATUS_BADGE_CLASSES: Readonly<Record<PipelineStatus, string>> = {
  active: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300',
  paused: 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-200',
  error: 'bg-red-100 text-red-800 dark:bg-red-950/40 dark:text-red-200',
  provisioning: 'bg-blue-100 text-blue-800 dark:bg-blue-950/40 dark:text-blue-300',
};

/** A status this build does not know is shown as unknown, never as healthy. */
export function statusView(status: string): { key: PipelineStatus | 'unknown'; badge: string } {
  return Object.hasOwn(STATUS_BADGE_CLASSES, status)
    ? { key: status as PipelineStatus, badge: STATUS_BADGE_CLASSES[status as PipelineStatus] }
    : { key: 'unknown', badge: 'bg-muted text-muted-foreground' };
}

/** Approaches that own a PostgreSQL replication slot (Req 1.8 / 6.5). */
export function isSlotBasedApproach(connectorType: CdcConnectorType): boolean {
  return connectorType === 'debezium_kafka' || connectorType === 'materialized_engine';
}

/** Setup guide for an engine, in the reader's language where one exists. */
export function setupGuideUrl(connectorType: CdcConnectorType, language?: string): string {
  const page: Record<CdcConnectorType, string> = {
    materialized_engine: 'setup-materialized-engine',
    debezium_kafka: 'setup-debezium-kafka',
    airbyte: 'setup-airbyte',
  };
  return `https://docs.lumibase.dev/${language?.startsWith('vi') ? 'vi' : 'en'}/docs/cdc/${page[connectorType]}/`;
}

/** `3600` → "1 hour". Falls back to seconds when it is not a round number. */
export function formatInterval(seconds: number, t: DataSyncT): string {
  const [value, unit] =
    seconds > 0 && seconds % 3600 === 0
      ? [seconds / 3600, 'hours']
      : seconds > 0 && seconds % 60 === 0
        ? [seconds / 60, 'minutes']
        : [seconds, 'seconds'];
  return t(`interval.${unit}${value === 1 ? 'One' : 'Other'}`, { value });
}

/** How a sync keeps ClickHouse current. No real-time claim for scheduled ones. */
export function describeUpdates(
  connectorType: CdcConnectorType,
  config: Record<string, unknown>,
  t: DataSyncT,
): string {
  if (connectorType !== 'airbyte') return t('updates.continuous');
  const seconds = (config.sync_schedule as { interval_seconds?: unknown } | undefined)?.interval_seconds;
  return typeof seconds === 'number'
    ? t('updates.every', { interval: formatInterval(seconds, t) })
    : t('updates.scheduled');
}

/**
 * Milliseconds since the last scheduled sync, or `null` when the connector does
 * not measure it. Only Airbyte's `replicationLagMs` is a duration: Debezium
 * reports its buffered event count there and the Materialized Engine a constant
 * 0, so neither may be shown as a delay (backlog B268). Airbyte reports 0 until
 * a first sync completes.
 */
export function timeSinceLastSyncMs(
  connectorType: CdcConnectorType,
  metrics: PipelineMetrics,
): number | null {
  return connectorType === 'airbyte' && metrics.replicationLagMs > 0 ? metrics.replicationLagMs : null;
}

/**
 * Message keys for what deleting a sync removes, listed in the confirmation
 * dialog (Req 6.5). Slot-based approaches name the replication slot, because
 * dropping it releases the WAL the source retains (Req 1.8).
 */
export function deletionResources(pipeline: PipelineSummary): string[] {
  return [
    'delete.configuration',
    'delete.engine',
    'delete.history',
    ...(isSlotBasedApproach(pipeline.connectorType) ? ['delete.slot'] : []),
    ...(pipeline.connectorType === 'debezium_kafka' ? ['delete.kafka'] : []),
    ...(pipeline.connectorType === 'airbyte' ? ['delete.airbyte'] : []),
  ];
}

/** Message keys for at least one next step on an errored sync (Req 6.4). */
export function remediationSteps(pipeline: PipelineSummary): string[] {
  const message = (pipeline.statusMessage ?? '').toLowerCase();
  const steps: string[] = [];
  if (message.includes('slot')) steps.push('remedy.slot');
  if (/timeout|unreachable|connect/.test(message)) steps.push('remedy.connect');
  if (message.includes('schema')) steps.push('remedy.schema');
  if (pipeline.connectorType === 'debezium_kafka') steps.push('remedy.kafka');
  if (pipeline.connectorType === 'airbyte') steps.push('remedy.airbyte');
  return steps.length > 0 ? steps : ['remedy.fallback'];
}
