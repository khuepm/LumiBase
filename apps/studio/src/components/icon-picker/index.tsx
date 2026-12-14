import { X } from 'lucide-react';
import { lazy, Suspense, useEffect, useId, useRef, useState } from 'react';

// The icon catalogue (`lucide-react/dynamic`) is large; keep it out of any page
// chunk that renders this picker and fetch it only once the picker needs it.
const IconPickerPanel = lazy(() => import('./panel'));
const IconValue = lazy(() => import('./icons').then((m) => ({ default: m.IconValue })));

/**
 * Visual picker for a lucide icon name. The value stays the kebab-case name
 * string (`newspaper`), so it is a drop-in for a plain text input; a name
 * lucide does not know is kept and shown as "unknown icon".
 */
export function IconPicker({
  value,
  onChange,
  id,
  'aria-labelledby': labelledBy,
  placeholder = 'Choose an icon',
  disabled,
}: {
  value: string;
  onChange: (name: string) => void;
  id?: string;
  'aria-labelledby'?: string;
  placeholder?: string;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelId = useId();

  const close = (refocus = true) => {
    setOpen(false);
    if (refocus) triggerRef.current?.focus();
  };

  // Close on a click outside the picker.
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [open]);

  return (
    <div ref={rootRef} className="relative">
      <div className="flex items-center gap-2">
        <button
          ref={triggerRef}
          id={id}
          type="button"
          disabled={disabled}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-controls={open ? panelId : undefined}
          aria-labelledby={labelledBy}
          onClick={() => (open ? close() : setOpen(true))}
          className="flex w-full min-w-0 items-center gap-2 rounded-md border bg-background px-3 py-2 text-start text-sm disabled:opacity-50"
        >
          {value ? (
            <Suspense
              fallback={
                <>
                  <span className="h-4 w-4 shrink-0 rounded-sm bg-muted" />
                  <span className="truncate">{value}</span>
                </>
              }
            >
              <IconValue name={value} />
            </Suspense>
          ) : (
            <span className="text-muted-foreground">{placeholder}</span>
          )}
        </button>
        {value && !disabled && (
          <button
            type="button"
            aria-label="Clear icon"
            onClick={() => onChange('')}
            className="shrink-0 rounded-md border p-2 text-muted-foreground hover:bg-muted"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        )}
      </div>

      {open && (
        <Suspense
          fallback={
            <div className="absolute start-0 z-20 mt-1 w-[min(22rem,calc(100vw-2rem))] rounded-md border bg-background p-4 text-sm text-muted-foreground shadow-lg">
              Loading icons…
            </div>
          }
        >
          <IconPickerPanel
            id={panelId}
            value={value}
            onSelect={(name) => {
              onChange(name);
              close();
            }}
            onClose={close}
          />
        </Suspense>
      )}
    </div>
  );
}
