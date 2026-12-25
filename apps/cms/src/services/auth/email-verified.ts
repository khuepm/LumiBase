/**
 * Email-verified signal (#1250, item 4). `users.email_verified_at` records the
 * last time the account proved it receives mail at its address, so an OIDC
 * provider built on the identity service can emit `email_verified` truthfully.
 *
 * Written by every path where the mailbox is the proof: the verification
 * link, an accepted invite and a completed reset (in their single-use
 * consumes, `single-use-consume.ts`), a sign-in code or link (here), and a
 * social login whose provider asserts the account's own address (here).
 */

import { and, eq } from 'drizzle-orm';
import { users, type Database } from '@lumibase/database';

/**
 * Record that `userId` proved the mailbox of `email`. The write names the
 * address the proof was for, so a proof never lands on an address the account
 * changed to in the meantime.
 */
export async function markEmailVerified(
  db: Pick<Database, 'update'>,
  userId: string,
  email: string,
  now: Date = new Date(),
): Promise<void> {
  await db
    .update(users)
    .set({ emailVerifiedAt: now })
    .where(and(eq(users.id, userId), eq(users.email, email)));
}

/** Whether a provider profile proves the mailbox of `accountEmail`. */
export function providerProvesAddress(
  profile: { email?: string | null; emailVerified: boolean },
  accountEmail: string,
): boolean {
  if (!profile.emailVerified || !profile.email) return false;
  return profile.email.trim().toLowerCase() === accountEmail.trim().toLowerCase();
}
