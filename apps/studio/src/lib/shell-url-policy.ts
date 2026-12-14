/**
 * Transport rule for the server the desktop/mobile shell talks to.
 *
 * Sign-in sends the password, the TOTP code and then a bearer token on every
 * request, so the CMS must be reached over HTTPS. Plain `http://` is accepted
 * only for this machine (loopback), where the traffic never leaves the
 * device — the local `pnpm cms:dev` / Docker setup on `http://127.0.0.1:1989`.
 *
 * Kept tiny and dependency-free: the app's boot path uses it to refuse a
 * previously saved plain-http server, the onboarding uses it on input.
 */
export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === '::1' ||
    /^127(?:\.\d{1,3}){3}$/.test(host)
  );
}

/** `true` when `url` would send credentials in clear text off this device. */
export function isInsecureServerUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' && !isLoopbackHost(parsed.hostname);
  } catch {
    return false;
  }
}
