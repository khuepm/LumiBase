// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const rawRequest = vi.hoisted(() => vi.fn());
vi.mock('@/lib/api', () => ({ getApiClient: () => ({ rawRequest }) }));

import { CommentsTab } from '../comments-tab';

/** Audience → Comments (#725): queue with flags, moderation actions, settings. */

const SETTINGS = { enabled: true, access: 'members', moderation: 'flagged', collections: ['posts'], blockedTerms: ['casino'], maxLinks: 2, editWindowMinutes: 15, anonymousPerItemHourly: 20, anonymousPerSiteHourly: 200, anonymousPendingCap: 1000 };
const ROW = { id: 'c1', itemId: 'p1', parentId: null, authorName: 'Bob', memberEmail: 'bob@x.test', body: 'casino?', status: 'pending', flags: ['blocked_term'], createdAt: '2026-12-01T00:00:00Z' };

function setup(settings: Record<string, unknown> = SETTINGS) {
  rawRequest.mockImplementation(async (path: string, init?: RequestInit) => {
    if (path.endsWith('/settings')) return { data: settings };
    if (init?.method) return { data: { updated: 1 } };
    return { data: path.includes('status=pending') ? [ROW] : [], meta: { counts: { pending: 1, approved: 4, rejected: 0, spam: 2 } } };
  });
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={qc}><CommentsTab /></QueryClientProvider>);
}

afterEach(() => {
  cleanup();
  rawRequest.mockReset();
});

describe('CommentsTab', () => {
  it('shows the held comment with why it was held and its counts', async () => {
    setup();
    const item = await screen.findByText('casino?');
    const row = item.closest('li')!;
    expect(within(row).getByText('blocked term')).toBeTruthy();
    expect(within(row).getByText(/bob@x\.test/)).toBeTruthy();
    expect(screen.getByRole('tab', { name: /pending \(1\)/ })).toBeTruthy();
    expect(screen.getByRole('tab', { name: /spam \(2\)/ })).toBeTruthy();
  });

  it('approves a comment and saves settings', async () => {
    setup();
    const row = (await screen.findByText('casino?')).closest('li')!;
    fireEvent.click(within(row).getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(rawRequest).toHaveBeenCalledWith('/api/v1/comments/moderate', { method: 'POST', body: JSON.stringify({ ids: ['c1'], status: 'approved' }) }));

    fireEvent.change(screen.getByLabelText('Who can comment'), { target: { value: 'open' } });
    await waitFor(() => expect(rawRequest).toHaveBeenCalledWith('/api/v1/comments/settings', { method: 'PUT', body: JSON.stringify({ access: 'open' }) }));
  });

  it('sets the anonymous-comment limits of an open site', async () => {
    setup({ ...SETTINGS, access: 'open' });
    const perSite = await screen.findByLabelText('Per site per hour (then refused)');
    expect((perSite as HTMLInputElement).value).toBe('200');
    fireEvent.change(perSite, { target: { value: '50' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    await waitFor(() =>
      expect(rawRequest).toHaveBeenCalledWith('/api/v1/comments/settings', {
        method: 'PUT',
        body: JSON.stringify({ collections: ['posts'], blockedTerms: ['casino'], anonymousPerSiteHourly: 50 }),
      }),
    );
  });

  it('hides the anonymous limits while only members comment', async () => {
    setup();
    await screen.findByText('casino?');
    expect(screen.queryByLabelText('Per site per hour (then refused)')).toBeNull();
  });
});
