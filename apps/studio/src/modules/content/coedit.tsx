import { createContext, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { formatCoEditDocKey } from '@lumibase/contracts/coedit';
import { getActiveSite, getActiveToken } from '@/lib/api';
import { coEditTransport } from '@/lib/coedit/api';
import type { CoEditProvider, CoEditStatus } from '@/lib/coedit/provider';

type CoEditRuntime = typeof import('@/lib/coedit/runtime');

/**
 * Field co-editing in the item editor (#854 CE5).
 *
 * `useCoEditController` belongs to the editor of one saved item. It asks the CMS whether
 * the site co-edits (`GET /api/v1/coedit/state` answers 404 when it does not)
 * and, if so, gives each rich-text field its own `CoEditProvider`: the field
 * then edits a shared document, saved continuously, instead of the form
 * draft. Every other field keeps the normal save with `If-Match` and the #685
 * conflict handling — and so does a rich-text field the CMS will not co-edit
 * (`NOT_COEDITABLE`: its stored value is over the co-editing structure
 * limits): that field leaves `fields` and the form saves it as before.
 */

export interface CoEditController {
  revive?(): void;
  destroy?(): void;
  /** `undefined` while probing; then whether the site co-edits rich text. */
  readonly enabled: boolean | undefined;
  /** Field names edited through a shared document. */
  readonly fields: ReadonlySet<string>;
  /** Rich-text fields the CMS declined to co-edit (edited with the normal save). */
  readonly notCoEditable?: ReadonlySet<string>;
  provider(field: string): CoEditProvider | null;
  /** Store every co-edited field in the item now (the Save button). */
  checkpointAll(): Promise<void>;
}

const CoEditContext = createContext<CoEditController | null>(null);

const PALETTE = ['#2563eb', '#db2777', '#16a34a', '#ea580c', '#7c3aed', '#0891b2', '#b45309', '#dc2626'];

/** `errors[0].code` of a rejected API call, if any. */
function errorCodeOf(err: unknown): string | undefined {
  return (err as { body?: { errors?: Array<{ code?: string }> } } | null)?.body?.errors?.[0]?.code;
}

/** Name and colour shown on this editor's cursor, from the session token. */
export function coEditUser(token = getActiveToken()): { name: string; color: string } {
  let claims: Record<string, unknown> = {};
  try {
    const part = token.split('.')[1] ?? '';
    claims = JSON.parse(atob(part.replace(/-/g, '+').replace(/_/g, '/'))) as Record<string, unknown>;
  } catch {
    /* opaque or dev token */
  }
  const id = String(claims.userId ?? claims.sub ?? claims.email ?? 'editor');
  const name = String(claims.name ?? claims.email ?? 'Editor');
  let hash = 0;
  for (const ch of id) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return { name, color: PALETTE[hash % PALETTE.length]! };
}

/**
 * The co-editing controller of one item editor. Owned by the editor (its
 * Save button checkpoints), handed to fields through {@link CoEditBoundary}.
 */
export function useCoEditController({
  collection,
  itemId,
  richTextFields,
  disabled,
}: {
  collection: string;
  itemId: string;
  /** Rich-text fields the user may edit on this item. */
  richTextFields: readonly string[];
  disabled?: boolean;
}): CoEditController {
  const [enabled, setEnabled] = useState<boolean | undefined>(undefined);
  const [runtime, setRuntime] = useState<CoEditRuntime | null>(null);
  // Fields the CMS declined (`NOT_COEDITABLE`). A ref plus a render tick: the
  // controller (and the providers of the other fields) must survive it.
  const declined = useRef(new Set<string>());
  const [, setDeclinedTick] = useState(0);
  const fieldsKey = richTextFields.join(',');
  const probe = !disabled && itemId !== 'new' ? richTextFields[0] : undefined;

  useEffect(() => {
    if (!probe) {
      setEnabled(false);
      return;
    }
    let live = true;
    setEnabled(undefined);
    declined.current = new Set();
    coEditTransport
      .getState(formatCoEditDocKey({ collection, itemId, field: probe, version: null, locale: null }))
      .catch((err: unknown) => {
        // The site co-edits, only not this field: the others still do.
        if (errorCodeOf(err) !== 'NOT_COEDITABLE') throw err;
        declined.current.add(probe);
      })
      .then(() => import('@/lib/coedit/runtime'))
      .then((mod) => {
        if (!live) return;
        setRuntime(mod);
        setEnabled(true);
      })
      .catch(() => live && setEnabled(false));
    return () => {
      live = false;
    };
  }, [collection, itemId, probe]);

  const controller = useMemo(() => {
    const providers = new Map<string, CoEditProvider>();
    const fields = new Set(enabled && runtime ? fieldsKey.split(',').filter((f) => f && !declined.current.has(f)) : []);
    // Resolved on first use: nothing touches the site or token unless a field co-edits.
    let socket: ReturnType<CoEditRuntime['coEditSocket']> | null = null;
    let teardown: ReturnType<typeof setTimeout> | null = null;
    let retained = false;
    const value: CoEditController & { destroy(): void; revive(): void } = {
      enabled,
      fields,
      notCoEditable: declined.current,
      provider(field) {
        if (!fields.has(field) || !runtime) return null;
        let provider = providers.get(field);
        if (!provider) {
          socket ??= runtime.coEditSocket(getActiveSite());
          if (!retained) {
            socket.retain();
            retained = true;
          }
          provider = new runtime.CoEditProvider({
            doc: formatCoEditDocKey({ collection, itemId, field, version: null, locale: null }),
            transport: coEditTransport,
            channel: socket,
            user: coEditUser(),
            onNotCoEditable: () => {
              // Back to the normal save for this field; its text is in the form already.
              declined.current.add(field);
              fields.delete(field);
              const gone = providers.get(field);
              providers.delete(field);
              void gone?.destroy();
              setDeclinedTick((n) => n + 1);
            },
          });
          providers.set(field, provider);
        }
        return provider;
      },
      async checkpointAll() {
        await Promise.all([...providers.values()].map((p) => p.checkpoint()));
      },
      revive() {
        if (teardown) clearTimeout(teardown);
        teardown = null;
      },
      // Deferred, so a StrictMode remount (cleanup then mount) keeps the providers.
      destroy() {
        teardown = setTimeout(() => {
          const all = [...providers.values()];
          providers.clear();
          if (!retained) return;
          retained = false;
          void Promise.allSettled(all.map((p) => p.destroy())).then(() => socket?.release());
        }, 0);
      },
    };
    return value;
  }, [collection, itemId, enabled, runtime, fieldsKey]);

  useEffect(() => {
    controller.revive();
    return () => controller.destroy();
  }, [controller]);

  return controller;
}

/** Hands an item editor's controller to its fields. */
export function CoEditBoundary({ controller, children }: { controller: CoEditController; children: ReactNode }) {
  return <CoEditContext.Provider value={controller}>{children}</CoEditContext.Provider>;
}

/** The item editor's co-editing controller, or `null` outside a scope. */
export function useCoEdit(): CoEditController | null {
  return useContext(CoEditContext);
}

/** The shared document of `field`, when it is co-edited. */
export function useCoEditField(field: string): CoEditProvider | null {
  const controller = useCoEdit();
  return controller?.provider(field) ?? null;
}

/** Re-render on the provider's status, generation or stale-text changes. */
export function useCoEditSnapshot(provider: CoEditProvider) {
  const snapshot = useSyncExternalStore(
    (listener) => provider.on(listener),
    () => `${provider.status}:${provider.epoch}:${provider.staleTexts.length}:${provider.blockedReason ?? ''}`,
  );
  const [status, epoch] = snapshot.split(':') as [CoEditStatus, string];
  return { status, epoch: Number(epoch), stale: provider.stale };
}

const STATUS_TEXT: Record<CoEditStatus, string> = {
  connecting: 'Connecting…',
  synced: 'Saved · editing together',
  saving: 'Saving…',
  offline: 'Offline — your changes are kept and will sync',
  throttled: 'Saving paused — too many edits at once; your changes are kept and sent shortly',
  stale: 'Replaced elsewhere',
  locked: 'Paused — decide on your unsaved versions above before typing again',
  blocked: 'Not saved — the item refuses these edits',
  unsupported: 'This field is too large to edit together; it is saved with the item instead',
  error: 'Not saved — co-editing stopped for this field',
};

/** One-line connection state under a co-edited field. */
export function CoEditStatusLine({ status }: { status: CoEditStatus }) {
  return (
    <p role="status" aria-live="polite" data-testid="coedit-status" className={`text-xs ${status === 'error' || status === 'offline' || status === 'blocked' || status === 'throttled' || status === 'locked' ? 'text-amber-700' : 'text-muted-foreground'}`}>
      {STATUS_TEXT[status]}
    </p>
  );
}

/**
 * The CMS cannot store this field in the item, so it refuses further edits
 * (#854 hardening). Edits stay in the editor and are retried; fixing what the
 * item refuses unblocks it, or the document is reset to the last saved value.
 */
export function CoEditBlockedNotice({ provider }: { provider: CoEditProvider }) {
  const [resetting, setResetting] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  return (
    <div role="alert" data-testid="coedit-blocked" className="space-y-2 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
      <p>
        Not saved to the item: {provider.blockedReason ?? 'the item refuses these edits.'} Your changes are kept in the shared
        document; fix the content and they are saved, or discard what was not saved yet.
      </p>
      {failed && <p>{failed}</p>}
      <button
        type="button"
        className="rounded border px-2 py-1"
        disabled={resetting}
        onClick={() => {
          setResetting(true);
          setFailed(null);
          provider
            .resetDocument()
            .catch(() => setFailed('Only a document that can no longer be saved can be reset (or ask an admin).'))
            .finally(() => setResetting(false));
        }}
      >
        Discard unsaved changes for everyone
      </button>
    </div>
  );
}
