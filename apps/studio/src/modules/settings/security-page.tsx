import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { lazy, Suspense, useId, useState } from 'react';
import { Check, Copy, Loader2, Shield } from 'lucide-react';
import { getActiveSite, getActiveToken } from '@/lib/api';
import { getApiBaseUrl } from '@/lib/api-base';
import { SESSIONS_QUERY_KEY, SessionsSection } from './sessions-section';
import { ChangePasswordSection } from './change-password-section';
import { SECURITY_HISTORY_QUERY_KEY, SecurityHistorySection } from './security-history-section';
import { PasskeysSection } from './passkeys-section';
import { DeleteAccountSection } from './delete-account-section';
import {
  adoptUpgradedSession,
  isTfaVerificationRequired,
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

export function SecuritySettingsPage() {
  const qc = useQueryClient();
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

  const statusQuery = useQuery({ queryKey: ['me-tfa'], queryFn: fetchStatus });
  const enabled = statusQuery.data?.enabled ?? false;

  const setupMutation = useMutation({
    mutationFn: async () => {
      const res = await fetch(url('/api/v1/me/tfa/setup'), {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify({ password }),
      });
      const body = await res.json().catch(() => null) as { data?: { secret?: string; otpauthUrl?: string }; errors?: { message?: string }[] };
      if (!res.ok) throw new Error(body?.errors?.[0]?.message ?? 'Setup failed.');
      return body.data!;
    },
    onSuccess: (data) => {
      setSetupSecret(data.secret ?? null);
      setOtpauthUrl(data.otpauthUrl ?? null);
      setPassword('');
      setMessage(null);
    },
    onError: (err: Error) => setMessage(err.message),
  });

  const confirmMutation = useMutation({
    mutationFn: async () => {
      if (!setupSecret) throw new Error('Start setup first.');
      const res = await fetch(url('/api/v1/me/tfa/confirm'), {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify({ secret: setupSecret, code }),
      });
      const body = await res.json().catch(() => null) as {
        data?: { recoveryCodes?: string[]; session?: UpgradedSession | null };
        errors?: { message?: string }[];
      };
      if (!res.ok) throw new Error(body?.errors?.[0]?.message ?? 'Confirmation failed.');
      return { codes: body.data!.recoveryCodes ?? [], session: body.data!.session ?? null };
    },
    onSuccess: ({ codes, session }) => {
      // The server upgraded this session to TFA-verified (#1048): adopt the
      // new pair before anything refetches, or `enforceTfa` refuses it.
      adoptUpgradedSession(session);
      setRecoveryCodes(codes);
      setSetupSecret(null);
      setOtpauthUrl(null);
      setCode('');
      void qc.invalidateQueries({ queryKey: ['me-tfa'] });
      // Enrolment signs out every other session server-side (#730).
      void qc.invalidateQueries({ queryKey: SESSIONS_QUERY_KEY });
      void qc.invalidateQueries({ queryKey: SECURITY_HISTORY_QUERY_KEY });
    },
    onError: (err: Error) => setMessage(err.message),
  });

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
      setRecoveryCodes(null);
      void qc.invalidateQueries({ queryKey: ['me-tfa'] });
      void qc.invalidateQueries({ queryKey: SECURITY_HISTORY_QUERY_KEY });
    },
    onError: (err: Error) => setMessage(err.message),
  });

  const tfaRequired = typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('tfa') === 'required';
  const showingRecoveryCodes = (recoveryCodes?.length ?? 0) > 0;
  // Never leave the page on a `TFA_REQUIRED` while enrolling or while the
  // one-time recovery codes are on screen (#1048).
  useHoldTfaRedirect(setupSecret !== null || confirmMutation.isPending || showingRecoveryCodes);

  return (
    <div className="mx-auto max-w-2xl space-y-6 p-6">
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
        <h2 className="font-medium">Two-factor authentication (TOTP)</h2>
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

        {statusQuery.isSuccess && !enabled && !setupSecret ? (
          <div className="space-y-3">
            <label htmlFor={passwordId} className="block text-sm font-medium">Confirm password to begin setup</label>
            <input
              id={passwordId}
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="block w-full rounded-md border border-border px-3 py-2 text-sm"
            />
            <button
              type="button"
              disabled={setupMutation.isPending || password.length === 0}
              onClick={() => setupMutation.mutate()}
              className="inline-flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-60"
            >
              {setupMutation.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
              Enable 2FA
            </button>
          </div>
        ) : null}

        {setupSecret ? (
          <div className="space-y-3">
            {otpauthUrl ? (
              <>
                <p className="text-sm">Scan this QR code with your authenticator app:</p>
                <Suspense fallback={<div className="h-52 w-52 rounded-md bg-muted" aria-hidden="true" />}>
                  <TotpQrCode value={otpauthUrl} />
                </Suspense>
                <p className="text-sm text-muted-foreground">Can&apos;t scan it? Enter this secret instead:</p>
              </>
            ) : (
              <p className="text-sm">Add this secret to your authenticator app:</p>
            )}
            <div className="flex items-start gap-2">
              <code className="block min-w-0 flex-1 break-all rounded bg-muted p-2 text-xs" data-testid="totp-secret">{setupSecret}</code>
              <CopySecretButton value={setupSecret} />
            </div>
            {otpauthUrl ? (
              <details className="text-xs text-muted-foreground">
                <summary className="cursor-pointer select-none">Show setup URI</summary>
                <p className="mt-1 break-all font-mono">{otpauthUrl}</p>
              </details>
            ) : null}
            <label htmlFor={codeId} className="block text-sm font-medium">Enter the 6-digit code</label>
            <input
              id={codeId}
              inputMode="numeric"
              pattern="[0-9]*"
              maxLength={8}
              value={code}
              onChange={(e) => setCode(e.target.value)}
              className="block w-full rounded-md border border-border px-3 py-2 text-sm"
            />
            <button
              type="button"
              disabled={confirmMutation.isPending || code.length < 6}
              onClick={() => confirmMutation.mutate()}
              className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-60"
            >
              Confirm and enable
            </button>
          </div>
        ) : null}

        {recoveryCodes?.length ? (
          <div className="space-y-2 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm dark:border-amber-800 dark:bg-amber-950/30">
            <p className="font-medium">Save these recovery codes — shown once:</p>
            <ul className="font-mono text-xs space-y-1">
              {recoveryCodes.map((c) => (
                <li key={c}>{c}</li>
              ))}
            </ul>
            <button
              type="button"
              onClick={() => setRecoveryCodes(null)}
              className="rounded-md border border-amber-400 px-3 py-1 text-xs font-medium dark:border-amber-700"
            >
              I have saved these codes
            </button>
          </div>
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
