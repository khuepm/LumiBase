import { useState } from 'react';
import { ArrowLeft, Check, CheckCircle2, Copy, KeyRound, LogIn, Server, TriangleAlert, X } from 'lucide-react';
import { setRuntimeApiBaseUrl } from '@/lib/api-base';
import { clearTokens } from '@/lib/token-store';
import {
  fetchServerSetupState,
  forgetServer,
  getRecentServers,
  getShellAdminPath,
  normalizeAdminPath,
  normalizeServerUrl,
  probeLumiBaseServer,
  rememberServer,
  setShellAdminPath,
  shellOrigin,
  type ProbeResult,
} from '@/lib/shell-server';
import { useShellT, type ShellT } from '@/lib/shell-i18n';
import { useOnReconnect } from '@/lib/online';

/**
 * First-run onboarding shown only inside the desktop/mobile shell, where the
 * bundled SPA has no co-located backend and must be pointed at a LumiBase CMS.
 *
 * Steps: welcome → server address → admin path → summary → (sign-in, by the
 * router). The welcome step is skipped once the user has connected to a
 * server before, so "Change server" lands straight on the address step with
 * recent servers.
 *
 * The admin path step exists because an initialized CMS only serves its
 * Studio under the private path chosen in setup — `/` is a deliberate
 * "Not found". A browser user bookmarks the admin URL; the app always opens
 * at `/`, so it asks once and remembers it per server. It cannot be checked
 * before sign-in (that is the point of it being private), so the login page
 * re-reads the real path from `GET /api/v1/me/admin-path` and corrects it.
 * A server that has not run setup yet skips this step and opens the wizard.
 *
 * The address is validated against the CMS `/health` endpoint (contract C7,
 * `apps/studio/NATIVE_HOST_CONTRACT.md`) and must answer with a LumiBase health document — a
 * login wall or an unrelated site is reported as such instead of being
 * accepted. Only on "Continue" is the origin persisted as the runtime
 * API-base override (`lib/api-base.ts`).
 */

type Step = 'welcome' | 'server' | 'admin' | 'connected';
type SetupState = 'initialized' | 'uninitialized' | null;
type Failure = Extract<ProbeResult, { ok: false }> | { ok: false; reason: 'empty' | 'invalid' | 'unsupported-scheme' | 'insecure' };


export function ServerConnection({ onConnected }: { onConnected?: () => void }) {
  const t = useShellT();
  const [recent, setRecent] = useState<string[]>(() => getRecentServers());
  const [step, setStep] = useState<Step>(() => (recent.length > 0 ? 'server' : 'welcome'));
  const [value, setValue] = useState(() => recent[0] ?? '');
  const [checking, setChecking] = useState(false);
  const [failure, setFailure] = useState<{ result: Failure; url: string } | null>(null);
  const [found, setFound] = useState<{ url: string; status: 'healthy' | 'degraded'; setup: SetupState } | null>(null);
  const [adminInput, setAdminInput] = useState('');
  const [adminPath, setAdminPath] = useState<string | null>(null);
  const [adminError, setAdminError] = useState(false);

  async function check(input: string) {
    const normalized = normalizeServerUrl(input);
    if (!normalized.ok) {
      setFailure({ result: { ok: false, reason: normalized.reason }, url: input.trim() });
      return;
    }

    setChecking(true);
    setFailure(null);
    const result = await probeLumiBaseServer(normalized.url);
    if (!result.ok) {
      setChecking(false);
      setFailure({ result, url: normalized.url });
      return;
    }
    const setup = await fetchServerSetupState(normalized.url);
    setChecking(false);

    setValue(normalized.url);
    setFound({ url: normalized.url, status: result.status, setup });
    setAdminError(false);
    if (setup === 'uninitialized') {
      setAdminPath(null);
      setStep('connected');
    } else {
      const remembered = getShellAdminPath(normalized.url);
      setAdminInput(remembered ?? '');
      setStep('admin');
    }
  }

  // Opened without a network (or it dropped mid-check): re-check the same
  // address by itself once the device is back online.
  const networkFailure =
    step === 'server' &&
    !checking &&
    (failure?.result.reason === 'offline' ||
      failure?.result.reason === 'unreachable' ||
      failure?.result.reason === 'timeout');
  useOnReconnect(() => {
    void check(value);
  }, networkFailure);

  function submitAdminPath() {
    const normalized = normalizeAdminPath(adminInput);
    if (!normalized) {
      setAdminError(true);
      return;
    }
    setAdminPath(normalized);
    setAdminInput(normalized);
    setStep('connected');
  }

  function finish() {
    if (!found) return;
    // Any session still stored belongs to whatever server was used before
    // (an old build, a cleared setting). Never let it be sent to this one.
    clearTokens();
    setRuntimeApiBaseUrl(found.url);
    rememberServer(found.url);
    if (found.setup !== 'uninitialized' && adminPath) setShellAdminPath(found.url, adminPath);
    if (onConnected) {
      onConnected();
    } else {
      window.location.reload();
    }
  }

  // The admin-path step only applies to a server that has finished setup;
  // before the server answers, count it (the common case).
  const steps: Step[] = found?.setup === 'uninitialized'
    ? ['welcome', 'server', 'connected']
    : ['welcome', 'server', 'admin', 'connected'];
  const stepIndex = steps.indexOf(step) + 1;

  return (
    <main className="flex min-h-screen items-center justify-center bg-muted/30 px-4 py-12 text-foreground">
      <section className="w-full max-w-md space-y-6 rounded-xl border border-border bg-card p-8 shadow-sm">
        <div className="flex items-center justify-between">
          <span className="text-sm font-semibold tracking-tight">LumiBase Studio</span>
          <span className="text-xs text-muted-foreground" data-testid="onboarding-step">
            {t('onboarding.stepOf', { current: stepIndex, total: steps.length })}
          </span>
        </div>

        {step === 'welcome' ? <WelcomeStep t={t} onStart={() => setStep('server')} /> : null}

        {step === 'server' ? (
          <form
            className="space-y-5"
            onSubmit={(event) => {
              event.preventDefault();
              void check(value);
            }}
          >
            <div className="space-y-1">
              <h1 className="text-lg font-semibold">{t('onboarding.server.title')}</h1>
              <p className="text-sm text-muted-foreground">{t('onboarding.server.lead')}</p>
            </div>

            <div className="space-y-2">
              <label htmlFor="server-url" className="text-sm font-medium">
                {t('onboarding.server.label')}
              </label>
              <input
                id="server-url"
                type="text"
                inputMode="url"
                autoComplete="url"
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                autoFocus
                placeholder={t('onboarding.server.placeholder')}
                value={value}
                onChange={(e) => {
                  setValue(e.target.value);
                  if (failure) setFailure(null);
                }}
                disabled={checking}
                aria-invalid={failure ? true : undefined}
                className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-ring disabled:opacity-60"
              />
              {failure ? <FailureMessage t={t} failure={failure.result} url={failure.url} /> : null}
            </div>

            {recent.length > 0 ? (
              <div className="space-y-2">
                <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                  {t('onboarding.server.recent')}
                </p>
                <ul className="space-y-1">
                  {recent.map((url) => (
                    <li key={url} className="flex items-center gap-1">
                      <button
                        type="button"
                        disabled={checking}
                        onClick={() => {
                          setValue(url);
                          void check(url);
                        }}
                        className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-start text-sm hover:bg-muted disabled:opacity-60"
                      >
                        <Server className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
                        <span className="truncate">{url}</span>
                      </button>
                      <button
                        type="button"
                        aria-label={t('onboarding.server.forget', { url })}
                        disabled={checking}
                        onClick={() => {
                          forgetServer(url);
                          setRecent(getRecentServers());
                        }}
                        className="rounded-md p-1.5 text-muted-foreground hover:bg-muted disabled:opacity-60"
                      >
                        <X className="h-3.5 w-3.5" aria-hidden />
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            <div className="flex items-center gap-2">
              {recent.length === 0 ? (
                <button
                  type="button"
                  onClick={() => setStep('welcome')}
                  disabled={checking}
                  className="inline-flex items-center gap-1 rounded-md px-3 py-2 text-sm text-muted-foreground hover:bg-muted disabled:opacity-60"
                >
                  <ArrowLeft className="h-4 w-4" aria-hidden />
                  {t('onboarding.server.back')}
                </button>
              ) : null}
              <button
                type="submit"
                disabled={checking}
                className="flex-1 rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-60"
              >
                {checking ? t('onboarding.server.checking') : t('onboarding.server.submit')}
              </button>
            </div>
          </form>
        ) : null}

        {step === 'admin' && found ? (
          <form
            className="space-y-5"
            onSubmit={(event) => {
              event.preventDefault();
              submitAdminPath();
            }}
          >
            <div className="space-y-1">
              <h1 className="text-lg font-semibold">{t('onboarding.admin.title')}</h1>
              <p className="text-sm text-muted-foreground">{t('onboarding.admin.lead')}</p>
            </div>
            <div className="space-y-2">
              <label htmlFor="admin-path" className="text-sm font-medium">
                {t('onboarding.admin.label')}
              </label>
              <input
                id="admin-path"
                type="text"
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                autoFocus
                placeholder={t('onboarding.admin.placeholder')}
                value={adminInput}
                onChange={(e) => {
                  setAdminInput(e.target.value);
                  if (adminError) setAdminError(false);
                }}
                aria-invalid={adminError ? true : undefined}
                aria-describedby="admin-path-hint"
                className="w-full rounded-md border border-input bg-background px-3 py-2 font-mono text-sm outline-none focus:ring-2 focus:ring-ring"
              />
              {adminError ? (
                <p role="alert" className="text-sm text-destructive">
                  {t('onboarding.admin.invalid')}
                </p>
              ) : (
                <p id="admin-path-hint" className="text-xs text-muted-foreground">
                  {t('onboarding.admin.hint')}
                </p>
              )}
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setStep('server')}
                className="inline-flex items-center gap-1 rounded-md px-3 py-2 text-sm text-muted-foreground hover:bg-muted"
              >
                <ArrowLeft className="h-4 w-4" aria-hidden />
                {t('onboarding.server.back')}
              </button>
              <button
                type="submit"
                className="flex-1 rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground transition-opacity hover:opacity-90"
              >
                {t('onboarding.admin.submit')}
              </button>
            </div>
          </form>
        ) : null}

        {step === 'connected' && found ? (
          <div className="space-y-5">
            <div className="space-y-2">
              <h1 className="flex items-center gap-2 text-lg font-semibold">
                <CheckCircle2 className="h-5 w-5 text-emerald-600" aria-hidden />
                {t('onboarding.connected.title')}
              </h1>
              <p className="text-sm text-muted-foreground">{t('onboarding.connected.lead')}</p>
              <dl className="space-y-1 rounded-md bg-muted px-3 py-2 text-sm">
                <div className="flex gap-2">
                  <dt className="shrink-0 text-muted-foreground">{t('onboarding.connected.server')}</dt>
                  <dd className="min-w-0 break-all font-mono">{found.url}</dd>
                </div>
                {found.setup !== 'uninitialized' && adminPath ? (
                  <div className="flex gap-2">
                    <dt className="shrink-0 text-muted-foreground">{t('onboarding.connected.adminPath')}</dt>
                    <dd className="min-w-0 break-all font-mono">{adminPath}</dd>
                  </div>
                ) : null}
              </dl>
              {found.setup === 'uninitialized' ? (
                <p className="text-sm text-muted-foreground">{t('onboarding.connected.needsSetup')}</p>
              ) : null}
              {found.status === 'degraded' ? (
                <p role="status" className="flex gap-2 text-sm text-amber-700 dark:text-amber-400">
                  <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
                  {t('onboarding.connected.degraded')}
                </p>
              ) : null}
            </div>
            <div className="space-y-2">
              <button
                type="button"
                autoFocus
                onClick={finish}
                className="inline-flex w-full items-center justify-center gap-2 rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground transition-opacity hover:opacity-90"
              >
                <LogIn className="h-4 w-4" aria-hidden />
                {found.setup === 'uninitialized' ? t('onboarding.connected.startSetup') : t('onboarding.connected.continue')}
              </button>
              <button
                type="button"
                onClick={() => {
                  setFound(null);
                  setStep('server');
                }}
                className="w-full rounded-md px-3 py-2 text-sm text-muted-foreground hover:bg-muted"
              >
                {t('onboarding.connected.change')}
              </button>
            </div>
          </div>
        ) : null}
      </section>
    </main>
  );
}

function WelcomeStep({ t, onStart }: { t: ShellT; onStart: () => void }) {
  return (
    <div className="space-y-5">
      <div className="space-y-2">
        <h1 className="text-xl font-semibold tracking-tight">{t('onboarding.welcome.title')}</h1>
        <p className="text-sm text-muted-foreground">{t('onboarding.welcome.lead')}</p>
      </div>
      <ul className="space-y-3 text-sm">
        <li className="flex gap-3">
          <Server className="mt-0.5 h-4 w-4 shrink-0 text-primary" aria-hidden />
          {t('onboarding.welcome.pointServer')}
        </li>
        <li className="flex gap-3">
          <LogIn className="mt-0.5 h-4 w-4 shrink-0 text-primary" aria-hidden />
          {t('onboarding.welcome.pointSignIn')}
        </li>
        <li className="flex gap-3">
          <KeyRound className="mt-0.5 h-4 w-4 shrink-0 text-primary" aria-hidden />
          {t('onboarding.welcome.pointKeychain')}
        </li>
      </ul>
      <button
        type="button"
        autoFocus
        onClick={onStart}
        className="w-full rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground transition-opacity hover:opacity-90"
      >
        {t('onboarding.welcome.start')}
      </button>
    </div>
  );
}

const ERROR_KEYS: Record<Failure['reason'], string> = {
  empty: 'onboarding.errors.empty',
  invalid: 'onboarding.errors.invalid',
  'unsupported-scheme': 'onboarding.errors.unsupportedScheme',
  insecure: 'onboarding.errors.insecure',
  offline: 'onboarding.errors.offline',
  unreachable: 'onboarding.errors.unreachable',
  timeout: 'onboarding.errors.timeout',
  protected: 'onboarding.errors.protected',
  'not-lumibase': 'onboarding.errors.notLumibase',
  'server-error': 'onboarding.errors.serverError',
};

function FailureMessage({ t, failure, url }: { t: ShellT; failure: Failure; url: string }) {
  const status = 'httpStatus' in failure && failure.httpStatus ? String(failure.httpStatus) : '3xx';
  return (
    <div role="alert" className="space-y-2 text-sm text-destructive">
      <p>{t(ERROR_KEYS[failure.reason], { url, status })}</p>
      {failure.reason === 'unreachable' ? <CopyableOrigin t={t} origin={shellOrigin()} /> : null}
    </div>
  );
}

function CopyableOrigin({ t, origin }: { t: ShellT; origin: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex items-center gap-2 rounded-md bg-muted px-2 py-1 text-foreground">
      <code className="min-w-0 flex-1 truncate font-mono text-xs">{origin}</code>
      <button
        type="button"
        onClick={() => {
          void navigator.clipboard
            ?.writeText(origin)
            .then(() => setCopied(true))
            .catch(() => undefined);
        }}
        className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs text-muted-foreground hover:bg-background"
      >
        {copied ? <Check className="h-3 w-3" aria-hidden /> : <Copy className="h-3 w-3" aria-hidden />}
        {copied ? t('onboarding.copied') : t('onboarding.copy')}
      </button>
    </div>
  );
}
