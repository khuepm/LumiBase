import { CheckCircle2, LogIn, UserPlus } from 'lucide-react';
import { useState, type FormEvent } from 'react';

import { getActiveSite, setActiveSite } from '@/lib/api';
import { getApiBaseUrl } from '@/lib/api-base';
import { inviteTokenSite } from './invite-site';
import { JoinSiteView } from './join-site-view';

/**
 * Public "Accept invitation" page (`/accept-invite?token=…`).
 *
 * An invite creates the teammate as `invited` with no password, so they could
 * never sign in. The invite email links here; the page sets the first password
 * through `POST /api/v1/auth/accept-invite`, which activates the account, then
 * sends the invitee to the login screen (the response carries the admin path).
 *
 * `mode=join` is the consent link an existing account gets when a site invites
 * it ({@link JoinSiteView}): no password, just a confirmation.
 */

const INPUT_CLASS =
  'block w-full rounded-md border border-border bg-background px-3 py-2 text-sm outline-none transition focus:border-primary focus:ring-2 focus:ring-primary/30';

type Status = 'idle' | 'submitting' | 'accepted';

interface AcceptInviteError {
  code?: string;
  message?: string;
}

function readToken(): string {
  if (typeof window === 'undefined') return '';
  return new URLSearchParams(window.location.search).get('token') ?? '';
}

function readMode(): string | null {
  if (typeof window === 'undefined') return null;
  return new URLSearchParams(window.location.search).get('mode');
}

function errorMessage(body: unknown): string {
  const errors = (body as { errors?: AcceptInviteError[] } | null)?.errors;
  const first = Array.isArray(errors) ? errors[0] : undefined;
  // Password-policy failures (#733) carry a readable `message` naming the rules.
  return first?.message ?? 'Could not accept the invitation. Try again.';
}

export function AcceptInvitePage() {
  const [token] = useState(readToken);
  const [mode] = useState(readMode);
  if (token && mode === 'join') {
    return (
      <main className="flex min-h-screen items-center justify-center bg-muted/30 px-4 py-12">
        <section className="w-full max-w-sm rounded-md border border-border bg-background p-6 shadow-sm">
          <JoinSiteView token={token} />
        </section>
      </main>
    );
  }
  return <SetPasswordView token={token} />;
}

function SetPasswordView({ token }: { token: string }) {
  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [status, setStatus] = useState<Status>('idle');
  const [message, setMessage] = useState<string | null>(null);
  const [loginHref, setLoginHref] = useState('/');

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (password !== confirm) {
      setMessage('The passwords do not match.');
      return;
    }
    setStatus('submitting');
    setMessage(null);
    const site = inviteTokenSite(token) ?? getActiveSite();
    try {
      const response = await fetch(`${getApiBaseUrl()}/api/v1/auth/accept-invite`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'X-Lumi-Site': site },
        body: JSON.stringify({
          token,
          password,
          ...(firstName.trim() ? { firstName: firstName.trim() } : {}),
          ...(lastName.trim() ? { lastName: lastName.trim() } : {}),
        }),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        setStatus('idle');
        setMessage(errorMessage(body));
        return;
      }
      const adminPath = (body as { data?: { adminPath?: string | null } } | null)?.data?.adminPath;
      setLoginHref(adminPath ? `${adminPath}/login` : '/');
      // The server accepted the token, so its site is where they sign in.
      setActiveSite(site);
      setStatus('accepted');
    } catch {
      setStatus('idle');
      setMessage('Could not reach the server. Check your connection and try again.');
    }
  }

  return (
    <main className="flex min-h-screen items-center justify-center bg-muted/30 px-4 py-12">
      <section className="w-full max-w-sm rounded-md border border-border bg-background p-6 shadow-sm">
        <header className="mb-6 space-y-1">
          <h1 className="text-lg font-semibold tracking-tight">Accept invitation</h1>
          <p className="text-sm text-muted-foreground">Set a password to activate your account.</p>
        </header>

        {!token ? (
          <p role="alert" className="text-sm text-red-600">
            This invitation link is incomplete. Open the link from your invitation email again.
          </p>
        ) : status === 'accepted' ? (
          <div className="space-y-4" aria-live="polite">
            <p className="flex items-start gap-2 text-sm">
              <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" aria-hidden="true" />
              Your account is active. Sign in with your email and the password you just set.
            </p>
            <a
              href={loginHref}
              className="inline-flex w-full items-center justify-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground shadow-sm transition hover:bg-primary/90"
            >
              <LogIn className="h-4 w-4" aria-hidden="true" />
              Go to sign in
            </a>
          </div>
        ) : (
          <form className="space-y-4" onSubmit={onSubmit}>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <label htmlFor="accept-invite-first-name" className="block text-sm font-medium">
                  First name
                </label>
                <input
                  id="accept-invite-first-name"
                  autoComplete="given-name"
                  value={firstName}
                  onChange={(e) => setFirstName(e.target.value)}
                  className={INPUT_CLASS}
                />
              </div>
              <div className="space-y-1">
                <label htmlFor="accept-invite-last-name" className="block text-sm font-medium">
                  Last name
                </label>
                <input
                  id="accept-invite-last-name"
                  autoComplete="family-name"
                  value={lastName}
                  onChange={(e) => setLastName(e.target.value)}
                  className={INPUT_CLASS}
                />
              </div>
            </div>

            <div className="space-y-1">
              <label htmlFor="accept-invite-password" className="block text-sm font-medium">
                Password
              </label>
              <input
                id="accept-invite-password"
                type="password"
                autoComplete="new-password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className={INPUT_CLASS}
              />
            </div>

            <div className="space-y-1">
              <label htmlFor="accept-invite-confirm" className="block text-sm font-medium">
                Confirm password
              </label>
              <input
                id="accept-invite-confirm"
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
              <UserPlus className="h-4 w-4" aria-hidden="true" />
              {status === 'submitting' ? 'Activating' : 'Activate account'}
            </button>
          </form>
        )}
      </section>
    </main>
  );
}
