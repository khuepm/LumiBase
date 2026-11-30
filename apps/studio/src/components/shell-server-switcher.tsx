import { Server } from 'lucide-react';
import { clearRuntimeApiBaseUrl, getApiBaseUrl } from '@/lib/api-base';
import { isDesktopShell } from '@/lib/shell';
import { useShellT } from '@/lib/shell-i18n';
import { clearTokens } from '@/lib/token-store';

/**
 * "Server: https://cms.example.com · Change server" — shown only inside the
 * desktop/mobile shell, on the screens a user reaches before signing in, so a
 * wrong server or a missing admin path is never a dead end. Changing server
 * drops the session (it belongs to the old server) and reopens onboarding.
 * Renders nothing in a browser.
 */
export function ShellServerSwitcher({ className }: { className?: string }) {
  const t = useShellT();
  if (!isDesktopShell()) return null;
  const server = getApiBaseUrl();

  return (
    <div className={`flex items-center gap-2 text-xs text-muted-foreground ${className ?? ''}`}>
      <Server className="h-3.5 w-3.5 shrink-0" aria-hidden />
      {server ? <span className="min-w-0 truncate">{t('switcher.connectedTo', { url: server })}</span> : null}
      <button
        type="button"
        className="ms-auto shrink-0 font-medium text-primary underline-offset-2 hover:underline"
        onClick={() => {
          clearTokens();
          clearRuntimeApiBaseUrl();
          window.location.replace('/');
        }}
      >
        {t('switcher.change')}
      </button>
    </div>
  );
}
