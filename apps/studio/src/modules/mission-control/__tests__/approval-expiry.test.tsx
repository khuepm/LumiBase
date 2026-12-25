// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactElement } from 'react';
import type { AgentApproval, ApprovalPolicy } from '../api';

/** Approval deadlines in Mission Control: the countdown, the order, the human-only mark, and the site setting. */

const api = vi.hoisted(() => ({
  approvals: vi.fn(),
  questions: vi.fn().mockResolvedValue([]),
  staged: vi.fn().mockResolvedValue([]),
  autonomy: vi.fn().mockResolvedValue({ grants: [], openIncidents: [] }),
  intents: vi.fn().mockResolvedValue([]),
  approvalPolicy: vi.fn(),
  setApprovalTtl: vi.fn(),
}));
vi.mock('../api', () => ({ missionControlApi: api }));

import { ExceptionInbox } from '../inbox';
import { ApprovalExpiryPanel } from '../rollout-flags';
import { buildEntries } from '../use-inbox';

const HOUR = 3_600_000;
const inHours = (hours: number) => new Date(Date.now() + hours * HOUR).toISOString();

function approval(over: Partial<AgentApproval> = {}): AgentApproval {
  return {
    id: 'a',
    runId: 'r',
    subjectType: 'tool_call',
    subjectId: 't',
    status: 'pending',
    kind: 'approval',
    autoCommitAt: null,
    requestedByAgent: 'writer',
    approverType: 'user',
    createdAt: new Date().toISOString(),
    ...over,
  };
}
const policy = (over: Partial<ApprovalPolicy> = {}): ApprovalPolicy => ({
  ttlHours: 168,
  source: 'default',
  bounds: { minHours: 1, maxHours: 2160, defaultHours: 168 },
  findings: [],
  ...over,
});

function show(ui: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

beforeEach(() => {
  api.approvals.mockResolvedValue([]);
  api.approvalPolicy.mockResolvedValue(policy());
  api.setApprovalTtl.mockImplementation(async (ttlHours: number | null) => policy({ ttlHours, source: 'site' }));
});
afterEach(() => {
  cleanup();
  api.setApprovalTtl.mockReset();
});

describe('approval deadlines in the inbox', () => {
  it('counts down to the deadline and marks a human-only approval', async () => {
    api.approvals.mockResolvedValue([approval({ expiresAt: inHours(2.5), approvalPolicy: 'human_required' })]);
    show(<ExceptionInbox />);
    expect(await screen.findByText(/^2h \d+m left$/)).toBeInTheDocument();
    expect(screen.getByText('Human approval only')).toBeInTheDocument();
  });

  it('says expired, not committing, once the deadline has passed', async () => {
    api.approvals.mockResolvedValue([approval({ expiresAt: inHours(-1) })]);
    show(<ExceptionInbox />);
    expect(await screen.findByText('expired')).toBeInTheDocument();
    expect(screen.queryByText('Human approval only')).not.toBeInTheDocument();
  });

  it('orders by deadline, and a long deadline never pushes an approval down', () => {
    const order = (...rows: AgentApproval[]) => buildEntries(rows, [], [], []).map((entry) => entry.id);
    expect(order(approval({ id: 'none' }), approval({ id: 'week', expiresAt: inHours(168) }), approval({ id: 'soon', expiresAt: inHours(1) }))).toEqual([
      'approval:soon',
      'approval:week',
      'approval:none',
    ]);
    const old = new Date(Date.now() - 48 * HOUR).toISOString();
    expect(order(approval({ id: 'new' }), approval({ id: 'old', createdAt: old, expiresAt: inHours(2000) }))).toEqual(['approval:old', 'approval:new']);
  });
});

describe('ApprovalExpiryPanel', () => {
  const save = () => fireEvent.click(screen.getByRole('button', { name: 'Save' }));

  it('saves the hours, or no deadline', async () => {
    show(<ApprovalExpiryPanel />);
    const hours = await screen.findByRole('spinbutton', { name: 'Hours' });
    expect(hours).toHaveValue(168);
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    fireEvent.change(hours, { target: { value: '72' } });
    save();
    await waitFor(() => expect(api.setApprovalTtl).toHaveBeenLastCalledWith(72));
    expect(await screen.findByText('Saved.')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('checkbox', { name: 'No expiry' }));
    expect(screen.getByRole('spinbutton', { name: 'Hours' })).toBeDisabled();
    save();
    await waitFor(() => expect(api.setApprovalTtl).toHaveBeenLastCalledWith(null));
  });

  it('shows what the server refused, and problems with expiry', async () => {
    api.approvalPolicy.mockResolvedValue(policy({ findings: [{ code: 'APPROVAL_SWEEP_OVERDUE', message: 'The expiry sweep is not running.' }] }));
    api.setApprovalTtl.mockRejectedValue(new Error('ttlHours must be an integer'));
    show(<ApprovalExpiryPanel />);
    expect(await screen.findByText('The expiry sweep is not running.')).toBeInTheDocument();
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Hours' }), { target: { value: '5' } });
    save();
    expect(await screen.findByText('ttlHours must be an integer')).toBeInTheDocument();
  });
});
