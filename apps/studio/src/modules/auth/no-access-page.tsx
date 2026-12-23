import { ShieldOff } from 'lucide-react';
import { useState } from 'react';
import { getAdminBase } from '@/lib/admin-base';
import { logout } from '@/lib/api';

/**
 * "No access to Studio" (`/no-access`, QA 2026-12-19 AZ-03).
 *
 * Sign-in is shared with the API, so an account whose policies do not grant
 * `appAccess` still gets a session; every Studio request then answers
 * `403 APP_ACCESS_DENIED`. The API client sends the user here instead of
 * leaving the shell with an error on every panel.
 */
export function NoAccessPage() {
  const [signingOut, setSigningOut] = useState(false);

  async function signOut() {
    setSigningOut(true);
    const adminBase = getAdminBase(window.location.pathname);
    try {
      await logout();
    } finally {
      window.location.assign(adminBase ? `${adminBase}/login` : '/');
    }
  }

  return (
    <main className="flex min-h-screen items-center justify-center bg-muted/30 px-4 py-12">
      <section
        aria-labelledby="no-access-title"
        className="w-full max-w-sm rounded-md border border-border bg-background p-6 shadow-sm"
      >
        <header className="mb-4 space-y-2">
          <ShieldOff className="h-5 w-5 text-muted-foreground" aria-hidden="true" />
          <h1 id="no-access-title" className="text-lg font-semibold tracking-tight">
            No access to Studio
          </h1>
        </header>
        <p className="text-sm text-muted-foreground">
          You are signed in, but none of your policies allows this account to use Studio. Your account can still
          use the API and any app your team gives you.
        </p>
        <p className="mt-3 text-sm text-muted-foreground">
          Ask a site administrator to give one of your roles a policy with Studio access, or sign in with another
          account.
        </p>
        <button
          type="button"
          onClick={() => void signOut()}
          disabled={signingOut}
          className="mt-6 inline-flex w-full items-center justify-center rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground transition hover:bg-primary/90 disabled:opacity-60"
        >
          {signingOut ? 'Signing out…' : 'Sign out'}
        </button>
      </section>
    </main>
  );
}
