/**
 * Drop trailing `/` characters in linear time.
 *
 * `s.replace(/\/+$/, '')` looks equivalent but is quadratic: the engine retries
 * the `\/+` run from every slash, so a long run of slashes followed by any
 * other character backtracks O(n²) (CodeQL js/polynomial-redos). A base URL
 * is configuration rather than attacker input, but the scan is right that the
 * pattern is unsafe, and the loop costs nothing.
 */
export function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47 /* '/' */) end -= 1;
  return end === value.length ? value : value.slice(0, end);
}
