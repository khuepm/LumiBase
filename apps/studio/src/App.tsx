import { RouterProvider } from '@tanstack/react-router';
import { lazy, Suspense, useEffect, useState } from 'react';
import { router } from './router';
import { initI18n } from './lib/i18n';
import { SiteThemeStyle } from './components/site-theme';
import { clearRuntimeApiBaseUrl, getApiBaseUrl } from './lib/api-base';
import { isInsecureServerUrl } from './lib/shell-url-policy';
import { isDesktopShell } from './lib/shell';
import { ConnectionProblemDialog } from './components/connection-problem-dialog';
import { hydrateTokens } from './lib/token-store';
import { MediaPickerProvider } from './modules/files/media-picker';
import { listenForShellIntentLinks } from './lib/intents/shell-deep-link';

// Shell-only onboarding: a separate chunk, so browsers never download it.
const ServerConnection = lazy(() =>
  import('./components/server-connection').then((m) => ({ default: m.ServerConnection })),
);

/**
 * Root component. Hands off to TanStack Router; AppShell + active module
 * detection live inside the router tree.
 *
 * Inside the desktop/mobile shell the bundled SPA has no backend until the
 * user picks a server, so we gate on a resolved API base first.
 */
export function App() {
  const [ready, setReady] = useState(false);
  const [connected, setConnected] = useState(() => {
    if (!isDesktopShell()) return true;
    const base = getApiBaseUrl();
    // Older builds accepted any http:// server. Credentials must not cross the
    // network in clear text, so such a saved server goes back to onboarding.
    if (base && isInsecureServerUrl(base)) {
      clearRuntimeApiBaseUrl();
      return false;
    }
    return Boolean(base);
  });

  useEffect(() => {
    // Hydrate persisted tokens (OS keychain in the shell) before the router
    // reads them, in parallel with i18n init.
    Promise.all([initI18n(), hydrateTokens()]).finally(() => setReady(true));
  }, []);

  // Shell deep links (`lumibase://intent/edit?…`) open the same intent route
  // the browser uses (#759). No-op outside the Tauri shell.
  useEffect(() => {
    if (!ready || !connected) return;
    return listenForShellIntentLinks((path) => {
      void router.navigate({ href: path });
    });
  }, [ready, connected]);

  if (!ready) {
    return <div className="flex h-screen items-center justify-center text-sm text-muted-foreground">Loading Studio…</div>;
  }

  if (!connected) {
    return (
      <Suspense fallback={<div className="flex h-screen items-center justify-center text-sm text-muted-foreground">Loading Studio…</div>}>
        <ServerConnection onConnected={() => setConnected(true)} />
      </Suspense>
    );
  }

  return (
    <>
      <SiteThemeStyle />
      {/* One media picker for fields, the library and UI extensions (#708). */}
      <MediaPickerProvider>
        <RouterProvider router={router} />
      </MediaPickerProvider>
      <ConnectionProblemDialog />
    </>
  );
}
