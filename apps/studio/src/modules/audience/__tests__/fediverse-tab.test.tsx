// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const rawRequest = vi.hoisted(() => vi.fn());
vi.mock('@/lib/api', () => ({ getApiClient: () => ({ rawRequest }) }));

import { FediverseTab } from '../fediverse-tab';

/** Audience → Fediverse (#724): address, settings save, followers. */

const SETTINGS = { enabled: true, baseUrl: 'https://blog.example.com', handle: 'news', displayName: 'News', summary: null, iconUrl: null, collections: [], address: '@news@blog.example.com' };

afterEach(() => {
  cleanup();
  rawRequest.mockReset();
});

describe('FediverseTab', () => {
  it('shows the address and followers, and saves settings', async () => {
    rawRequest.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path.endsWith('/settings') && !init) return { data: SETTINGS };
      if (path.endsWith('/followers')) return { data: [{ id: 'f1', actorUri: 'https://social.example/users/alice', handle: '@alice@social.example', createdAt: '2026-12-01T00:00:00Z' }] };
      return { data: {} };
    });
    render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><FediverseTab /></QueryClientProvider>);
    expect((await screen.findByTestId('ap-address')).textContent).toBe('@news@blog.example.com');
    expect(await screen.findByText('@alice@social.example')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Display name'), { target: { value: 'Example News' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(rawRequest).toHaveBeenCalledWith('/api/v1/activitypub/settings', {
        method: 'PUT',
        body: JSON.stringify({ baseUrl: 'https://blog.example.com', handle: 'news', displayName: 'Example News', collections: [] }),
      }),
    );
  });

  it('warns when follows were refused by a cap, and saves the site caps', async () => {
    rawRequest.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path.endsWith('/settings') && !init) {
        return {
          data: {
            ...SETTINGS,
            maxFollowersPerDomain: null,
            uncappedFollowerDomains: [],
            followerLimit: { refusals: 3, lastAt: '2026-12-07T10:00:00Z', lastDomain: 'mastodon.social', lastScope: 'domain' },
            deploymentFollowerCaps: { perSite: 20000, perDomain: 1000 },
          },
        };
      }
      if (path.endsWith('/followers')) return { data: [] };
      return { data: {} };
    });
    render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><FediverseTab /></QueryClientProvider>);
    const banner = await screen.findByTestId('ap-follower-limit');
    expect(banner.textContent).toMatch(/3 follow requests were refused because a domain reached its follower limit \(latest: mastodon\.social/);
    fireEvent.change(screen.getByLabelText('Followers per domain'), { target: { value: '5000' } });
    fireEvent.change(screen.getByLabelText('Domains without a per-domain limit'), { target: { value: 'masto.host\n' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(rawRequest).toHaveBeenCalledWith('/api/v1/activitypub/settings', {
        method: 'PUT',
        body: JSON.stringify({ baseUrl: 'https://blog.example.com', handle: 'news', displayName: 'News', collections: [], maxFollowersPerDomain: 5000, uncappedFollowerDomains: ['masto.host'] }),
      }),
    );
  });
});
