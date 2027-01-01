/** Lower-cased media type without parameters (`IMAGE/PNG; charset=binary` → `image/png`). */
export function normalizeMimeType(mime: string | undefined): string | undefined {
  return mime?.split(';', 1)[0]?.trim().toLowerCase() || undefined;
}

/** Unicode bidirectional controls: the characters behind RTL-override filename spoofing. */
const BIDI_CONTROL_CODES: ReadonlySet<number> = new Set([
  0x061c, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069,
]);

export function hasBidiControl(value: string): boolean {
  for (const ch of value) {
    if (BIDI_CONTROL_CODES.has(ch.charCodeAt(0))) return true;
  }
  return false;
}
