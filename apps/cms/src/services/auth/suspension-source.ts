/**
 * Suspension source (#1250, item 22). An account records who suspended it
 * (`users.suspended_by`), and only that source lifts the suspension: a
 * directory sync re-activating an account cannot lift an administrator's ban,
 * nor an administrator a sync's or an anomaly's suspension. Used by the
 * identity service and the admin `PATCH /users/:id` path.
 */

import { SUSPENSION_SOURCES, type SuspensionSource } from '@lumibase/contracts/platform';

export { SUSPENSION_SOURCES, type SuspensionSource };

export const SUSPENSION_SOURCE_MISMATCH = 'SUSPENSION_SOURCE_MISMATCH';

/**
 * Source of a suspension as stored, or `null` when the account is not
 * suspended. A suspended row without one was written before the column
 * existed (or by a path that does not record it) and reads as `admin`: an
 * administrator's ban is the safe assumption.
 */
export function effectiveSuspensionSource(row: { status: string; suspendedBy?: string | null }): SuspensionSource | null {
  if (row.status !== 'suspended') return null;
  return (SUSPENSION_SOURCES as readonly string[]).includes(row.suspendedBy ?? '') ? (row.suspendedBy as SuspensionSource) : 'admin';
}
