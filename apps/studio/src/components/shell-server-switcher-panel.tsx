import { Server } from 'lucide-react';
import { clearRuntimeApiBaseUrl, getApiBaseUrl } from '@/lib/api-base';
import { useShellT } from '@/lib/shell-i18n';
import { useOnline } from '@/lib/online';
import { clearTokens } from '@/lib/token-store';

/** Body of `ShellServerSwitcher`, loaded lazily and only inside the shell. */
export default function ShellServerSwitcherPanel({ className }: { className?: string }) {
  const t = useShellT();
  const server = getApiBaseUrl();
  // Changing server drops the session. A dropped connection is not a reason
  // to do that, so the action waits until the device is back online.
  const online = useOnline();

  return (
    <div className={`flex items-center gap-2 text-xs text-muted-foreground ${className ?? ''}`}>
      <Server className="h-3.5 w-3.5 shrink-0" aria-hidden />
      {server ? <span className="min-w-0 truncate">{t('switcher.connectedTo', { url: server })}</span> : null}
      <button
        type="button"
        className="ms-auto shrink-0 font-medium text-primary underline-offset-2 hover:underline disabled:cursor-not-allowed disabled:text-muted-foreground disabled:no-underline"
        disabled={!online}
        title={online ? undefined : t('switcher.offlineHint')}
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
