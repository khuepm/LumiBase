import { QueryClientProvider } from '@tanstack/react-query';
import React from 'react';
import ReactDOM from 'react-dom/client';
import { App } from './App';
import './index.css';
import { applyDocumentLanguage } from './lib/text-direction';
import { readStoredUiLanguage } from './lib/ui-language';
import { createResilientQueryClient } from './lib/request-resilience';
import { isDesktopShell } from './lib/shell';

// Set `<html lang dir>` before the first paint so an RTL user does not see the
// loading screen flash left-to-right (#761). `initI18n` keeps it in sync after.
applyDocumentLanguage(readStoredUiLanguage() ?? 'en');


// Transient failures (offline, 429, 502–504) retry with backoff and surface a
// "Try again" dialog instead of blanking the page (#694).
const queryClient = createResilientQueryClient();

// Extension hot reload (#754): dev server only — the branch is removed from
// production builds, and the client itself refuses outside `import.meta.env.DEV`.
if (import.meta.env.DEV) {
  void import('./lib/extension-dev-client').then((m) => m.startExtensionDevClient());
}

function render() {
  ReactDOM.createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <QueryClientProvider client={queryClient}>
        <App />
      </QueryClientProvider>
    </React.StrictMode>,
  );
}

// Desktop/mobile shell only: route root-relative `/api/…` calls to the server
// chosen in onboarding (the page itself is served from `tauri://localhost`).
// Installed before the first render so no request slips past it; a separate
// chunk so browsers never download it.
if (isDesktopShell()) {
  void import('./lib/shell-fetch')
    .then((m) => m.installShellApiFetch())
    .catch(() => undefined)
    .finally(render);
} else {
  render();
}
