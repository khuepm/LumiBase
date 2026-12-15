import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Plus } from 'lucide-react';
import { dataSyncKeys, listPipelines } from './api';
import { isForbidden, loadErrorKey } from './api-error';
import { useDataSyncT } from './data-sync-i18n';
import {
  ConnectionVisual,
  DataSyncScreen,
  LoadError,
  NoAccess,
  StatusBadge,
  primaryButton,
  useFormatTimestamp,
} from './shared';
import type { PipelineSummary } from './types';

/**
 * Settings → Integrations → Data sync (#1254; ClickHouse CDC Req 6.1, 6.8).
 *
 * The first-run card shows only for a confirmed empty list: a failed read says
 * so and offers Retry, because "you have none" would be a guess.
 */
export function CdcPipelineListPage() {
  return <DataSyncScreen>{(siteId) => <SyncList siteId={siteId} />}</DataSyncScreen>;
}

function SyncList({ siteId }: { siteId: string }) {
  const t = useDataSyncT();
  const { data, isLoading, isError, error, refetch, isFetching } = useQuery({
    queryKey: dataSyncKeys.list(siteId),
    queryFn: listPipelines,
  });

  if (isError && isForbidden(error)) return <NoAccess />;

  return (
    <div className="mx-auto max-w-5xl space-y-6">
      <header className="flex flex-wrap items-center justify-between gap-4">
        <div className="min-w-0">
          <h1 className="text-2xl font-semibold">{t('title')}</h1>
          <p className="text-sm text-muted-foreground">{t('description')}</p>
        </div>
        {data && data.length > 0 && (
          <Link to="/settings/data-sync/new" className={primaryButton}>
            <Plus className="h-4 w-4" aria-hidden="true" />
            {t('addSync')}
          </Link>
        )}
      </header>

      {isLoading && <p role="status" className="text-sm text-muted-foreground">{t('loading')}</p>}

      {isError && (
        <LoadError
          message={t(loadErrorKey(error, 'unavailable.list'))}
          busy={isFetching}
          onRetry={() => void refetch()}
        />
      )}

      {!isError && data?.length === 0 && (
        <section
          aria-labelledby="data-sync-empty-title"
          className="space-y-5 rounded-lg border p-6 text-center sm:p-12"
        >
          <ConnectionVisual />
          <div>
            <h2 id="data-sync-empty-title" className="text-lg font-medium">{t('empty.title')}</h2>
            <p className="mt-1 text-sm text-muted-foreground">{t('empty.description')}</p>
            <p className="mt-3 text-sm">{t('direction')}</p>
          </div>
          <Link to="/settings/data-sync/new" className={primaryButton}>{t('empty.action')}</Link>
          <p className="text-xs text-muted-foreground">{t('empty.support')}</p>
        </section>
      )}

      {data && data.length > 0 && <SyncTable syncs={data} />}
    </div>
  );
}

function SyncTable({ syncs }: { syncs: PipelineSummary[] }) {
  const t = useDataSyncT();
  const formatTimestamp = useFormatTimestamp();
  return (
    <div className="overflow-hidden rounded-lg border">
      <table className="w-full text-sm">
        <caption className="sr-only">{t('list.caption')}</caption>
        <thead className="bg-muted/40 text-start text-xs text-muted-foreground">
          <tr>
            <th scope="col" className="px-4 py-2 text-start font-medium">{t('list.name')}</th>
            <th scope="col" className="hidden px-4 py-2 text-start font-medium md:table-cell">{t('list.tables')}</th>
            <th scope="col" className="hidden px-4 py-2 text-start font-medium md:table-cell">{t('list.destination')}</th>
            <th scope="col" className="px-4 py-2 text-start font-medium">{t('list.status')}</th>
            <th scope="col" className="hidden px-4 py-2 text-start font-medium lg:table-cell">{t('list.lastSync')}</th>
          </tr>
        </thead>
        <tbody>
          {syncs.map((sync) => (
            <tr key={sync.id} className="border-t align-top hover:bg-muted/20">
              <th scope="row" className="px-4 py-3 text-start font-normal">
                <Link
                  to="/settings/data-sync/$id"
                  params={{ id: sync.id }}
                  className="break-words font-medium text-primary hover:underline"
                >
                  {sync.pipelineName}
                </Link>
                <span className="mt-1 block text-xs text-muted-foreground md:hidden">
                  <TableNames tables={sync.replicationTables} /> → {t('destination')}
                </span>
              </th>
              <td className="hidden px-4 py-3 md:table-cell"><TableNames tables={sync.replicationTables} /></td>
              <td className="hidden px-4 py-3 text-muted-foreground md:table-cell">{t('destination')}</td>
              <td className="px-4 py-3"><StatusBadge status={sync.status} /></td>
              <td className="hidden px-4 py-3 text-muted-foreground lg:table-cell">
                {formatTimestamp(sync.lastSyncAt)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const VISIBLE_TABLES = 3;

function TableNames({ tables }: { tables: string[] }) {
  const t = useDataSyncT();
  const rest = tables.length - VISIBLE_TABLES;
  return (
    <span className="break-words">
      {tables.slice(0, VISIBLE_TABLES).join(', ')}
      {rest > 0 && ` ${t('list.moreTables', { count: rest })}`}
    </span>
  );
}
