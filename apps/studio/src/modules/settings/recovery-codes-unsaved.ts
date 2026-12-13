import { getActiveToken } from '@/lib/api';

/**
 * Remembers, in this browser, that 2FA was being turned on and the user has
 * not confirmed saving the recovery codes (#1191). The codes are shown once:
 * after a reload or a lost response nothing else tells the page that they were
 * never seen. Only the user id is stored, never a code.
 */

const KEY_PREFIX = 'lumibase.tfa.recovery-unsaved';

/** One entry per factor, so a TOTP attempt never erases a passkey reminder. */
const keyFor = (source: RecoveryCodesSource) => `${KEY_PREFIX}.${source}`;

/** Which enrolment minted the codes: they are regenerated differently. */
export type RecoveryCodesSource = 'totp' | 'passkey';

function currentUserId(): string | null {
  try {
    const part = getActiveToken().split('.')[1];
    if (!part) return null;
    const claims: unknown = JSON.parse(atob(part.replace(/-/g, '+').replace(/_/g, '/')));
    const id = claims && typeof claims === 'object' ? (claims as { userId?: unknown }).userId : null;
    return typeof id === 'string' && id ? id : null;
  } catch {
    return null;
  }
}

export function markRecoveryCodesUnsaved(source: RecoveryCodesSource): void {
  const id = currentUserId();
  if (!id) return;
  try {
    localStorage.setItem(keyFor(source), id);
  } catch {
    /* storage unavailable: the page still works, without the reminder */
  }
}

export function clearRecoveryCodesUnsaved(source: RecoveryCodesSource): void {
  try {
    localStorage.removeItem(keyFor(source));
  } catch {
    /* see above */
  }
}

/** True when the signed-in user left a setup without confirming the codes. */
export function recoveryCodesUnsaved(source: RecoveryCodesSource): boolean {
  try {
    const id = currentUserId();
    return id !== null && localStorage.getItem(keyFor(source)) === id;
  } catch {
    return false;
  }
}
