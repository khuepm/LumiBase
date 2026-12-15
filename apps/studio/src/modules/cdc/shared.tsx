import { useQueryClient } from '@tanstack/react-query';
import { ArrowRight, Database, RefreshCw } from 'lucide-react';
import { useEffect, useRef, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/cn';
import { formatInZone, useDisplayTimeZone } from '@/lib/display-timezone';
import { PERMISSIONS_QUERY_KEY } from '@/lib/me-queries';
import { useActiveSite } from '@/lib/use-active-site';
import { usePermissions } from '@/lib/use-permissions';
import { useDataSyncT } from './data-sync-i18n';
import { statusView } from './presentation';

export const primaryButton =
  'inline-flex items-center justify-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary disabled:opacity-50';
export const secondaryButton =
  'inline-flex items-center justify-center gap-2 rounded-md border px-4 py-2 text-sm font-medium hover:bg-accent focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary disabled:opacity-50';

/**
 * Renders a Data sync screen for a site admin, with the active site id.
 *
 * The server enforces access (`modules/cdc/routes.ts`); this only avoids
 * requests that are bound to fail and gives the reason. If the permission read
 * itself fails, the server decides. The child is keyed by site, so switching
 * site — in this tab or another — drops every value typed for the old one.
 */
export function DataSyncScreen({ children }: { children: (siteId: string) => ReactNode }) {
  const t = useDataSyncT();
  const siteId = useActiveSite();
  const queryClient = useQueryClient();
  const { bundle, isLoading, isAdmin } = usePermissions();

  // The cached bundle belongs to the site it was read for.
  const bundleSite = useRef(siteId);
  useEffect(() => {
    if (bundleSite.current === siteId) return;
    bundleSite.current = siteId;
    void queryClient.resetQueries({ queryKey: PERMISSIONS_QUERY_KEY });
  }, [siteId, queryClient]);

  if (isLoading) {
    return <p role="status" className="p-6 text-sm text-muted-foreground">{t('access.loading')}</p>;
  }
  if (bundle && !isAdmin) return <NoAccess />;
  return <div key={siteId} className="p-4 sm:p-6">{children(siteId)}</div>;
}

export function NoAccess() {
  const t = useDataSyncT();
  return (
    <div className="mx-auto max-w-3xl p-6">
      <h1 className="text-2xl font-semibold">{t('title')}</h1>
      <div className="mt-6 rounded-lg border border-dashed p-8 text-center">
        <h2 className="text-base font-medium">{t('access.title')}</h2>
        <p className="mt-1 text-sm text-muted-foreground">{t('access.description')}</p>
      </div>
    </div>
  );
}

export function LoadError({ message, busy, onRetry }: { message: string; busy: boolean; onRetry: () => void }) {
  const t = useDataSyncT();
  return (
    <div
      role="alert"
      className="flex flex-wrap items-center justify-between gap-4 rounded-md border border-destructive/40 bg-destructive/10 p-4 text-sm text-destructive"
    >
      <span className="min-w-0 flex-1">{message}</span>
      <button
        type="button"
        onClick={onRetry}
        disabled={busy}
        className="inline-flex items-center gap-2 rounded-md border border-destructive/40 px-3 py-1.5 font-medium hover:bg-destructive/10 disabled:opacity-50"
      >
        <RefreshCw className={cn('h-4 w-4', busy && 'animate-spin')} aria-hidden="true" />
        {t('retry')}
      </button>
    </div>
  );
}

export function StatusBadge({ status }: { status: string }) {
  const t = useDataSyncT();
  const { key, badge } = statusView(status);
  return (
    <span className={cn('inline-flex whitespace-nowrap rounded px-2 py-0.5 text-xs font-medium', badge)}>
      {t(`status.${key}`)}
    </span>
  );
}

/** PostgreSQL → ClickHouse. Decorative: the direction is always stated in text too. */
export function ConnectionVisual() {
  const t = useDataSyncT();
  const node = 'flex items-center gap-2 rounded-md border bg-background px-3 py-2 text-sm font-medium';
  return (
    <div aria-hidden="true" dir="ltr" className="flex flex-wrap items-center justify-center gap-3">
      <span className={node}><Database className="h-4 w-4 text-muted-foreground" />{t('source')}</span>
      <ArrowRight className="h-4 w-4 text-muted-foreground" />
      <span className={node}><Database className="h-4 w-4 text-primary" />{t('destination')}</span>
    </div>
  );
}

/** Formats a server timestamp in the user's display zone; absent → "Not reported". */
export function useFormatTimestamp(): (iso: string | null | undefined) => string {
  const t = useDataSyncT();
  const zone = useDisplayTimeZone();
  return (iso) => (iso && formatInZone(iso, zone)) || t('notReported');
}

export function useUiLanguage(): string | undefined {
  return useTranslation().i18n?.language;
}
