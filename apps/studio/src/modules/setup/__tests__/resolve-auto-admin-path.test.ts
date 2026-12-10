// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { resolveAutoAdminPath } from '../setup-environment';
import { clearRuntimeApiBaseUrl, setRuntimeApiBaseUrl } from '@/lib/api-base';
import { setShellAdminPath } from '@/lib/shell-server';

const PROD = { PROD: true, VITE_LUMIBASE_ALLOW_ADMIN_PATH_REDIRECT: undefined, VITE_LUMIBASE_RELEASE_CHANNEL: 'production' };

afterEach(() => {
  delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
  clearRuntimeApiBaseUrl();
  localStorage.clear();
});

describe('resolveAutoAdminPath', () => {
  it('keeps the production browser quiet: no auto-redirect to the private path', () => {
    expect(resolveAutoAdminPath('/lumi-7f3a9c', PROD as never)).toBeNull();
  });

  it('uses the shell path remembered for the connected server', () => {
    (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {};
    setRuntimeApiBaseUrl('https://cms.example.com');
    setShellAdminPath('https://cms.example.com', '/lumi-7f3a9c');
    setShellAdminPath('https://other.example.com', '/other-path');
    expect(resolveAutoAdminPath(null, PROD as never)).toBe('/lumi-7f3a9c');
  });

  it('falls back to the setup session in the shell, else null', () => {
    (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {};
    setRuntimeApiBaseUrl('https://cms.example.com');
    expect(resolveAutoAdminPath('/from-setup', PROD as never)).toBe('/from-setup');
    expect(resolveAutoAdminPath(null, PROD as never)).toBeNull();
  });
});
