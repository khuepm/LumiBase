import { lazy, Suspense } from 'react';
import { isDesktopShell } from '@/lib/shell';

const Panel = lazy(() => import('./shell-server-switcher-panel'));

/**
 * "Server: https://cms.example.com · Change server" — shown only inside the
 * desktop/mobile shell, on the screens a user reaches before signing in, so a
 * wrong server or a missing admin path is never a dead end. Changing server
 * drops the session (it belongs to the old server) and reopens onboarding.
 *
 * Renders nothing in a browser, and the panel and its copy load lazily so
 * the browser's boot chunk does not carry shell-only code.
 */
export function ShellServerSwitcher({ className }: { className?: string }) {
  if (!isDesktopShell()) return null;
  return (
    <Suspense fallback={null}>
      <Panel className={className} />
    </Suspense>
  );
}
