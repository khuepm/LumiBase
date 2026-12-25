export type KeyExpiryChoice =
  | '3'
  | '7'
  | '30'
  | '60'
  | '90'
  | '365'
  | 'custom'
  | 'never';

/** Lifetimes offered for a new organization or site key. Numeric values are days. */
export const KEY_EXPIRY_OPTIONS: ReadonlyArray<{
  value: KeyExpiryChoice;
  label: string;
}> = [
  { value: '3', label: '3 days' },
  { value: '7', label: '7 days' },
  { value: '30', label: '30 days' },
  { value: '60', label: '60 days' },
  { value: '90', label: '90 days' },
  { value: '365', label: '1 year' },
  { value: 'custom', label: 'Custom date' },
  { value: 'never', label: 'Permanent (never expires)' },
];

/** Same default lifetime the API gives site keys (`DEFAULT_API_KEY_TTL_DAYS`). */
export const DEFAULT_KEY_EXPIRY: KeyExpiryChoice = '90';

export const PERMANENT_KEY_WARNING =
  'This key works until someone revokes it. Choose an expiration date unless you need a permanent key.';

/** `YYYY-MM-DD` in the browser's time zone, for a date input's `min`. */
export function localDateValue(date = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** False while "Custom date" has no date yet, or has one that already passed. */
export function isKeyExpiryComplete(
  choice: KeyExpiryChoice,
  customDate: string,
  now = new Date(),
): boolean {
  if (choice !== 'custom') return true;
  const end = Date.parse(`${customDate}T23:59:59.999`);
  return Number.isFinite(end) && end > now.getTime();
}

/**
 * ISO expiry for the chosen lifetime, or `null` for a permanent key. A custom
 * date stays valid through the end of that local day; check
 * `isKeyExpiryComplete` first, so a missing date never becomes a permanent key.
 */
export function resolveKeyExpiry(
  choice: KeyExpiryChoice,
  customDate: string,
  now = new Date(),
): string | null {
  if (choice === 'never') return null;
  if (choice === 'custom')
    return new Date(`${customDate}T23:59:59.999`).toISOString();
  return new Date(
    now.getTime() + Number(choice) * 24 * 60 * 60 * 1000,
  ).toISOString();
}
