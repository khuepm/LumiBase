// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { GitIntegrationResource } from '@lumibase/contracts/schemas';

/**
 * GitOps drawer (#348): a destructive schema approval cannot be approved until
 * the destructive change is explicitly acknowledged, and the decision is sent
 * with `confirmDestructive: true`. The empty state is designed, not blank.
 */

const api = vi.hoisted(() => ({
  gitopsApprovals: vi.fn(),
  gitopsDecide: vi.fn(),
  gitopsSync: vi.fn(),
  gitopsExport: vi.fn(),
}));
vi.mock('../git-api', () => ({ gitApi: api }));

import { GitOpsDrawer } from '../git-gitops-drawer';

const integration = {
  id: 'gi_1',
  repoFullName: 'acme/site',
} as GitIntegrationResource;

const rd = (entries: object[] = []) => ({ create: 0, update: 0, unchanged: 0, delete: 0, entries });

const destructiveApproval = {
  id: 'ap_1',
  status: 'pending',
  commitSha: 'abcdef1234567890',
  prNumber: null,
  path: 'lumibase/schema.json',
  mode: 'replace-managed',
  diff: {
    collections: rd(),
    fields: rd([{ key: 'posts.body', status: 'delete', risk: 'high' }]),
    relations: rd(),
    risk: 'high',
    clean: false,
  },
  destructive: [{ key: 'fields:posts.body', status: 'delete', risk: 'high' }],
  ignored: ['webhooks'],
  requestedBy: { type: 'user', id: 'u1' },
  createdAt: '2026-12-19T00:00:00Z',
  expiresAt: '2026-12-26T00:00:00Z',
  decidedAt: null,
  result: null,
};

function renderDrawer() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <GitOpsDrawer integration={integration} onClose={() => {}} />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('GitOpsDrawer', () => {
  it('shows a designed empty state when nothing is pending', async () => {
    api.gitopsApprovals.mockResolvedValue([]);
    renderDrawer();
    expect(await screen.findByText(/No schema changes are waiting for approval/)).toBeTruthy();
  });

  it('requires the destructive acknowledgement before approving', async () => {
    api.gitopsApprovals.mockResolvedValue([destructiveApproval]);
    api.gitopsDecide.mockResolvedValue({ ...destructiveApproval, status: 'approved' });
    renderDrawer();

    const approve = (await screen.findByText('Approve and apply')).closest('button')!;
    expect(approve.disabled).toBe(true);
    expect(screen.getByText(/Ignored \(not applied from Git\): webhooks/)).toBeTruthy();

    fireEvent.click(screen.getByRole('checkbox'));
    expect(approve.disabled).toBe(false);
    fireEvent.click(approve);

    await waitFor(() =>
      expect(api.gitopsDecide).toHaveBeenCalledWith('gi_1', 'ap_1', {
        decision: 'approved',
        confirmDestructive: true,
      }),
    );
  });

  it('exports to the repository and reports the PR', async () => {
    api.gitopsApprovals.mockResolvedValue([]);
    api.gitopsExport.mockResolvedValue({
      status: 'opened',
      base: 'main',
      branch: 'lumibase/sync-20261219T000000Z',
      prNumber: 7,
      url: null,
      files: [{ path: 'lumibase/schema.json', change: 'updated' }],
    });
    renderDrawer();
    fireEvent.click(await screen.findByText('Export to repository'));
    expect(await screen.findByText(/Opened pull request #7 on lumibase\/sync-20261219T000000Z/)).toBeTruthy();
  });
});
