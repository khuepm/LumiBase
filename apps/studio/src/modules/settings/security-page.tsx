import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { lazy, Suspense, useCallback, useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { Check, Copy, Loader2, Shield } from 'lucide-react';
import { getActiveSite, getActiveToken } from '@/lib/api';
import { getApiBaseUrl } from '@/lib/api-base';
import { SESSIONS_QUERY_KEY, SessionsSection } from './sessions-section';
import { ChangePasswordSection } from './change-password-section';
import { SECURITY_HISTORY_QUERY_KEY, SecurityHistorySection } from './security-history-section';
import { PasskeysSection } from './passkeys-section';
import { DeleteAccountSection } from './delete-account-section';
import { LeaveGuard } from './leave-guard';
import { MissingRecoveryCodes, RecoveryCodesPanel, WaitNotice } from './recovery-codes';
import {
  clearRecoveryCodesUnsaved,
  markRecoveryCodesUnsaved,
  recoveryCodesUnsaved,
} from './recovery-codes-unsaved';
import { useSecurityT } from './security-i18n';
import {
  adoptUpgradedSession,
  isTfaVerificationRequired,
  TfaRequiredError,
  throwIfTfaRequired,
  TfaReverifyNotice,
  useHoldTfaRedirect,
  type UpgradedSession,
} from './tfa-session';

// The QR encoder is only needed during TOTP setup: keep it out of the page
// chunk and the initial bundle (#1047).
const TotpQrCode = lazy(() => import('./totp-qr-code'));

interface TotpStatus {
  enabled: boolean;
  enrolledAt: string | null;
  recoveryCodesRemaining: number;
}

/**
 * `/api/v1/me/tfa*` sits behind `withAuth`, which only reads the
 * `Authorization` header — there is no session cookie. The bearer token has to
 * be attached explicitly, and the base URL resolved through `getApiBaseUrl()`
 * so the page also works when the Studio is served from a different origin
 * than the CMS (standalone Pages deploy, desktop shell — contract C2).
 */
const headers = () => ({
  Accept: 'application/json',
  'Content-Type': 'application/json',
  'X-Lumi-Site': getActiveSite(),
  'X-Lumi-Client': 'studio',
  Authorization: `Bearer ${getActiveToken()}`,
});

const url = (path: string) => `${getApiBaseUrl()}${path}`;

async function fetchStatus(): Promise<TotpStatus> {
  const res = await fetch(url('/api/v1/me/tfa'), { headers: headers() });
  await throwIfTfaRequired(res);
  if (!res.ok) throw new Error('Failed to load two-factor settings.');
  const json = (await res.json()) as { data: TotpStatus };
  return json.data;
}

/** A refusal from the enrolment endpoints; `code` null = no usable answer. */
class EnrolmentError extends Error {
  constructor(readonly code: string | null, message: string) {
    super(message);
    this.name = 'EnrolmentError';
  }
}

/** These mean the secret on screen is dead: go back to the password step. */
const RESTART_CODES = new Set(['SETUP_EXPIRED', 'SETUP_SUPERSEDED']);

type ConfirmResult =
  | { codes: string[]; session: UpgradedSession | null }
  /** 2FA is on, but the answer carrying the recovery codes never arrived. */
  | { codes: null };

async function postTfa<T>(path: string, body: unknown, networkMessage: string, fallback: string): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url(path), { method: 'POST', headers: headers(), body: JSON.stringify(body) });
  } catch {
    throw new EnrolmentError(null, networkMessage);
  }
  const json = (await res.json().catch(() => null)) as { data?: T; errors?: { code?: string; message?: string }[] } | null;
  if (res.ok && json?.data) return json.data;
  const error = json?.errors?.[0];
  const answered = !res.ok && res.status < 500;
  throw new EnrolmentError(answered ? error?.code ?? 'UNKNOWN' : null, error?.message ?? fallback);
}

export function SecuritySettingsPage() {
  const qc = useQueryClient();
  const t = useSecurityT();
  const passwordId = useId();
  const codeId = useId();
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [setupSecret, setSetupSecret] = useState<string | null>(null);
  const [otpauthUrl, setOtpauthUrl] = useState<string | null>(null);
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);
  const [recoveryCode, setRecoveryCode] = useState('');
  const [disableWithRecovery, setDisableWithRecovery] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [setupError, setSetupError] = useState<string | null>(null);
  const [codesUnsaved, setCodesUnsaved] = useState(() => recoveryCodesUnsaved('totp'));
  const [regenerating, setRegenerating] = useState(false);
  const codeRef = useRef<HTMLInputElement>(null);
  // `isPending` only turns true on the next render; two submits can come first.
  const submitting = useRef(false);

  const closeSetup = useCallback(() => {
    setSetupSecret(null);
    setOtpauthUrl(null);
    setCode('');
  }, []);

  const statusQuery = useQuery({ queryKey: ['me-tfa'], queryFn: fetchStatus });
  const enabled = statusQuery.data?.enabled ?? false;

  const setupMutation = useMutation({
    mutationFn: () =>
      postTfa<{ secret?: string; otpauthUrl?: string }>(
        '/api/v1/me/tfa/setup', { password }, t('errors.network'), t('errors.setupFailed'),
      ),
    onMutate: () => setSetupError(null),
    onSuccess: (data) => {
      setSetupSecret(data.secret ?? null);
      setOtpauthUrl(data.otpauthUrl ?? null);
      setPassword('');
      setMessage(null);
    },
    onError: (err: Error) => {
      setSetupError(err.message);
      // Enabled meanwhile in another tab: show the real state.
      if (err instanceof EnrolmentError && err.code === 'TFA_ALREADY_ENABLED') {
        void qc.invalidateQueries({ queryKey: ['me-tfa'] });
      }
    },
    onSettled: () => {
      submitting.current = false;
    },
  });

  const confirmMutation = useMutation({
    mutationFn: async (): Promise<ConfirmResult> => {
      // Set before sending: from here on the server may enable 2FA even if
      // this page never gets the answer (#1191).
      markRecoveryCodesUnsaved('totp');
      try {
        const data = await postTfa<{ recoveryCodes?: string[]; session?: UpgradedSession | null }>(
          '/api/v1/me/tfa/confirm',
          { secret: setupSecret, code: code.trim() },
          t('errors.network'),
          t('errors.confirmFailed'),
        );
        return { codes: data.recoveryCodes ?? [], session: data.session ?? null };
      } catch (err) {
        const refusal = err instanceof EnrolmentError ? err.code : null;
        if (refusal === 'TFA_ALREADY_ENABLED') return { codes: null };
        if (refusal !== null) {
          clearRecoveryCodesUnsaved('totp');
          throw err;
        }
        // No usable answer: ask whether the confirmation went through.
        const applied = await fetchStatus().then((s) => s.enabled, (e: unknown) => e instanceof TfaRequiredError && e.reason === 'verification_required');
        if (applied) return { codes: null };
        throw err;
      }
    },
    onMutate: () => setSetupError(null),
    onSuccess: (result) => {
      // The server upgraded this session to TFA-verified (#1048): adopt the
      // new pair before anything refetches, or `enforceTfa` refuses it.
      if (result.codes) {
        adoptUpgradedSession(result.session);
        // Do not keep saying "Disabled" beside the codes until the refetch.
        qc.setQueryData<TotpStatus>(['me-tfa'], {
          enabled: true,
          enrolledAt: new Date().toISOString(),
          recoveryCodesRemaining: result.codes.length,
        });
      }
      setRecoveryCodes(result.codes);
      setCodesUnsaved(true);
      closeSetup();
      setMessage(null);
      void qc.invalidateQueries({ queryKey: ['me-tfa'] });
      // Enrolment signs out every other session server-side (#730).
      void qc.invalidateQueries({ queryKey: SESSIONS_QUERY_KEY });
      void qc.invalidateQueries({ queryKey: SECURITY_HISTORY_QUERY_KEY });
    },
    onError: (err: Error) => {
      const refusal = err instanceof EnrolmentError ? err.code : null;
      const known = refusal === 'INVALID_CODE' || (refusal !== null && RESTART_CODES.has(refusal));
      setSetupError(known ? t(`errors.${refusal}`) : err.message);
      if (refusal !== null && RESTART_CODES.has(refusal)) closeSetup();
    },
    onSettled: () => {
      submitting.current = false;
    },
  });
  const confirming = confirmMutation.isPending;

  // The field was disabled while waiting, which drops focus: give it back,
  // with the rejected code selected so typing replaces it.
  useEffect(() => {
    if (!confirmMutation.isError) return;
    codeRef.current?.focus();
    codeRef.current?.select();
  }, [confirmMutation.isError, confirmMutation.submittedAt]);

  const submitOnce = (ready: boolean, mutate: () => void) => (e: FormEvent) => {
    e.preventDefault();
    if (!ready || submitting.current) return;
    submitting.current = true;
    mutate();
  };

  const regenerateCodes = async (input: { password: string; code: string }) => {
    try {
      const data = await postTfa<{ recoveryCodes?: string[] }>(
        '/api/v1/me/tfa/recovery-codes', input, t('errors.network'), t('errors.regenerateFailed'),
      );
      return data.recoveryCodes ?? [];
    } catch (err) {
      if (err instanceof EnrolmentError && err.code === 'INVALID_CODE') throw new Error(t('errors.regenerateCode'));
      throw err;
    }
  };

  const recoveryCodesSettled = () => {
    clearRecoveryCodesUnsaved('totp');
    setCodesUnsaved(false);
    setRecoveryCodes(null);
  };

  const disableMutation = useMutation({
    mutationFn: async () => {
      const res = await fetch(url('/api/v1/me/tfa'), {
        method: 'DELETE',
        headers: headers(),
        // A recovery code is the only way out when the encryption key that
        // wrapped this seed is gone: authenticator codes can no longer be
        // verified, so requiring one would strand the account.
        body: JSON.stringify(
          disableWithRecovery ? { password, recoveryCode } : { password, code },
        ),
      });
      const body = await res.json().catch(() => null) as { errors?: { message?: string }[] };
      if (!res.ok) throw new Error(body?.errors?.[0]?.message ?? 'Disable failed.');
    },
    onSuccess: () => {
      setPassword('');
      setCode('');
      setRecoveryCode('');
      setDisableWithRecovery(false);
      recoveryCodesSettled();
      void qc.invalidateQueries({ queryKey: ['me-tfa'] });
      void qc.invalidateQueries({ queryKey: SECURITY_HISTORY_QUERY_KEY });
    },
    onError: (err: Error) => setMessage(err.message),
  });

  const tfaRequired = typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('tfa') === 'required';
  const showingRecoveryCodes = (recoveryCodes?.length ?? 0) > 0;
  // Never leave the page on a `TFA_REQUIRED` while enrolling or while the
  // one-time recovery codes are on screen (#1048).
  useHoldTfaRedirect(setupSecret !== null || confirming || regenerating || showingRecoveryCodes);

  return (
    <div className="mx-auto max-w-2xl space-y-6 p-6">
      <LeaveGuard
        active={confirming || regenerating || showingRecoveryCodes}
        title={t(confirming ? 'leave.pendingTitle' : 'leave.codesTitle')}
        body={t(confirming ? 'leave.pendingBody' : 'leave.codesBody')}
        stay={t('leave.stay')}
        leave={t('leave.leave')}
      />
      <header className="space-y-1">
        <h1 className="flex items-center gap-2 text-xl font-semibold">
          <Shield className="h-5 w-5" aria-hidden="true" />
          Security
        </h1>
        <p className="text-sm text-muted-foreground">
          Manage two-factor authentication, your password and the devices signed in to your account, review your security history, or delete your account.
        </p>
      </header>

      {tfaRequired ? (
        // Sent here by the API client after a `403 TFA_REQUIRED` (#987).
        <div role="status" className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-100">
          <p className="font-medium">Two-factor authentication is required for your role.</p>
          <p>
            Set up an authenticator app or a passkey below. Once it is confirmed, this session counts as verified and the rest of the Studio opens.
          </p>
        </div>
      ) : null}

      {message ? (
        <p role="alert" className="text-sm text-red-600">{message}</p>
      ) : null}

      <section className="rounded-md border border-border bg-background p-4 space-y-3">
        <h2 className="font-medium">{t('title')}</h2>
        {statusQuery.isPending ? (
          <p className="text-sm text-muted-foreground">Loading…</p>
        ) : statusQuery.isError && isTfaVerificationRequired(statusQuery.error) ? (
          <TfaReverifyNotice blocked={showingRecoveryCodes} />
        ) : statusQuery.isError ? (
          // Never fall through to "Disabled" on a failed load: that reads as a
          // definite security state and would invite a second enrollment.
          <p role="alert" className="text-sm text-red-600">
            Could not load two-factor status. Reload to try again.
          </p>
        ) : (
          <p className="text-sm text-muted-foreground">
            Status: {enabled ? 'Enabled' : 'Disabled'}
            {enabled && statusQuery.data?.recoveryCodesRemaining != null
              ? ` · ${statusQuery.data.recoveryCodesRemaining} recovery codes remaining`
              : null}
          </p>
        )}

        {statusQuery.isSuccess && !enabled && !setupSecret && !showingRecoveryCodes ? (
          <form
            className="space-y-3"
            aria-busy={setupMutation.isPending}
            onSubmit={submitOnce(password.length > 0, () => setupMutation.mutate())}
          >
            <label htmlFor={passwordId} className="block text-sm font-medium">{t('setup.password')}</label>
            <input
              id={passwordId}
              type="password"
              autoComplete="current-password"
              value={password}
              disabled={setupMutation.isPending}
              onChange={(e) => setPassword(e.target.value)}
              className="block w-full rounded-md border border-border px-3 py-2 text-sm disabled:opacity-60"
            />
            {setupError ? <p role="alert" className="text-sm text-red-600">{setupError}</p> : null}
            <WaitNotice active={setupMutation.isPending} text={t('wait.setup')} />
            <button
              type="submit"
              disabled={setupMutation.isPending || password.length === 0}
              className="inline-flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-60"
            >
              {setupMutation.isPending ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : null}
              {setupMutation.isPending ? t('setup.starting') : t('setup.start')}
            </button>
          </form>
        ) : null}

        {setupSecret ? (
          <form
            className="space-y-3"
            aria-busy={confirming}
            onSubmit={submitOnce(code.trim().length >= 6, () => confirmMutation.mutate())}
          >
            {otpauthUrl ? (
              <>
                <p className="text-sm">{t('setup.scan')}</p>
                <Suspense fallback={<div className="h-52 w-52 rounded-md bg-muted" aria-hidden="true" />}>
                  <TotpQrCode value={otpauthUrl} />
                </Suspense>
                <p className="text-sm text-muted-foreground">{t('setup.cantScan')}</p>
              </>
            ) : (
              <p className="text-sm">{t('setup.addSecret')}</p>
            )}
            <div className="flex items-start gap-2">
              <code className="block min-w-0 flex-1 break-all rounded bg-muted p-2 text-xs" data-testid="totp-secret">{setupSecret}</code>
              <CopySecretButton value={setupSecret} />
            </div>
            {otpauthUrl ? (
              <details className="text-xs text-muted-foreground">
                <summary className="cursor-pointer select-none">{t('setup.showUri')}</summary>
                <p className="mt-1 break-all font-mono">{otpauthUrl}</p>
              </details>
            ) : null}
            <label htmlFor={codeId} className="block text-sm font-medium">{t('setup.code')}</label>
            <input
              ref={codeRef}
              id={codeId}
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="[0-9]*"
              maxLength={8}
              value={code}
              disabled={confirming}
              aria-invalid={setupError ? true : undefined}
              aria-describedby={setupError ? `${codeId}-error` : undefined}
              onChange={(e) => setCode(e.target.value)}
              className="block w-full rounded-md border border-border px-3 py-2 text-sm disabled:opacity-60"
            />
            {setupError ? (
              <p id={`${codeId}-error`} role="alert" className="text-sm text-red-600">{setupError}</p>
            ) : null}
            <WaitNotice active={confirming} text={t('wait.confirm')} />
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="submit"
                disabled={confirming || code.trim().length < 6}
                className="inline-flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-60"
              >
                {confirming ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : null}
                {confirming ? t('setup.confirming') : t('setup.confirm')}
              </button>
              <button
                type="button"
                disabled={confirming}
                onClick={() => {
                  closeSetup();
                  setSetupError(null);
                }}
                className="rounded-md border border-border px-4 py-2 text-sm disabled:opacity-60"
              >
                {t('setup.cancel')}
              </button>
            </div>
          </form>
        ) : null}

        {recoveryCodes?.length ? (
          <RecoveryCodesPanel codes={recoveryCodes} onSaved={recoveryCodesSettled} />
        ) : enabled && codesUnsaved ? (
          <MissingRecoveryCodes
            factor="totp"
            regenerate={regenerateCodes}
            onPendingChange={setRegenerating}
            onCodes={(codes) => {
              setRecoveryCodes(codes);
              void qc.invalidateQueries({ queryKey: ['me-tfa'] });
            }}
            onDismiss={recoveryCodesSettled}
          />
        ) : null}

        {enabled ? (
          <div className="space-y-3 border-t border-border pt-4">
            <p className="text-sm font-medium">Disable 2FA</p>
            <input
              type="password"
              placeholder="Password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="block w-full rounded-md border border-border px-3 py-2 text-sm"
            />
            {disableWithRecovery ? (
              <input
                type="text"
                placeholder="Recovery code"
                value={recoveryCode}
                onChange={(e) => setRecoveryCode(e.target.value)}
                className="block w-full rounded-md border border-border px-3 py-2 text-sm"
              />
            ) : (
              <input
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                placeholder="Current TOTP code"
                value={code}
                onChange={(e) => setCode(e.target.value)}
                className="block w-full rounded-md border border-border px-3 py-2 text-sm"
              />
            )}
            <button
              type="button"
              className="text-sm text-primary underline-offset-2 hover:underline"
              onClick={() => {
                setDisableWithRecovery((v) => !v);
                setMessage(null);
              }}
            >
              {disableWithRecovery
                ? 'Use an authenticator code instead'
                : "Use a recovery code instead (if your authenticator no longer works)"}
            </button>
            <button
              type="button"
              disabled={
                disableMutation.isPending ||
                password.length === 0 ||
                (disableWithRecovery ? recoveryCode.length === 0 : code.length < 6)
              }
              onClick={() => disableMutation.mutate()}
              className="block rounded-md border border-destructive px-4 py-2 text-sm text-destructive disabled:opacity-60"
            >
              Disable 2FA
            </button>
          </div>
        ) : null}
      </section>

      <ChangePasswordSection />
      <PasskeysSection />

      <SessionsSection />

      <SecurityHistorySection />

      <DeleteAccountSection />
    </div>
  );
}

function CopySecretButton({ value }: { value: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      aria-label={copied ? 'Secret copied' : 'Copy secret'}
      onClick={() => {
        void navigator.clipboard?.writeText(value).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1200);
        }).catch(() => undefined);
      }}
      className="rounded-md border border-border p-2 text-muted-foreground hover:bg-accent hover:text-foreground"
    >
      {copied ? <Check className="h-4 w-4 text-emerald-600" aria-hidden="true" /> : <Copy className="h-4 w-4" aria-hidden="true" />}
    </button>
  );
}

export default SecuritySettingsPage;
