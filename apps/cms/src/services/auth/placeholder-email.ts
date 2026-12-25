/**
 * Placeholder addresses for accounts that have no usable email: anonymous
 * (guest) accounts, and accounts created by a generic social provider that
 * releases no verified address (`emailOptional`, e.g. Zalo).
 *
 * `users.email` is NOT NULL and unique per identity pool, so such an account
 * still needs a value. It is a random local part under a reserved `.invalid`
 * domain (RFC 2606 §2): it can never be delivered, never be asserted by a
 * provider, never collide with a real address and never be matched by the
 * email-linking rules. The local part carries no `+tag` and no dots, so the
 * `root` email-identity mode keeps every placeholder distinct.
 */

export const PLACEHOLDER_EMAIL_DOMAIN = 'no-email.lumibase.invalid';

function randomHex(bytes: number): string {
  return [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function placeholderEmail(kind: 'anon' | 'noemail'): string {
  return `${kind}-${randomHex(16)}@${PLACEHOLDER_EMAIL_DOMAIN}`;
}

export function isPlaceholderEmail(email: string | null | undefined): boolean {
  return typeof email === 'string' && email.toLowerCase().endsWith(`@${PLACEHOLDER_EMAIL_DOMAIN}`);
}
