// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * B99: a Studio served at the root reloaded itself forever. Anonymous requests
 * made before sign-in answer 401, and the global handler answered each one with
 * `location.assign('/')` — the page it was already on.
 */
describe('handleUnauthorized', () => {
  let assign: ReturnType<typeof vi.fn>;

  async function load(pathname: string) {
    vi.resetModules();
    window.history.replaceState(null, '', pathname);
    assign = vi.fn();
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...window.location, pathname, assign },
    });
    return import('@/lib/api');
  }

  beforeEach(() => localStorage.clear());
  afterEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it('does not navigate when there is no token to clear', async () => {
    const api = await load('/');
    api.handleUnauthorized();
    expect(assign).not.toHaveBeenCalled();
  });

  it('reloads the root once for a stale session, and the reload does not loop', async () => {
    let api = await load('/');
    api.setActiveToken('stale');
    api.handleUnauthorized();
    expect(assign).toHaveBeenCalledWith('/');
    expect(api.hasActiveToken()).toBe(false);

    // The reloaded page: no token, so its anonymous 401s must not navigate.
    api = await load('/');
    api.handleUnauthorized();
    expect(assign).not.toHaveBeenCalled();
  });

  it('still sends a stale session on a module page back to the root gate', async () => {
    const api = await load('/content/posts');
    api.setActiveToken('stale');
    api.handleUnauthorized();
    expect(assign).toHaveBeenCalledWith('/');
    expect(api.hasActiveToken()).toBe(false);
  });

  it('sends a stale session under a private prefix to that prefix login', async () => {
    const api = await load('/admin-a7f3c1/content/posts');
    api.setActiveToken('stale');
    api.handleUnauthorized();
    api.handleUnauthorized();
    expect(assign).toHaveBeenCalledTimes(1);
    expect(assign).toHaveBeenCalledWith('/admin-a7f3c1/login');
  });
});

/** #987: a policy with `enforceTfa` answers `403 TFA_REQUIRED` with a reason. */
describe('handleTfaRequired', () => {
  let assign: ReturnType<typeof vi.fn>;

  async function load(pathname: string) {
    vi.resetModules();
    window.history.replaceState(null, '', pathname);
    assign = vi.fn();
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...window.location, pathname, assign },
    });
    return import('@/lib/api');
  }

  afterEach(() => localStorage.clear());

  it('reads the reason, defaulting an older server to enrollment', async () => {
    const api = await load('/');
    const body = (details?: unknown) => ({ errors: [{ code: 'TFA_REQUIRED', message: 'x', ...(details ? { details } : {}) }] });
    expect(api.tfaRequiredReason(body({ reason: 'verification_required' }))).toBe('verification_required');
    expect(api.tfaRequiredReason(body({ reason: 'enrollment_required' }))).toBe('enrollment_required');
    expect(api.tfaRequiredReason(body())).toBe('enrollment_required');
    expect(api.tfaRequiredReason({ errors: [{ code: 'FORBIDDEN' }] })).toBeNull();
    expect(api.tfaRequiredReason(null)).toBeNull();
  });

  it('sends an unenrolled user to Settings → Security once, keeping the session', async () => {
    const api = await load('/admin-a7f3c1/content/posts');
    api.setActiveToken('live');
    api.handleTfaRequired('enrollment_required');
    api.handleTfaRequired('enrollment_required');
    expect(assign).toHaveBeenCalledTimes(1);
    expect(assign).toHaveBeenCalledWith('/admin-a7f3c1/settings/security?tfa=required');
    expect(api.hasActiveToken()).toBe(true);
  });

  it('does not navigate when already on the Security page', async () => {
    const api = await load('/settings/security');
    api.handleTfaRequired('enrollment_required');
    expect(assign).not.toHaveBeenCalled();
  });

  it('signs an enrolled user out to log in again with the factor', async () => {
    const api = await load('/admin-a7f3c1/settings/security');
    api.setActiveToken('live');
    api.handleTfaRequired('verification_required');
    expect(assign).toHaveBeenCalledWith('/admin-a7f3c1/login?tfa=verify');
    expect(api.hasActiveToken()).toBe(false);
  });

  it('stays put while a hold is active, e.g. recovery codes on screen (#1048)', async () => {
    const api = await load('/admin-a7f3c1/settings/security');
    api.setActiveToken('session');
    const release = api.holdTfaRedirect();
    api.handleTfaRequired('verification_required');
    api.handleTfaRequired('enrollment_required');
    expect(assign).not.toHaveBeenCalled();
    expect(api.hasActiveToken()).toBe(true);

    release();
    release(); // idempotent: must not underflow into a permanent release
    api.handleTfaRequired('verification_required');
    expect(assign).toHaveBeenCalledWith('/admin-a7f3c1/login?tfa=verify');
  });
});

/** QA 2026-12-19 AZ-03: an account without Studio access is sent to `/no-access`. */
describe('handleAppAccessDenied', () => {
  let assign: ReturnType<typeof vi.fn>;

  async function load(pathname: string) {
    vi.resetModules();
    window.history.replaceState(null, '', pathname);
    assign = vi.fn();
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...window.location, pathname, assign },
    });
    return import('@/lib/api');
  }

  afterEach(() => localStorage.clear());

  it('recognises the code among the errors', async () => {
    const api = await load('/');
    expect(api.isAppAccessDenied({ errors: [{ code: 'APP_ACCESS_DENIED', message: 'x' }] })).toBe(true);
    expect(api.isAppAccessDenied({ errors: [{ code: 'FORBIDDEN' }] })).toBe(false);
    expect(api.isAppAccessDenied(null)).toBe(false);
  });

  it('sends the user to the no-access page once, under the admin prefix, keeping the session', async () => {
    const api = await load('/admin-a7f3c1/content/posts');
    api.setActiveToken('live');
    api.handleAppAccessDenied();
    api.handleAppAccessDenied();
    expect(assign).toHaveBeenCalledTimes(1);
    expect(assign).toHaveBeenCalledWith('/admin-a7f3c1/no-access');
    expect(api.hasActiveToken()).toBe(true);
  });

  it('stays on the no-access page and on public pages', async () => {
    let api = await load('/admin-a7f3c1/no-access');
    api.handleAppAccessDenied();
    api = await load('/login');
    api.handleAppAccessDenied();
    expect(assign).not.toHaveBeenCalled();
  });

  it('reacts to a refused Studio request made with the active token', async () => {
    const api = await load('/content/posts');
    api.setActiveToken('live');
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ errors: [{ code: 'APP_ACCESS_DENIED', message: 'This account is not allowed to use Studio.' }] }), {
        status: 403,
        headers: { 'content-type': 'application/json' },
      }),
    );
    await api.getApiClient().request('/api/v1/users/me').catch(() => undefined);
    expect(assign).toHaveBeenCalledWith('/no-access');
    vi.restoreAllMocks();
  });
});
