import { CheckCircle2, KeyRound } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { getApiBaseUrl } from '@/lib/api-base';

/**
 * Public "Reset password" page (`/reset-password?site=…&token=…`).
 *
 * An account that belongs to more than one site (or administers an
 * organization or the instance) never gets its reset link through a site's own
 * URL, which that site's admin controls. Its link opens this page instead, on
 * `LUMIBASE_PUBLIC_URL`. The token is bound to the site the reset was asked on,
 * so the page sends that site id back with it.
 */

const INPUT_CLASS =
  'block w-full rounded-md border border-border bg-background px-3 py-2 text-sm outline-none transition focus:border-primary focus:ring-2 focus:ring-primary/30';

type Status = 'idle' | 'submitting' | 'done';

function readLink(): { site: string; token: string } {
  const params = new URLSearchParams(typeof window === 'undefined' ? '' : window.location.search);
  return { site: params.get('site') ?? '', token: params.get('token') ?? '' };
}

function errorMessage(body: unknown): string {
  const errors = (body as { errors?: Array<{ message?: string }> } | null)?.errors;
  const first = Array.isArray(errors) ? errors[0] : undefined;
  // Password-policy failures (#733) carry a readable `message` naming the rules.
  return first?.message ?? 'Could not reset the password. Try again.';
}

export function ResetPasswordPage() {
  const [link] = useState(readLink);
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [status, setStatus] = useState<Status>('idle');
  const [message, setMessage] = useState<string | null>(null);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (password !== confirm) {
      setMessage('The passwords do not match.');
      return;
    }
    setStatus('submitting');
    setMessage(null);
    try {
      const response = await fetch(`${getApiBaseUrl()}/api/v1/auth/reset-password`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'X-Lumi-Site': link.site },
        body: JSON.stringify({ token: link.token, password, realm: 'studio' }),
      });
      if (!response.ok) {
        setStatus('idle');
        setMessage(errorMessage(await response.json().catch(() => null)));
        return;
      }
      setStatus('done');
    } catch {
      setStatus('idle');
      setMessage('Could not reach the server. Check your connection and try again.');
    }
  }

  return (
    <main className="flex min-h-screen items-center justify-center bg-muted/30 px-4 py-12">
      <section className="w-full max-w-sm rounded-md border border-border bg-background p-6 shadow-sm">
        <header className="mb-6 space-y-1">
          <h1 className="text-lg font-semibold tracking-tight">Reset password</h1>
          <p className="text-sm text-muted-foreground">The new password applies to every site you sign in to.</p>
        </header>

        {!link.token || !link.site ? (
          <p role="alert" className="text-sm text-red-600">
            This reset link is incomplete. Open the link from your email again.
          </p>
        ) : status === 'done' ? (
          <p className="flex items-start gap-2 text-sm" aria-live="polite">
            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" aria-hidden="true" />
            Your password is changed and you are signed out everywhere. Sign in again with the new password.
          </p>
        ) : (
          <form className="space-y-4" onSubmit={onSubmit}>
            <div className="space-y-1">
              <label htmlFor="reset-password-new" className="block text-sm font-medium">
                New password
              </label>
              <input
                id="reset-password-new"
                type="password"
                autoComplete="new-password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className={INPUT_CLASS}
              />
            </div>

            <div className="space-y-1">
              <label htmlFor="reset-password-confirm" className="block text-sm font-medium">
                Confirm password
              </label>
              <input
                id="reset-password-confirm"
                type="password"
                autoComplete="new-password"
                required
                value={confirm}
                onChange={(e) => setConfirm(e.target.value)}
                className={INPUT_CLASS}
              />
            </div>

            {message ? (
              <p role="alert" className="text-sm text-red-600">
                {message}
              </p>
            ) : null}

            <button
              type="submit"
              disabled={status === 'submitting'}
              className="inline-flex w-full items-center justify-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground shadow-sm transition hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-60"
            >
              <KeyRound className="h-4 w-4" aria-hidden="true" />
              {status === 'submitting' ? 'Saving' : 'Set new password'}
            </button>
          </form>
        )}
      </section>
    </main>
  );
}
