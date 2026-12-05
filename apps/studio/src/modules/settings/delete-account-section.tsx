import { useMutation, useQuery } from '@tanstack/react-query';
import { useId, useState, type FormEvent } from 'react';
import { AlertTriangle, Download, Fingerprint, Loader2, Trash2 } from 'lucide-react';
import type { AccountDeletionPreflight, AccountDeletionPasskeyInput } from '@lumibase/contracts/schemas';
import { getActiveSite, getActiveToken, handleUnauthorized } from '@/lib/api';
import { getApiBaseUrl } from '@/lib/api-base';
import { passkeyErrorMessage, passkeysSupported, promptPasskey } from '@/lib/passkeys';
import type { PublicKeyCredentialRequestOptionsJSON } from '@simplewebauthn/browser';

/**
 * Delete account (#1049) — Settings → Security, danger zone.
 *
 * `GET /api/v1/me/delete` says what the account must re-prove (password, a
 * second factor) and what blocks deletion (last owner / last admin); the
 * dialog asks for exactly that and `POST /api/v1/me/delete` deletes. The
 * server revokes every session, so on success the Studio signs out locally
 * and goes to the login page.
 *
 * Same bearer + `getApiBaseUrl()` plumbing as the other Security sections
 * (desktop shell contract C2).
 */

export const DELETE_ACCOUNT_QUERY_KEY = ['me-delete-preflight'] as const;

const headers = () => ({
  Accept: 'application/json',
  'Content-Type': 'application/json',
  'X-Lumi-Site': getActiveSite(),
  'X-Lumi-Client': 'studio',
  Authorization: `Bearer ${getActiveToken()}`,
});

const url = (path: string) => `${getApiBaseUrl()}${path}`;

const BLOCKER_TEXT: Record<string, string> = {
  LAST_ORGANIZATION_OWNER: 'You are the last owner of an organization. Make another member an owner first.',
  LAST_SITE_ADMIN: 'You are the last administrator of a site. Give another member the administrator role first.',
  LAST_INSTANCE_ADMIN: 'You are the instance bootstrap admin and no other administrator exists. Add one first.',
};

async function errorMessage(res: Response, fallback: string): Promise<string> {
  const body = (await res.json().catch(() => null)) as { errors?: { message?: string }[] } | null;
  return body?.errors?.[0]?.message ?? fallback;
}

async function fetchPreflight(): Promise<AccountDeletionPreflight> {
  const res = await fetch(url('/api/v1/me/delete'), { headers: headers() });
  if (!res.ok) throw new Error(await errorMessage(res, 'Could not load account deletion settings.'));
  return ((await res.json()) as { data: AccountDeletionPreflight }).data;
}

/** Save `GET /me/data-export` as a file before the account goes. */
async function downloadMyData(): Promise<void> {
  const res = await fetch(url('/api/v1/me/data-export'), { headers: headers() });
  if (!res.ok) throw new Error(await errorMessage(res, 'Data export failed.'));
  const blob = await res.blob();
  if (typeof URL.createObjectURL !== 'function') return;
  const href = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = href;
  a.download = 'lumibase-data-export.json';
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(href);
}

async function passkeyAssertion(): Promise<AccountDeletionPasskeyInput> {
  const res = await fetch(url('/api/v1/me/delete/passkey-options'), { method: 'POST', headers: headers(), body: '{}' });
  if (!res.ok) throw new Error(await errorMessage(res, 'Passkey confirmation is not available.'));
  const { data } = (await res.json()) as {
    data: { ceremonyId: string; options: PublicKeyCredentialRequestOptionsJSON };
  };
  let response;
  try {
    response = await promptPasskey(data.options);
  } catch (err) {
    throw new Error(passkeyErrorMessage(err, 'Passkey confirmation failed.'));
  }
  return { ceremonyId: data.ceremonyId, response: response as unknown as AccountDeletionPasskeyInput['response'] };
}

export function DeleteAccountSection() {
  const [open, setOpen] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const query = useQuery({ queryKey: DELETE_ACCOUNT_QUERY_KEY, queryFn: fetchPreflight });
  const preflight = query.data;
  const blocked = (preflight?.blockers.length ?? 0) > 0;
  const canStart = preflight !== undefined && !blocked && preflight.reauthAvailable;

  async function onExport() {
    setExporting(true);
    setExportError(null);
    try {
      await downloadMyData();
    } catch (err) {
      setExportError(err instanceof Error ? err.message : 'Data export failed.');
    } finally {
      setExporting(false);
    }
  }

  return (
    <section
      aria-labelledby="delete-account-heading"
      className="space-y-3 rounded-md border border-destructive/50 bg-destructive/5 p-4"
    >
      <h2 id="delete-account-heading" className="flex items-center gap-2 font-medium text-destructive">
        <AlertTriangle className="h-4 w-4" aria-hidden="true" />
        Delete account
      </h2>
      <p className="text-sm text-muted-foreground">
        Deleting your account signs you out everywhere, removes your passkeys and two-factor settings, and revokes the
        API keys you created. You will not be able to sign in again. Download a copy of your data first if you want
        to keep it.
      </p>

      <button
        type="button"
        onClick={() => void onExport()}
        disabled={exporting}
        className="inline-flex items-center gap-2 rounded-md border border-border bg-background px-3 py-2 text-sm disabled:opacity-60"
      >
        {exporting ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Download className="h-4 w-4" aria-hidden="true" />}
        Download my data
      </button>
      {exportError ? <p role="alert" className="text-sm text-red-600">{exportError}</p> : null}

      {query.isPending ? (
        <p className="text-sm text-muted-foreground">Loading…</p>
      ) : query.isError ? (
        <p role="alert" className="text-sm text-red-600">{(query.error as Error).message}</p>
      ) : blocked ? (
        <div role="status" className="space-y-1 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-100">
          <p className="font-medium">Your account cannot be deleted yet.</p>
          <ul className="list-disc ps-5">
            {preflight!.blockers.map((b) => (
              <li key={b.code}>
                {BLOCKER_TEXT[b.code] ?? b.code}
                {b.ids.length > 0 ? <span className="font-mono text-xs"> ({b.ids.join(', ')})</span> : null}
              </li>
            ))}
          </ul>
        </div>
      ) : !preflight!.reauthAvailable ? (
        <p role="status" className="text-sm text-muted-foreground">
          Your account signs in through an external identity provider, so it cannot confirm its identity here. Ask an
          administrator to remove it.
        </p>
      ) : null}

      <div>
        <button
          type="button"
          disabled={!canStart}
          onClick={() => setOpen(true)}
          className="inline-flex items-center gap-2 rounded-md border border-destructive bg-destructive px-4 py-2 text-sm font-medium text-destructive-foreground disabled:opacity-60"
        >
          <Trash2 className="h-4 w-4" aria-hidden="true" />
          Delete account…
        </button>
      </div>

      {open && preflight ? <DeleteAccountDialog preflight={preflight} onClose={() => setOpen(false)} /> : null}
    </section>
  );
}

export function DeleteAccountDialog({
  preflight,
  onClose,
}: {
  preflight: AccountDeletionPreflight;
  onClose: () => void;
}) {
  const baseId = useId();
  const [typedEmail, setTypedEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [useRecovery, setUseRecovery] = useState(false);
  const [recoveryCode, setRecoveryCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  const hasTotp = preflight.secondFactors.includes('totp');
  const hasPasskey = preflight.secondFactors.includes('webauthn');
  const needsFactor = preflight.secondFactors.length > 0 || !preflight.password;
  // Without a password the passkey is the whole re-auth: no code alternative.
  const passkeyOnly = !preflight.password;
  const canUsePasskey = hasPasskey && passkeysSupported();
  const emailOk = typedEmail.trim().toLowerCase() === preflight.email.trim().toLowerCase();

  const mutation = useMutation({
    mutationFn: async (factor: 'code' | 'recovery' | 'passkey' | 'none') => {
      const body: Record<string, unknown> = { confirmEmail: typedEmail };
      if (preflight.password) body.password = password;
      if (factor === 'code') body.code = code;
      if (factor === 'recovery') body.recoveryCode = recoveryCode;
      if (factor === 'passkey') body.passkey = await passkeyAssertion();
      const res = await fetch(url('/api/v1/me/delete'), {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify(body),
      });
      if (!res.ok) throw new Error(await errorMessage(res, 'Could not delete the account.'));
    },
    onSuccess: () => {
      setError(null);
      setDone(true);
      // Every session was revoked server-side: drop the local token and go to login.
      setTimeout(() => handleUnauthorized(), 1500);
    },
    onError: (err: Error) => setError(err.message),
  });

  const passwordOk = !preflight.password || password.length > 0;
  const codeFactorReady = useRecovery ? recoveryCode.trim().length > 0 : code.trim().length >= 6;
  const canSubmitCode = emailOk && passwordOk && !mutation.isPending && !done
    && (!needsFactor || (!passkeyOnly && (hasTotp || useRecovery) && codeFactorReady));
  const canSubmitPasskey = emailOk && passwordOk && !mutation.isPending && !done && canUsePasskey;

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!canSubmitCode) return;
    mutation.mutate(!needsFactor ? 'none' : useRecovery ? 'recovery' : 'code');
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={onClose}>
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={`${baseId}-title`}
        className="w-full max-w-md space-y-4 rounded-xl border border-destructive/50 bg-background p-6 shadow-lg"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 id={`${baseId}-title`} className="flex items-center gap-2 text-lg font-semibold text-destructive">
          <Trash2 className="h-5 w-5" aria-hidden="true" />
          Delete your account?
        </h2>
        {done ? (
          <p role="status" className="text-sm text-emerald-700">
            Your account was deleted. Signing you out…
          </p>
        ) : (
          <form className="space-y-3" onSubmit={onSubmit}>
            <p className="text-sm text-muted-foreground">
              This cannot be undone from the Studio. Type <span className="font-mono text-foreground">{preflight.email}</span> to confirm.
            </p>
            <div className="space-y-1">
              <label htmlFor={`${baseId}-email`} className="block text-sm font-medium">Account email</label>
              <input
                id={`${baseId}-email`}
                type="email"
                autoComplete="off"
                value={typedEmail}
                onChange={(e) => setTypedEmail(e.target.value)}
                className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
              />
            </div>
            {preflight.password ? (
              <div className="space-y-1">
                <label htmlFor={`${baseId}-password`} className="block text-sm font-medium">Current password</label>
                <input
                  id={`${baseId}-password`}
                  type="password"
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                />
              </div>
            ) : null}
            {needsFactor && !passkeyOnly && (hasTotp || useRecovery) ? (
              useRecovery ? (
                <div className="space-y-1">
                  <label htmlFor={`${baseId}-recovery`} className="block text-sm font-medium">Recovery code</label>
                  <input
                    id={`${baseId}-recovery`}
                    type="text"
                    autoComplete="off"
                    value={recoveryCode}
                    onChange={(e) => setRecoveryCode(e.target.value)}
                    className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                  />
                </div>
              ) : (
                <div className="space-y-1">
                  <label htmlFor={`${baseId}-code`} className="block text-sm font-medium">Authenticator code</label>
                  <input
                    id={`${baseId}-code`}
                    type="text"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    maxLength={8}
                    value={code}
                    onChange={(e) => setCode(e.target.value)}
                    className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                  />
                </div>
              )
            ) : null}
            {needsFactor && !passkeyOnly && preflight.recoveryCodes ? (
              <button
                type="button"
                className="text-sm text-primary underline-offset-2 hover:underline"
                onClick={() => setUseRecovery((v) => !v)}
              >
                {useRecovery
                  ? hasTotp ? 'Use an authenticator code instead' : 'Use a passkey instead'
                  : 'Use a recovery code instead'}
              </button>
            ) : null}
            {hasPasskey && !canUsePasskey ? (
              <p className="text-xs text-muted-foreground">
                Passkeys are not available in this browser{passkeyOnly ? '' : '; use a code instead'}.
              </p>
            ) : null}
            {error ? <p role="alert" className="text-sm text-red-600">{error}</p> : null}
            <div className="flex flex-wrap justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={onClose}
                disabled={mutation.isPending}
                className="rounded-md border border-border px-4 py-2 text-sm"
              >
                Cancel
              </button>
              {canUsePasskey && !useRecovery ? (
                <button
                  type="button"
                  disabled={!canSubmitPasskey}
                  onClick={() => mutation.mutate('passkey')}
                  className="inline-flex items-center gap-2 rounded-md border border-destructive px-4 py-2 text-sm text-destructive disabled:opacity-60"
                >
                  <Fingerprint className="h-4 w-4" aria-hidden="true" />
                  Confirm with passkey and delete
                </button>
              ) : null}
              {!passkeyOnly && (!needsFactor || hasTotp || useRecovery) ? (
                <button
                  type="submit"
                  disabled={!canSubmitCode}
                  className="inline-flex items-center gap-2 rounded-md border border-destructive bg-destructive px-4 py-2 text-sm font-medium text-destructive-foreground disabled:opacity-60"
                >
                  {mutation.isPending ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Trash2 className="h-4 w-4" aria-hidden="true" />}
                  Delete my account
                </button>
              ) : null}
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
