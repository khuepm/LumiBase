import type { PlanRequest } from './api';

/**
 * Install review rules (#908, BT08), kept pure so they are tested on their own.
 *
 * A preview is a plan for exactly one set of choices: template, revision,
 * target site, namespace and seed choice. Changing any of them makes the
 * preview stale: Install is disabled until a new plan is made, and the old
 * plan id is never submitted for the new choices.
 */

export interface InstallChoices {
  source: 'official' | 'site';
  /** Catalog site of a private template (the active site when it was chosen). */
  sourceSiteId: string | null;
  slug: string;
  version: string;
  /** Empty until the admin picks one: there is no default target site. */
  targetSiteId: string;
  prefix: string;
  /** Empty = schema only (the default). */
  seedPack: string;
}

export const EMPTY_CHOICES: InstallChoices = {
  source: 'official',
  sourceSiteId: null,
  slug: '',
  version: '',
  targetSiteId: '',
  prefix: '',
  seedPack: '',
};

/** Missing choices, in the order the form shows them; empty when a plan can be requested. */
export function missingChoices(choices: InstallChoices): Array<'template' | 'version' | 'targetSiteId'> {
  const missing: Array<'template' | 'version' | 'targetSiteId'> = [];
  if (!choices.slug) missing.push('template');
  if (!choices.version) missing.push('version');
  if (!choices.targetSiteId) missing.push('targetSiteId');
  return missing;
}

/** The plan request for these choices. Seed is opt-in: no pack means `seedMode: 'none'`. */
export function planRequest(choices: InstallChoices): PlanRequest {
  return {
    template: {
      source: choices.source,
      ...(choices.source === 'site' && choices.sourceSiteId ? { sourceSiteId: choices.sourceSiteId } : {}),
      slug: choices.slug,
      version: choices.version,
    },
    targetSiteId: choices.targetSiteId,
    ...(choices.prefix ? { namespace: { prefix: choices.prefix } } : {}),
    seedMode: choices.seedPack ? 'pack' : 'none',
    ...(choices.seedPack ? { seedPack: choices.seedPack } : {}),
  };
}

/** Identity of a set of choices: two previews are interchangeable only when these match. */
export function choicesKey(choices: InstallChoices): string {
  return JSON.stringify(planRequest(choices));
}

/** Is the preview made for `previewKey` still the one for the current choices? */
export function isPreviewCurrent(previewKey: string | null, choices: InstallChoices): boolean {
  return previewKey !== null && previewKey === choicesKey(choices);
}

/**
 * Idempotency key of an install. Derived from the plan, so a double click, a
 * reload of the review or a network retry of the same plan sends the same key
 * and the server returns the same installation instead of a second one.
 */
export function installKey(planId: string): string {
  return `studio:${planId}`;
}

/** An actionable message for each server refusal the install review can meet. */
export function describeTemplateError(code: string, fallback: string): string {
  switch (code) {
    case 'NAME_CONFLICT':
      return 'The target site already has collections with these names. Choose a namespace prefix, or pick another site.';
    case 'INVALID_TEMPLATE':
    case 'UNSUPPORTED_FORMAT':
      return 'The template is not valid. Fix the listed paths and try again.';
    case 'STALE_PLAN':
      return 'This preview is no longer valid (it expired or the target schema changed). Preview again.';
    case 'FORBIDDEN':
    case 'HTTP_403':
      return 'You are not an admin of this site, so you cannot install templates into it.';
    case 'INCOMPATIBLE_RUNTIME':
      return 'This server cannot install a template in one transaction (or the template needs another CMS version). Nothing was installed.';
    case 'SITE_MISMATCH':
      return 'The plan was sent to a different site than the one selected. Preview again.';
    case 'NOT_FOUND':
      return 'The template or revision no longer exists. Pick another one.';
    case 'IDEMPOTENCY_CONFLICT':
      return 'This install request was already used for another plan. Preview again.';
    case 'NETWORK':
      return 'The server could not be reached. Retrying is safe: the same install is resumed, not repeated.';
    default:
      return fallback;
  }
}

// ── Reload recovery (epic #900 review, P1) ─────────────────────────────────

/**
 * What the review needs to pick an install back up after a reload, a crash
 * or a site switch: the plan id and the site it belongs to. Before this the
 * plan id lived only in React state, so a reload mid-install lost the one
 * thing a safe retry needs. Kept per tab (`sessionStorage`): another tab is
 * another review.
 *
 * - `previewed`: a plan was made; after a reload the preview is fetched again
 *   from the target site (it may have expired meanwhile).
 * - `installing`: Install was pressed. The outcome is unknown until the server
 *   answers, so after a reload the review offers Resume, which sends the SAME
 *   plan and idempotency key: the server returns the committed installation or
 *   finishes it, never a second one.
 */
export interface PendingInstall {
  phase: 'previewed' | 'installing';
  planId: string;
  targetSiteId: string;
  /** Identity of the choices the plan was made for. */
  choicesKey: string;
  choices: InstallChoices;
  /** The catalog site the review was opened on. */
  activeSite: string;
  /** Epoch ms of the last change. */
  savedAt: number;
}

export const PENDING_INSTALL_KEY = 'lumibase.backend-templates.pending-install';
/** A stored preview is useless after its plan's 15-minute TTL; an install outcome is kept a day. */
const PREVIEW_MAX_AGE_MS = 15 * 60 * 1000;
const INSTALLING_MAX_AGE_MS = 24 * 60 * 60 * 1000;

type KeyValueStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

function sessionStore(): KeyValueStorage | null {
  try {
    return typeof window === 'undefined' ? null : window.sessionStorage;
  } catch {
    return null; // storage disabled: the review still works, without reload recovery
  }
}

function isPendingInstall(value: unknown): value is PendingInstall {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (v['phase'] === 'previewed' || v['phase'] === 'installing')
    && typeof v['planId'] === 'string' && v['planId'].length > 0
    && typeof v['targetSiteId'] === 'string' && v['targetSiteId'].length > 0
    && typeof v['choicesKey'] === 'string'
    && typeof v['activeSite'] === 'string'
    && typeof v['savedAt'] === 'number'
    && !!v['choices'] && typeof v['choices'] === 'object';
}

/** The stored pending install, or null (absent, unreadable, expired). Expired records are removed. */
export function loadPendingInstall(now = Date.now(), storage: KeyValueStorage | null = sessionStore()): PendingInstall | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(PENDING_INSTALL_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!isPendingInstall(parsed)) {
      storage.removeItem(PENDING_INSTALL_KEY);
      return null;
    }
    const maxAge = parsed.phase === 'installing' ? INSTALLING_MAX_AGE_MS : PREVIEW_MAX_AGE_MS;
    if (now - parsed.savedAt > maxAge) {
      storage.removeItem(PENDING_INSTALL_KEY);
      return null;
    }
    return { ...parsed, choices: { ...EMPTY_CHOICES, ...parsed.choices } };
  } catch {
    return null;
  }
}

export function savePendingInstall(pending: PendingInstall, storage: KeyValueStorage | null = sessionStore()): void {
  try {
    storage?.setItem(PENDING_INSTALL_KEY, JSON.stringify(pending));
  } catch {
    /* quota or disabled storage: recovery is best-effort, the server stays idempotent */
  }
}

export function clearPendingInstall(planId?: string, storage: KeyValueStorage | null = sessionStore()): void {
  try {
    if (!storage) return;
    if (planId) {
      const current = loadPendingInstall(Date.now(), storage);
      if (current && current.planId !== planId) return; // a newer review owns the record
    }
    storage.removeItem(PENDING_INSTALL_KEY);
  } catch {
    /* ignore */
  }
}

/**
 * Errors after which the stored plan can never install: drop the record.
 * A network error or a 5xx keeps it — the outcome is unknown and Resume is safe.
 */
export function isTerminalInstallError(code: string, status: number): boolean {
  if (['STALE_PLAN', 'IDEMPOTENCY_CONFLICT', 'NOT_FOUND', 'BINDING_MISMATCH', 'NAME_CONFLICT', 'INVALID_TEMPLATE', 'INCOMPATIBLE_RUNTIME', 'SITE_MISMATCH'].includes(code)) return true;
  return status >= 400 && status < 500 && status !== 408 && status !== 429;
}
