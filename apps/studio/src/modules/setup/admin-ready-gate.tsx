import { ShellServerSwitcher } from '@/components/shell-server-switcher';
import { useNavigate, useRouterState } from '@tanstack/react-router';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { useOnline, useOnReconnect } from '@/lib/online';
import { hasActiveToken } from '@/lib/api';
import { getAdminBase } from '@/lib/admin-base';
import { isIntentPathname, loginUrlForIntent } from '@/lib/intents/paths';
import { resolveAutoAdminPath } from './setup-environment';
import { selectAdminPath, useSetupStore } from './setup-store';
import {
  shouldShowSetupStateError,
  useSetupStateQuery,
} from './use-setup-state-query';

interface AdminReadyGateProps {
  children: ReactNode;
}

/**
 * Guard for the authenticated Studio shell.
 *
 * The public setup wizard owns first-time initialization. Until the backend
 * reports `initialized`, dashboard chrome and admin modules should not mount.
 */
export function AdminReadyGate({ children }: AdminReadyGateProps) {
  const navigate = useNavigate();
  const { location } = useRouterState();
  const storeAdminPath = useSetupStore(selectAdminPath);
  const adminPath = resolveAutoAdminPath(storeAdminPath);
  const query = useSetupStateQuery();
  const [hasFailed, setHasFailed] = useState(false);

  useEffect(() => {
    if (query.isError) setHasFailed(true);
    if (query.isSuccess) setHasFailed(false);
  }, [query.isError, query.isSuccess]);

  // The error screen waits for "Try again" so a down backend is not hammered,
  // but the device regaining its network is a one-off signal worth acting on
  // (the desktop/mobile app is often opened offline).
  const { refetch } = query;
  const retryOnReconnect = useCallback(() => {
    void refetch();
  }, [refetch]);
  useOnReconnect(retryOnReconnect, hasFailed || query.isError);

  useEffect(() => {
    if (query.data?.state === 'uninitialized') {
      navigate({ to: '/setup' });
      return;
    }
    if (query.data?.state === 'initialized' && !hasActiveToken() && isIntentPathname(location.pathname)) {
      // Intent links (#759) carry the private admin path already, so sending
      // the user to that login page reveals nothing new; the link survives
      // sign-in as a sanitised `next` (internal intent paths only).
      const base =
        getAdminBase(location.pathname) || adminPath || '';
      const href = loginUrlForIntent(base, location.pathname, location.searchStr);
      if (href) {
        navigate({ href, replace: true });
        return;
      }
    }
    if (
      query.data?.state === 'initialized' &&
      !hasActiveToken() &&
      adminPath
    ) {
      navigate({ to: `${adminPath}/login` });
    }
  }, [adminPath, navigate, query.data?.state, location.pathname, location.searchStr]);

  // Stable error screen first — never fall back to the spinner while a
  // manual retry is in flight (avoids a continuous-refresh feeling when
  // the CMS is down).
  if (
    shouldShowSetupStateError({
      isError: query.isError,
      isSuccess: query.isSuccess,
      isFetching: query.isFetching,
      hasFailed,
    })
  ) {
    return (
      <AdminReadyErrorScreen
        isRetrying={query.isFetching}
        onRetry={() => {
          void query.refetch();
        }}
      />
    );
  }

  if (query.isPending || query.data?.state === 'uninitialized') {
    return <AdminReadyLoadingScreen />;
  }

  if (!hasActiveToken()) {
    return <AdminReadyLoginRequiredScreen currentPath={location.pathname} />;
  }

  return <>{children}</>;
}

function AdminReadyLoadingScreen() {
  return (
    <div
      className="flex min-h-screen items-center justify-center bg-muted/30"
      role="status"
      aria-live="polite"
      aria-label="Checking setup status"
    >
      <span className="h-6 w-6 animate-spin rounded-full border-2 border-primary border-t-transparent" />
    </div>
  );
}

function AdminReadyLoginRequiredScreen({ currentPath }: { currentPath: string }) {
  return (
    <div className="flex min-h-screen items-center justify-center bg-muted/30 px-4 py-12">
      <div role="alert" className="w-full max-w-md rounded-md border bg-background p-8 shadow-sm">
        <div className="space-y-3">
          <h1 className="text-lg font-semibold">Not found</h1>
          <p className="text-sm text-muted-foreground">
            The Studio is available only from the configured admin URL.
          </p>
          {currentPath === '/' ? (
            <p className="text-xs text-muted-foreground">
              Use the admin URL saved at the end of setup.
            </p>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function AdminReadyErrorScreen({
  onRetry,
  isRetrying = false,
}: {
  onRetry: () => void;
  isRetrying?: boolean;
}) {
  const online = useOnline();
  return (
    <div className="flex min-h-screen items-center justify-center bg-muted/30 px-4 py-12">
      <div role="alert" className="w-full max-w-md rounded-xl border bg-background p-8 shadow-sm">
        <div className="space-y-4">
          <h1 className="text-lg font-semibold">{online ? 'Couldn’t reach the server' : 'You’re offline'}</h1>
          <p className="text-sm text-muted-foreground">
            {online
              ? 'We couldn’t check whether this instance has finished setup yet. Make sure the LumiBase backend is running, then try again.'
              : 'This device has no network connection. Studio will reconnect on its own when the connection is back.'}
          </p>
          <button
            type="button"
            onClick={onRetry}
            disabled={isRetrying}
            aria-busy={isRetrying}
            className="inline-flex items-center justify-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
          >
            {isRetrying ? (
              <span
                className="h-4 w-4 animate-spin rounded-full border-2 border-primary-foreground border-t-transparent"
                aria-hidden
              />
            ) : null}
            {isRetrying ? 'Checking…' : 'Try again'}
          </button>
          {/* Shell only: a wrong server must not be a dead end. */}
          <ShellServerSwitcher className="border-t border-border pt-4" />
        </div>
      </div>
    </div>
  );
}
