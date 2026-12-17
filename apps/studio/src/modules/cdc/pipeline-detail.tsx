import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { AlertTriangle, ExternalLink, Pause, Play, Trash2 } from 'lucide-react';
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { getActiveSite } from '@/lib/api';
import {
  dataSyncKeys,
  deletePipeline,
  getPipeline,
  getPipelineMetrics,
  setPipelineRunning,
} from './api';
import { isForbidden, isNotFound, loadErrorKey, requestErrorKey } from './api-error';
import { useDataSyncT } from './data-sync-i18n';
import {
  deletionResources,
  describeUpdates,
  formatInterval,
  remediationSteps,
  setupGuideUrl,
  statusView,
  timeSinceLastSyncMs,
} from './presentation';
import {
  DataSyncScreen,
  LoadError,
  NoAccess,
  StatusBadge,
  primaryButton,
  secondaryButton,
  useFormatTimestamp,
  useUiLanguage,
} from './shared';
import type { PipelineSummary } from './types';

/** Active pipelines refresh metrics at most every 10 seconds (Req 6.6). */
const METRIC_REFRESH_INTERVAL_MS = 10_000;

/**
 * Settings → Data sync → one sync (#1254; ClickHouse CDC Req 6.4–6.6, 6.8).
 *
 * The status shown is the one the registry holds. A new sync stays
 * `provisioning` until someone starts it, so it reads "Setup pending", not
 * "syncing": creating one only stores the configuration.
 */
export function CdcPipelineDetailPage({ pipelineId }: { pipelineId: string }) {
  return (
    <DataSyncScreen>
      {(siteId) => <SyncDetail key={pipelineId} siteId={siteId} pipelineId={pipelineId} />}
    </DataSyncScreen>
  );
}

function SyncDetail({ siteId, pipelineId }: { siteId: string; pipelineId: string }) {
  const t = useDataSyncT();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const formatTimestamp = useFormatTimestamp();
  const language = useUiLanguage();
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const detailKey = dataSyncKeys.detail(siteId, pipelineId);

  const query = useQuery({ queryKey: detailKey, queryFn: () => getPipeline(pipelineId) });
  const sync = query.data;
  const active = sync?.status === 'active';

  // Paused and errored syncs don't poll a connector that isn't running.
  const metricsQuery = useQuery({
    queryKey: dataSyncKeys.metrics(siteId, pipelineId),
    queryFn: () => getPipelineMetrics(pipelineId),
    enabled: active,
    refetchInterval: active ? METRIC_REFRESH_INTERVAL_MS : false,
  });

  // Requests carry the site active when they are sent, which another tab may
  // have changed an instant ago.
  const onThisSite = <T,>(run: () => Promise<T>) => async () => {
    if (getActiveSite() !== siteId) throw new Error('active site changed');
    return run();
  };

  const toggle = useMutation({
    mutationFn: onThisSite(() => setPipelineRunning(pipelineId, !active)),
    onSuccess: (updated) => {
      queryClient.setQueryData(detailKey, updated);
      void queryClient.invalidateQueries({ queryKey: dataSyncKeys.list(siteId) });
    },
  });

  const remove = useMutation({
    mutationFn: onThisSite(() => deletePipeline(pipelineId)),
    onSuccess: () => {
      // The list shows its cached rows until the refresh answers.
      queryClient.setQueryData<PipelineSummary[]>(dataSyncKeys.list(siteId), (rows) =>
        rows?.filter((row) => row.id !== pipelineId),
      );
      void queryClient.invalidateQueries({ queryKey: dataSyncKeys.list(siteId) });
      void navigate({ to: '/settings/data-sync' });
    },
  });

  if (query.isLoading) {
    return <p role="status" className="text-sm text-muted-foreground">{t('detail.loading')}</p>;
  }

  if (query.isError && isForbidden(query.error)) return <NoAccess />;

  if (!sync) {
    const notFound = isNotFound(query.error);
    return (
      <div className="mx-auto max-w-3xl space-y-4">
        <BackLink />
        <h1 className="text-2xl font-semibold">{t(notFound ? 'unavailable.notFoundTitle' : 'title')}</h1>
        {notFound ? (
          <p className="text-sm text-muted-foreground">{t('unavailable.notFound')}</p>
        ) : (
          <LoadError
            message={t(loadErrorKey(query.error, 'unavailable.detail'))}
            busy={query.isFetching}
            onRetry={() => void query.refetch()}
          />
        )}
      </div>
    );
  }

  const { key: status } = statusView(sync.status);
  const syncMode = (sync.config.sync_schedule as { sync_mode?: unknown } | undefined)?.sync_mode;

  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <BackLink />
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="break-words text-2xl font-semibold">{sync.pipelineName}</h1>
            <StatusBadge status={sync.status} />
          </div>
          <p className="mt-1 max-w-xl text-sm text-muted-foreground">{t(`statusHelp.${status}`)}</p>
          {status === 'provisioning' && (
            <a
              href={setupGuideUrl(sync.connectorType, language)}
              target="_blank"
              rel="noreferrer"
              className="mt-2 inline-flex items-center gap-1 text-sm text-primary hover:underline"
            >
              {t('docs')}
              <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
            </a>
          )}
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => toggle.mutate()}
            disabled={toggle.isPending}
            className={active ? secondaryButton : primaryButton}
          >
            {active ? <Pause className="h-4 w-4" aria-hidden="true" /> : <Play className="h-4 w-4" aria-hidden="true" />}
            {active
              ? t(toggle.isPending ? 'detail.pausing' : 'detail.pause')
              : t(toggle.isPending ? 'detail.starting' : 'detail.start')}
          </button>
          <button type="button" onClick={() => setConfirmingDelete(true)} className={secondaryButton}>
            <Trash2 className="h-4 w-4" aria-hidden="true" />
            {t('detail.delete')}
          </button>
        </div>
      </header>

      {query.isError && (
        <LoadError
          message={t(loadErrorKey(query.error, 'unavailable.detail'))}
          busy={query.isFetching}
          onRetry={() => void query.refetch()}
        />
      )}

      {toggle.isError && (
        <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 p-4 text-sm text-destructive">
          {t(requestErrorKey(toggle.error))}
        </p>
      )}

      {status === 'error' && <ErrorPanel sync={sync} />}

      <section aria-labelledby="data-sync-summary" className="space-y-3">
        <h2 id="data-sync-summary" className="text-base font-medium">{t('detail.summary')}</h2>
        <dl className="divide-y rounded-lg border text-sm">
          <Row label={t('detail.direction')}>{t('direction')}</Row>
          <Row label={t('detail.tables')}>
            <ul className="space-y-0.5">
              {sync.replicationTables.map((table) => (
                <li key={table} className="break-all font-mono text-xs leading-5">{table}</li>
              ))}
            </ul>
            <p className="mt-1 text-xs text-muted-foreground">{t('detail.tablesNote')}</p>
          </Row>
          <Row label={t('detail.destination')}>{t('destination')}</Row>
          <Row label={t('detail.updates')}>{describeUpdates(sync.connectorType, sync.config, t)}</Row>
          <Row label={t('detail.lastSync')}>{formatTimestamp(sync.lastSyncAt)}</Row>
          <Row label={t('detail.created')}>{formatTimestamp(sync.createdAt)}</Row>
        </dl>
      </section>

      <Activity sync={sync} query={metricsQuery} />

      <details className="rounded-lg border text-sm">
        <summary className="cursor-pointer px-4 py-3 font-medium">{t('detail.technical')}</summary>
        <dl className="divide-y border-t">
          <Row label={t('detail.engine')}>{t(`engines.${sync.connectorType}`)}</Row>
          {typeof syncMode === 'string' && (
            <Row label={t('detail.engineMode')}>{t(`wizard.syncModes.${syncMode}`)}</Row>
          )}
          {sync.statusMessage && status !== 'error' && (
            <Row label={t('detail.serverMessage')}>{sync.statusMessage}</Row>
          )}
          <Row label={t('detail.id')}><code className="break-all text-xs">{sync.id}</code></Row>
        </dl>
      </details>

      {confirmingDelete && (
        <DeleteDialog
          sync={sync}
          pending={remove.isPending}
          error={remove.error}
          onCancel={() => {
            remove.reset();
            setConfirmingDelete(false);
          }}
          onConfirm={() => remove.mutate()}
        />
      )}
    </div>
  );
}

function BackLink() {
  const t = useDataSyncT();
  return (
    <nav aria-label={t('title')}>
      <Link to="/settings/data-sync" className="text-sm text-muted-foreground hover:text-foreground hover:underline">
        {t('unavailable.back')}
      </Link>
    </nav>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid gap-1 px-4 py-3 sm:grid-cols-[12rem_1fr] sm:gap-4">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </div>
  );
}

// ── error state (Req 6.4) ──────────────────────────────────────────────────

function ErrorPanel({ sync }: { sync: PipelineSummary }) {
  const t = useDataSyncT();
  const formatTimestamp = useFormatTimestamp();
  return (
    <section
      role="alert"
      className="space-y-3 rounded-lg border border-destructive/40 bg-destructive/10 p-4 text-sm"
    >
      <h2 className="flex items-center gap-2 font-medium text-destructive">
        <AlertTriangle className="h-4 w-4" aria-hidden="true" />
        {t('error.title')}
      </h2>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
        <dt className="text-muted-foreground">{t('error.time')}</dt>
        <dd>{formatTimestamp(sync.updatedAt)}</dd>
        <dt className="text-muted-foreground">{t('error.component')}</dt>
        <dd>{t(`engines.${sync.connectorType}`)}</dd>
        <dt className="text-muted-foreground">{t('error.description')}</dt>
        <dd className="min-w-0 break-words">{sync.statusMessage ?? t('error.none')}</dd>
      </dl>
      <div>
        <h3 className="font-medium">{t('error.steps')}</h3>
        <ul className="mt-1 list-disc space-y-1 ps-5">
          {remediationSteps(sync).map((step) => <li key={step}>{t(step)}</li>)}
        </ul>
      </div>
    </section>
  );
}

// ── activity (Req 6.6) ─────────────────────────────────────────────────────

function Activity({
  sync,
  query,
}: {
  sync: PipelineSummary;
  query: {
    data?: Awaited<ReturnType<typeof getPipelineMetrics>>;
    isError: boolean;
    isFetching: boolean;
    refetch: () => unknown;
  };
}) {
  const t = useDataSyncT();
  const active = sync.status === 'active';
  const metrics = query.data;
  const sinceLast = metrics ? timeSinceLastSyncMs(sync.connectorType, metrics) : null;

  return (
    <section aria-labelledby="data-sync-activity" className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="data-sync-activity" className="text-base font-medium">{t('activity.title')}</h2>
        {active && <span className="text-xs text-muted-foreground">{t('activity.refreshing')}</span>}
      </div>

      {!active ? (
        <p className="rounded-md border border-dashed p-4 text-sm text-muted-foreground">{t('activity.inactive')}</p>
      ) : query.isError ? (
        <LoadError message={t('activity.unavailable')} busy={query.isFetching} onRetry={() => query.refetch()} />
      ) : !metrics ? (
        <p role="status" className="text-sm text-muted-foreground">{t('activity.loading')}</p>
      ) : (
        <dl className="grid gap-4 sm:grid-cols-3">
          {sync.connectorType === 'airbyte' && (
            <Metric
              label={t('activity.sinceLastSync')}
              value={sinceLast === null ? t('notReported') : formatInterval(roundSeconds(sinceLast), t)}
            />
          )}
          <Metric label={t('activity.throughput')} value={String(metrics.eventsPerSecond)} />
          <Metric label={t('activity.errors')} value={String(metrics.errorCount)} />
        </dl>
      )}
    </section>
  );
}

/** Whole hours above an hour, whole minutes above a minute, else seconds. */
function roundSeconds(ms: number): number {
  const seconds = Math.round(ms / 1000);
  const unit = seconds >= 3600 ? 3600 : seconds >= 60 ? 60 : 1;
  return Math.floor(seconds / unit) * unit;
}

function Metric({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg border p-4">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-1 text-xl font-semibold">{value}</dd>
    </div>
  );
}

// ── delete confirmation (Req 6.5) ──────────────────────────────────────────

function DeleteDialog({
  sync,
  pending,
  error,
  onCancel,
  onConfirm,
}: {
  sync: PipelineSummary;
  pending: boolean;
  error: unknown;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const t = useDataSyncT();
  const ref = useRef<HTMLDialogElement>(null);

  // The native modal traps focus, makes the page inert and returns focus to
  // the Delete button when it closes. A layout effect, so closing runs while
  // the dialog is still in the document.
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal();
    return () => dialog?.close();
  }, []);

  return (
    <dialog
      ref={ref}
      aria-labelledby="data-sync-delete-title"
      onCancel={(e) => {
        e.preventDefault(); // Escape: let React state close it
        if (!pending) onCancel();
      }}
      className="m-auto w-[calc(100%-2rem)] max-w-lg rounded-xl border bg-background p-6 text-foreground shadow-lg backdrop:bg-black/40"
    >
      <h2 id="data-sync-delete-title" className="break-words text-lg font-semibold">
        {t('delete.title', { name: sync.pipelineName })}
      </h2>
      <p className="mt-2 text-sm text-muted-foreground">{t('delete.intro')}</p>
      <ul className="mt-3 list-disc space-y-1 ps-5 text-sm">
        {deletionResources(sync).map((resource) => (
          <li key={resource}>{t(resource, { name: sync.pipelineName })}</li>
        ))}
      </ul>
      <p className="mt-3 text-sm text-muted-foreground">{t('delete.manual')}</p>

      {error != null && (
        <p role="alert" className="mt-3 text-sm text-destructive">{t(requestErrorKey(error))}</p>
      )}

      <div className="mt-6 flex flex-wrap justify-end gap-2">
        <button type="button" onClick={onCancel} disabled={pending} className={secondaryButton}>
          {t('delete.cancel')}
        </button>
        <button
          type="button"
          onClick={onConfirm}
          disabled={pending}
          className="rounded-md bg-destructive px-4 py-2 text-sm font-medium text-destructive-foreground hover:opacity-90 disabled:opacity-50"
        >
          {t(pending ? 'delete.pending' : 'delete.confirm')}
        </button>
      </div>
    </dialog>
  );
}
