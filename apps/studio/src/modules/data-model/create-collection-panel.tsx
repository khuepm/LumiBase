import type { CollectionResource } from '@lumibase/sdk';
import { X } from 'lucide-react';
import { useEffect, useId, useRef } from 'react';
import { CollectionWizard } from './wizard';

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * The create-collection wizard as a side panel, for a screen that cannot
 * continue without a collection. It may open above another dialog: it keeps
 * focus inside, and Escape or a backdrop click closes the panel only. The host
 * marks whatever is underneath `inert` and restores focus after it closes.
 */
export function CreateCollectionPanel({
  reason,
  closeLabel,
  onCreated,
  onClose,
}: {
  /** One line saying why a collection is needed here. */
  reason: string;
  closeLabel: string;
  onCreated: (collection: CollectionResource) => void;
  onClose: () => void;
}) {
  const headingId = useId();
  const reasonId = useId();
  const panelRef = useRef<HTMLDivElement>(null);

  // On `document`, because focus falls back to <body> when the focused control
  // is disabled or removed between wizard steps.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const panel = panelRef.current;
      if (!panel || event.defaultPrevented || event.isComposing) return;
      const active = document.activeElement;
      const inPanel = panel.contains(active);
      // Focus in a layer opened above the panel (command palette): not ours.
      if (!inPanel && active && active !== document.body) return;

      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key !== 'Tab') return;
      const items = panel.querySelectorAll<HTMLElement>(FOCUSABLE);
      const first = items[0];
      const last = items[items.length - 1];
      if (!first || !last) return;
      if (!inPanel || active === (event.shiftKey ? first : last) || active === panel) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  return (
    <div
      className="fixed inset-0 z-[60] flex justify-end bg-black/35"
      onMouseDown={(event) => {
        if (event.target !== event.currentTarget) return;
        // Without this the browser moves focus to <body> after the host has
        // already restored it.
        event.preventDefault();
        onClose();
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={headingId}
        aria-describedby={reasonId}
        tabIndex={-1}
        className="h-full w-full max-w-lg overflow-y-auto border-s bg-background p-4 shadow-xl outline-none sm:p-6"
      >
        <div className="mb-4 flex items-start justify-between gap-3">
          <p id={reasonId} className="text-sm text-muted-foreground">
            {reason}
          </p>
          <button
            type="button"
            onClick={onClose}
            aria-label={closeLabel}
            className="shrink-0 rounded-md border p-1 hover:bg-muted"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <CollectionWizard
          headingLevel="h2"
          headingId={headingId}
          onCreated={onCreated}
          onCancel={onClose}
        />
      </div>
    </div>
  );
}
