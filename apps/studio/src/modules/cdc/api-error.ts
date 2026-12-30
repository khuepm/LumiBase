/**
 * Reads the CDC control plane's error envelope
 * (`{ errors: [{ code, endpoint?, fields? }] }`, `apps/cms/src/modules/cdc/routes.ts`)
 * and maps it to `dataSync` message keys.
 *
 * Server messages are not shown as-is: a driver error can quote the host and
 * user of a connection string, and it is English only.
 */
import { httpStatusOf } from '@/lib/query-client';
import type { PipelineFormErrors, PipelineFormField } from './pipeline-form';

interface ApiErrorInfo {
  readonly status: number | null;
  readonly code: string | null;
  readonly endpoint: string | null;
  readonly fields: readonly string[];
}

/**
 * Codes the control plane sends with 408, 502 or 503 although they are its
 * final answer. Studio treats those statuses as a passing outage: it retries
 * reads and opens a dialog offering to send the write again
 * (`lib/request-resilience.ts`), neither of which can fix a missing key or an
 * engine that was never set up.
 */
const FINAL_CODES = new Set([
  'CONNECTOR_ERROR',
  'CONNECTOR_UNAVAILABLE',
  'ENCRYPTION_KEY_MISSING',
  'CONNECTIVITY_TIMEOUT',
]);

/** A final answer, carried without the `status` that marks it as transient. */
export class DataSyncError extends Error {
  constructor(readonly info: ApiErrorInfo) {
    super(info.code ?? 'data sync request failed');
    this.name = 'DataSyncError';
  }
}

/** The error to throw for a failed request; gateway and network errors pass through. */
export function toDataSyncError(error: unknown): unknown {
  const info = readApiError(error);
  return info.code && FINAL_CODES.has(info.code) ? new DataSyncError(info) : error;
}

export function readApiError(error: unknown): ApiErrorInfo {
  if (error instanceof DataSyncError) return error.info;
  const body = (error as { body?: { errors?: unknown } } | null)?.body;
  const first = (Array.isArray(body?.errors) ? body.errors[0] : undefined) as
    | { code?: unknown; endpoint?: unknown; fields?: unknown }
    | undefined;
  const text = (v: unknown) => (typeof v === 'string' ? v : null);
  return {
    status: httpStatusOf(error),
    code: text(first?.code),
    endpoint: text(first?.endpoint),
    fields: Array.isArray(first?.fields) ? first.fields.filter((f): f is string => typeof f === 'string') : [],
  };
}

export const isForbidden = (error: unknown): boolean => {
  const { status, code } = readApiError(error);
  return status === 403 && code !== 'PIPELINE_LIMIT_EXCEEDED';
};

export const isNotFound = (error: unknown): boolean => readApiError(error).status === 404;

/** Message key for a failed read; `fallback` when the cause is not specific. */
export function loadErrorKey(error: unknown, fallback: string): string {
  return readApiError(error).code === 'ENCRYPTION_KEY_MISSING' ? 'unavailable.encryption' : fallback;
}

/** Message key for a failed start, pause, delete or create. */
export function requestErrorKey(error: unknown): string {
  const { status, code } = readApiError(error);
  switch (code) {
    case 'CONNECTOR_ERROR':
    case 'CONNECTOR_UNAVAILABLE':
      return 'requestErrors.engine';
    case 'PIPELINE_LIMIT_EXCEEDED':
      return 'requestErrors.limit';
    case 'REPLICATION_SLOT_CLEANUP_FAILED':
      return 'requestErrors.slotCleanup';
    case 'ENCRYPTION_KEY_MISSING':
      return 'unavailable.encryption';
  }
  if (status === 403) return 'requestErrors.forbidden';
  if (status === 404) return 'requestErrors.notFound';
  return 'requestErrors.generic';
}

const FIELD_BY_API_NAME: Readonly<Record<string, PipelineFormField>> = {
  pipeline_name: 'pipelineName',
  cdc_connector_type: 'connectorType',
  source_database_connection: 'sourceConnection',
  clickhouse_sink_connection: 'sinkConnection',
  replication_tables: 'replicationTables',
  intermediary_connection: 'intermediaryConnection',
};

/** Field errors a rejected create points at; empty when it names no field. */
export function createFieldErrors(error: unknown): PipelineFormErrors {
  const { code, endpoint, fields } = readApiError(error);
  switch (code) {
    case 'PIPELINE_NAME_CONFLICT':
      return { pipelineName: 'validation.nameTaken' };
    case 'CONNECTIVITY_CHECK_FAILED':
    case 'CONNECTIVITY_TIMEOUT': {
      const key = code === 'CONNECTIVITY_TIMEOUT' ? 'validation.timeout' : 'validation.unreachable';
      if (endpoint === 'source') return { sourceConnection: key };
      if (endpoint === 'sink') return { sinkConnection: key };
      return {};
    }
    case 'VALIDATION_ERROR':
      return Object.fromEntries(
        fields.flatMap((f) => (FIELD_BY_API_NAME[f] ? [[FIELD_BY_API_NAME[f], 'validation.rejected']] : [])),
      );
    default:
      return {};
  }
}
