import { describe, expect, it } from 'vitest';
import { rewriteShellApiUrl } from '../shell-fetch';

describe('rewriteShellApiUrl', () => {
  const base = 'https://cms.example.com';
  const origin = 'tauri://localhost';

  it('routes root-relative API and health calls to the chosen server', () => {
    expect(rewriteShellApiUrl('/api/v1/auth/login', base, origin)).toBe('https://cms.example.com/api/v1/auth/login');
    expect(rewriteShellApiUrl('/health', base, origin)).toBe('https://cms.example.com/health');
    expect(rewriteShellApiUrl('tauri://localhost/api/v1/flows?x=1', base, origin)).toBe(
      'https://cms.example.com/api/v1/flows?x=1',
    );
  });

  it('leaves everything else alone', () => {
    expect(rewriteShellApiUrl('/assets/index.js', base, origin)).toBeNull();
    expect(rewriteShellApiUrl('/apiary', base, origin)).toBeNull();
    expect(rewriteShellApiUrl('//evil.example.com/api/v1', base, origin)).toBeNull();
    expect(rewriteShellApiUrl('https://other.example.com/api/v1/x', base, origin)).toBeNull();
    expect(rewriteShellApiUrl('/api/v1/x', '', origin)).toBeNull();
  });
});
