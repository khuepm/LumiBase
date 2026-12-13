import { useBlocker } from '@tanstack/react-router';
import { useEffect, useId, useRef } from 'react';
import { AlertTriangle } from 'lucide-react';

/**
 * Ask before leaving the page while `active` (#1191): in-app navigation opens
 * this dialog, and closing or reloading the tab shows the browser's own
 * prompt. Escape and a click outside the dialog both mean "stay".
 */
export function LeaveGuard({ active, title, body, stay, leave }: {
  active: boolean;
  title: string;
  body: string;
  stay: string;
  leave: string;
}) {
  const id = useId();
  const stayRef = useRef<HTMLButtonElement>(null);
  const leaveRef = useRef<HTMLButtonElement>(null);
  const blocker = useBlocker({
    // Changing only the search or hash keeps this page mounted.
    shouldBlockFn: ({ current, next }) => active && current.pathname !== next.pathname,
    enableBeforeUnload: false,
    withResolver: true,
  });
  const blocked = blocker.status === 'blocked';
  const { reset } = blocker;

  // Own listener: the router installs its own only for browser history.
  useEffect(() => {
    if (!active) return undefined;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [active]);

  useEffect(() => {
    if (!blocked) return undefined;
    // Nothing left to lose (the request failed meanwhile): drop the question.
    if (!active) {
      reset?.();
      return undefined;
    }
    const previous = document.activeElement;
    stayRef.current?.focus();
    return () => {
      if (previous instanceof HTMLElement) previous.focus();
    };
  }, [blocked, active, reset]);

  if (!blocked || !active) return null;
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
      onClick={() => blocker.reset()}
    >
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={`${id}-title`}
        aria-describedby={`${id}-body`}
        className="w-full max-w-md space-y-4 rounded-xl border border-border bg-background p-6 shadow-lg"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.stopPropagation();
            blocker.reset();
          } else if (e.key === 'Tab') {
            // Two buttons: keep focus on them.
            e.preventDefault();
            (document.activeElement === stayRef.current ? leaveRef : stayRef).current?.focus();
          }
        }}
      >
        <h2 id={`${id}-title`} className="flex items-center gap-2 text-lg font-semibold">
          <AlertTriangle className="h-5 w-5 shrink-0 text-amber-600" aria-hidden="true" />
          {title}
        </h2>
        <p id={`${id}-body`} className="text-sm text-muted-foreground">{body}</p>
        <div className="flex flex-wrap justify-end gap-2">
          <button
            ref={leaveRef}
            type="button"
            onClick={() => blocker.proceed()}
            className="rounded-md border border-border px-4 py-2 text-sm"
          >
            {leave}
          </button>
          <button
            ref={stayRef}
            type="button"
            onClick={() => blocker.reset()}
            className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground"
          >
            {stay}
          </button>
        </div>
      </div>
    </div>
  );
}
