// @vitest-environment jsdom
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { EncryptionSettingsPage } from '../encryption-page';
import { EMPTY_FILTERS, fetchAuditLogPage } from '../security-audit-tab';

/**
 * These screens called `fetch` without the Bearer token and the site header,
 * so the CMS refused every request and the page showed only an error.
 */

const calls: { url: string; headers: Headers }[] = [];

beforeEach(() => {
  calls.length = 0;
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    calls.push({ url, headers: new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)) });
    const data = url.includes('audit-log')
      ? []
      : { enabled: false, migration: { direction: null, status: 'idle', cursor: null, processed: 0, startedAt: null, updatedAt: null } };
    return new Response(JSON.stringify({ data, meta: { nextCursor: null } }), { status: 200, headers: { 'content-type': 'application/json' } });
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const sent = (part: string) => calls.find((c) => c.url.includes(part));

describe('settings screens send the session and the site', () => {
  it('encryption settings', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={client}><EncryptionSettingsPage /></QueryClientProvider>);
    await waitFor(() => expect(sent('/admin/encryption/envelope')).toBeDefined());
    expect(sent('/admin/encryption/envelope')!.headers.get('x-lumi-site')).toBeTruthy();
    expect(sent('/admin/encryption/envelope')!.headers.get('x-lumi-client')).toBe('studio');
    await waitFor(() => expect(screen.queryByText('Failed to load encryption settings.')).toBeNull());
  });

  it('security audit log', async () => {
    await fetchAuditLogPage(EMPTY_FILTERS).catch(() => undefined);
    expect(sent('/admin/security/audit-log')!.headers.get('x-lumi-site')).toBeTruthy();
  });

  it('no settings screen relies on cookies for an API call', () => {
    const dir = resolve(__dirname, '..');
    const offenders = readdirSync(dir).filter((f) => f.endsWith('.tsx') && readFileSync(join(dir, f), 'utf8').includes("credentials: 'same-origin'"));
    expect(offenders).toEqual([]);
  });
});

describe('input patterns', () => {
  it('compile with the `v` flag browsers use for the pattern attribute', () => {
    const root = resolve(__dirname, '../../..');
    const bad: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const file = join(dir, entry.name);
        if (entry.isDirectory()) walk(file);
        else if (file.endsWith('.tsx') && !file.includes('__tests__')) {
          for (const [, pattern] of readFileSync(file, 'utf8').matchAll(/\spattern="([^"]+)"/g)) {
            try {
              new RegExp(pattern!, 'v');
            } catch {
              bad.push(`${file}: ${pattern}`);
            }
          }
        }
      }
    };
    walk(root);
    expect(bad).toEqual([]);
  });
});
