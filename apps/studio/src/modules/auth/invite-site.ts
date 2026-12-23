/**
 * The site an invite link belongs to, read from the link's signed token.
 *
 * The invitee's browser has no active site yet, and the API needs one in
 * `X-Lumi-Site` before it looks at the token. The claim is only a routing hint
 * here: the server verifies the token's signature.
 */
export function inviteTokenSite(token: string): string | null {
  try {
    const payload = token.split('.')[1] ?? '';
    const claims = JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/'))) as { siteId?: unknown };
    return typeof claims.siteId === 'string' && claims.siteId ? claims.siteId : null;
  } catch {
    return null;
  }
}
