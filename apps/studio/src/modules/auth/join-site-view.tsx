import { CheckCircle2, LogIn, UserPlus } from 'lucide-react';
import { useEffect, useState } from 'react';

import { getActiveSite } from '@/lib/api';
import { getApiBaseUrl } from '@/lib/api-base';
import { inviteTokenSite } from './invite-site';

/**
 * Consent view of the public "Accept invitation" page
 * (`/accept-invite?mode=join&token=…`).
 *
 * A site that invites an existing account no longer adds it straight away:
 * the owner gets a link here, sees which site asked, and joins only by
 * confirming. Both steps go through `POST /api/v1/auth/site-invite`
 * (`preview`, then `accept`). Nothing happens on page load beyond the
 * preview, so a mail scanner that opens the link joins nobody.
 */

type Phase = 'loading' | 'ready' | 'submitting' | 'joined' | 'invalid';

interface Preview {
  siteName: string | null;
  email: string;
}

function errorMessage(body: unknown, fallback: string): string {
  const errors = (body as { errors?: Array<{ message?: string }> } | null)?.errors;
  const first = Array.isArray(errors) ? errors[0] : undefined;
  return first?.message ?? fallback;
}

async function call(token: string, action: 'preview' | 'accept'): Promise<{ ok: boolean; body: unknown }> {
  const response = await fetch(`${getApiBaseUrl()}/api/v1/auth/site-invite`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Lumi-Site': inviteTokenSite(token) ?? getActiveSite() },
    body: JSON.stringify({ token, action }),
  });
  return { ok: response.ok, body: await response.json().catch(() => null) };
}

export function JoinSiteView({ token }: { token: string }) {
  const [phase, setPhase] = useState<Phase>('loading');
  const [preview, setPreview] = useState<Preview | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [loginHref, setLoginHref] = useState('/');

  useEffect(() => {
    let cancelled = false;
    call(token, 'preview')
      .then(({ ok, body }) => {
        if (cancelled) return;
        if (!ok) {
          setMessage(errorMessage(body, 'This invitation link is invalid or expired.'));
          setPhase('invalid');
          return;
        }
        setPreview((body as { data: Preview }).data);
        setPhase('ready');
      })
      .catch(() => {
        if (cancelled) return;
        setMessage('Could not reach the server. Check your connection and reload the page.');
        setPhase('invalid');
      });
    return () => {
      cancelled = true;
    };
  }, [token]);

  async function onAccept() {
    setPhase('submitting');
    setMessage(null);
    try {
      const { ok, body } = await call(token, 'accept');
      if (!ok) {
        setPhase('ready');
        setMessage(errorMessage(body, 'Could not accept the invitation. Try again.'));
        return;
      }
      const adminPath = (body as { data?: { adminPath?: string | null } } | null)?.data?.adminPath;
      setLoginHref(adminPath ? `${adminPath}/login` : '/');
      setPhase('joined');
    } catch {
      setPhase('ready');
      setMessage('Could not reach the server. Check your connection and try again.');
    }
  }

  const siteName = preview?.siteName ?? 'this site';

  return (
    <>
      <header className="mb-6 space-y-1">
        <h1 className="text-lg font-semibold tracking-tight">Join a site</h1>
        <p className="text-sm text-muted-foreground">You will only be added if you accept.</p>
      </header>

      {phase === 'loading' ? (
        <p className="text-sm text-muted-foreground" aria-live="polite">
          Checking the invitation…
        </p>
      ) : phase === 'invalid' ? (
        <p role="alert" className="text-sm text-red-600">
          {message}
        </p>
      ) : phase === 'joined' ? (
        <div className="space-y-4" aria-live="polite">
          <p className="flex items-start gap-2 text-sm">
            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" aria-hidden="true" />
            You joined {siteName}. Sign in with your existing account.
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
        <div className="space-y-4">
          <p className="text-sm">
            <strong>{siteName}</strong> invited <strong>{preview?.email}</strong> to join as a teammate. Its
            administrators will see your name and email address.
          </p>
          <p className="text-sm text-muted-foreground">If you don&apos;t recognise this site, close this page.</p>
          {message ? (
            <p role="alert" className="text-sm text-red-600">
              {message}
            </p>
          ) : null}
          <button
            type="button"
            onClick={onAccept}
            disabled={phase === 'submitting'}
            className="inline-flex w-full items-center justify-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground shadow-sm transition hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-60"
          >
            <UserPlus className="h-4 w-4" aria-hidden="true" />
            {phase === 'submitting' ? 'Joining' : `Join ${siteName}`}
          </button>
        </div>
      )}
    </>
  );
}
