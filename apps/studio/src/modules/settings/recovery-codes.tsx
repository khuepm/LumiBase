import { useMutation } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { Loader2 } from 'lucide-react';
import { useSecurityT } from './security-i18n';

/** The message a screen reader hears, and everyone sees, while a step runs. */
export function WaitNotice({ active, text }: { active: boolean; text: string }) {
  // The live region stays mounted: one inserted together with its text is not
  // announced reliably.
  return (
    <p role="status" aria-live="polite" className="text-sm text-muted-foreground empty:hidden">
      {active ? text : ''}
    </p>
  );
}

/** One-time recovery codes, on screen until the user says they are saved. */
export function RecoveryCodesPanel({ codes, title, onSaved }: { codes: string[]; title?: string; onSaved: () => void }) {
  const t = useSecurityT();
  const titleId = useId();
  const ref = useRef<HTMLDivElement>(null);
  // The form that had focus is gone: move on to the codes, and announce them.
  useEffect(() => ref.current?.focus(), []);
  return (
    <div
      ref={ref}
      role="group"
      aria-labelledby={titleId}
      tabIndex={-1}
      className="space-y-2 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm dark:border-amber-800 dark:bg-amber-950/30"
    >
      <p id={titleId} className="font-medium">{title ?? t('codes.title')}</p>
      <ul className="font-mono text-xs space-y-1">
        {codes.map((c) => (
          <li key={c}>{c}</li>
        ))}
      </ul>
      <button
        type="button"
        onClick={onSaved}
        className="rounded-md border border-amber-400 px-3 py-1 text-xs font-medium dark:border-amber-700"
      >
        {t('codes.saved')}
      </button>
    </div>
  );
}

/**
 * Shown when 2FA is on but its recovery codes may never have been seen
 * (#1191): offers a new set. TOTP asks for the password and an unused code;
 * a passkey session already proves the factor, so the password is enough.
 */
export function MissingRecoveryCodes({ factor, regenerate, onPendingChange, onCodes, onDismiss }: {
  factor: 'totp' | 'passkey';
  regenerate: (input: { password: string; code: string }) => Promise<string[]>;
  onPendingChange: (pending: boolean) => void;
  onCodes: (codes: string[]) => void;
  onDismiss: () => void;
}) {
  const t = useSecurityT();
  const id = useId();
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const submitting = useRef(false);
  const needsCode = factor === 'totp';
  const ready = password.length > 0 && (!needsCode || code.trim().length >= 6);
  const mutation = useMutation({
    mutationFn: () => regenerate({ password, code: code.trim() }),
    onSuccess: onCodes,
    onSettled: () => {
      submitting.current = false;
    },
  });
  const pending = mutation.isPending;
  useEffect(() => {
    onPendingChange(pending);
    return () => onPendingChange(false);
  }, [pending, onPendingChange]);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (submitting.current || !ready) return;
    submitting.current = true;
    mutation.mutate();
  };

  return (
    <form
      onSubmit={submit}
      aria-labelledby={`${id}-title`}
      aria-busy={pending}
      className="space-y-3 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm dark:border-amber-800 dark:bg-amber-950/30"
    >
      <p id={`${id}-title`} className="font-medium">{t('missing.title')}</p>
      <p>{t(needsCode ? 'missing.body' : 'missing.passkeyBody')}</p>
      <label htmlFor={`${id}-password`} className="block font-medium">{t('missing.password')}</label>
      <input
        id={`${id}-password`}
        type="password"
        autoComplete="current-password"
        value={password}
        disabled={pending}
        onChange={(e) => setPassword(e.target.value)}
        className="block w-full rounded-md border border-border bg-background px-3 py-2 disabled:opacity-60"
      />
      {needsCode ? (<>
      <label htmlFor={`${id}-code`} className="block font-medium">{t('missing.code')}</label>
      <input
        id={`${id}-code`}
        inputMode="numeric"
        autoComplete="one-time-code"
        maxLength={8}
        aria-describedby={`${id}-hint`}
        value={code}
        disabled={pending}
        onChange={(e) => setCode(e.target.value)}
        className="block w-full rounded-md border border-border bg-background px-3 py-2 disabled:opacity-60"
      />
      <p id={`${id}-hint`} className="text-xs">{t('missing.codeHint')}</p>
      </>) : null}
      {mutation.isError ? <p role="alert" className="text-red-600">{mutation.error.message}</p> : null}
      <WaitNotice active={pending} text={t('wait.regenerate')} />
      <div className="flex flex-wrap gap-2">
        <button
          type="submit"
          disabled={pending || !ready}
          className="inline-flex items-center gap-2 rounded-md bg-primary px-4 py-2 font-medium text-primary-foreground disabled:opacity-60"
        >
          {pending ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : null}
          {pending ? t('missing.creating') : t('missing.create')}
        </button>
        <button type="button" disabled={pending} onClick={onDismiss} className="px-2 py-2 underline-offset-2 hover:underline disabled:opacity-60">
          {t('missing.haveCodes')}
        </button>
      </div>
    </form>
  );
}
