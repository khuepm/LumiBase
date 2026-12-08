// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

/**
 * Three-way merge UI (#853 task 10): conflicts are shown as Base / Origin /
 * Environment, Merge stays disabled until every conflict has a choice, the
 * chosen resolutions are what is sent, encrypted values are never shown, and
 * a merge run can be undone from the history.
 */

const rawRequest = vi.hoisted(() => vi.fn());
vi.mock('@/lib/api', () => ({ getApiClient: () => ({ rawRequest }) }));

import { ApplyOutcome, MergePanel, MergeRunHistory } from '../environment-merge';

const BASE = '/api/v1/environments/staging';

const PLAN = {
  items: [
    { collection: 'posts', itemId: 'clean', action: 'merge', auto: [{ key: 'title', field: 'title', origin: 'a', env: 'b' }] },
    {
      collection: 'posts',
      itemId: 'hello',
      action: 'conflict',
      reason: 'FIELD_CONFLICTS',
      conflicts: [
        { key: 'title', field: 'title', reason: 'BOTH_CHANGED', base: 'Hello', origin: 'Origin title', env: 'Env title' },
        { key: 'note', field: 'note', reason: 'BOTH_CHANGED', redacted: 'encrypted' },
      ],
      unresolved: ['title', 'note'],
    },
    { collection: 'posts', itemId: 'gone', action: 'conflict', itemConflict: 'ENV_DELETED_ORIGIN_CHANGED', unresolved: ['$item'] },
  ],
  counts: {},
  truncated: false,
  unresolved: 2,
};

function route(path: string, init?: RequestInit) {
  if (path === `${BASE}/merge`) {
    const body = JSON.parse(String(init?.body ?? '{}')) as { dryRun: boolean };
    return body.dryRun ? { data: { dryRun: true, plan: PLAN } } : { data: { dryRun: false, plan: PLAN, mergeRunId: 'run_1', counts: { merged: 2, deleted: 1 } } };
  }
  if (path === `${BASE}/merge-runs`) {
    return {
      data: [
        { id: 'run_1', kind: 'merge', status: 'succeeded', counts: { merged: 2 }, outcomes: [], plan: {}, error: null, startedAt: '2026-12-01T00:00:00Z', finishedAt: null },
        { id: 'run_0', kind: 'schema', status: 'succeeded', counts: {}, outcomes: [], plan: {}, error: null, startedAt: '2026-11-30T00:00:00Z', finishedAt: null },
        { id: 'run_f', kind: 'merge', status: 'failed', revertible: false, counts: {}, plan: {}, error: 'boom', startedAt: '2026-11-29T00:00:00Z', finishedAt: null },
      ],
    };
  }
  if (path === `${BASE}/merge-runs?before=run_0`) {
    return {
      data: [{ id: 'run_old', kind: 'merge', status: 'succeeded', counts: { merged: 1 }, plan: { undoExpired: true }, error: null, startedAt: '2026-10-01T00:00:00Z', finishedAt: null }],
      meta: { limit: 20, nextCursor: null },
    };
  }
  if (path === `${BASE}/merge-runs/run_1/revert`) return { data: { revertRunId: 'run_2', outcomes: [], counts: { reverted: 2 } } };
  throw new Error(`unexpected ${path}`);
}

function wrap(ui: React.ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

describe('Environment merge UI', () => {
  beforeEach(() => {
    rawRequest.mockImplementation(async (path: string, init?: RequestInit) => route(path, init));
    vi.spyOn(window, 'confirm').mockReturnValue(true);
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    rawRequest.mockReset();
  });

  it('shows conflicts in three columns and only merges once every conflict has a choice', async () => {
    wrap(<MergePanel base={BASE} />);
    fireEvent.click(screen.getByRole('button', { name: 'Preview merge' }));
    await screen.findByText('Origin title');
    expect(screen.getByText('Env title')).toBeTruthy();
    expect(screen.getAllByText('[encrypted]').length).toBe(3);
    const merge = screen.getByRole('button', { name: /^Merge$/ }) as HTMLButtonElement;
    expect(merge.disabled).toBe(true);
    expect(screen.getByText('2 conflict(s) need a choice')).toBeTruthy();

    fireEvent.click(screen.getByLabelText('Take environment for title'));
    fireEvent.click(screen.getByLabelText('Keep origin for note'));
    fireEvent.click(screen.getByText('Delete it in the origin'));
    await waitFor(() => expect(merge.disabled).toBe(false));
    fireEvent.click(merge);

    await screen.findByText('2 merged · 1 deleted');
    const sent = rawRequest.mock.calls.find(([p, i]) => p === `${BASE}/merge` && JSON.parse(String(i?.body)).dryRun === false)!;
    expect(JSON.parse(String(sent[1].body)).resolutions).toEqual({
      'posts/hello': { title: 'environment', note: 'origin' },
      'posts/gone': { $item: 'environment' },
    });
  });

  it('sends a custom JSON value as the resolution', async () => {
    wrap(<MergePanel base={BASE} />);
    fireEvent.click(screen.getByRole('button', { name: 'Preview merge' }));
    await screen.findByText('Origin title');
    fireEvent.change(screen.getByLabelText('Custom JSON for title'), { target: { value: '"Both"' } });
    fireEvent.click(screen.getByLabelText('Custom value for title'));
    fireEvent.click(screen.getByLabelText('Keep origin for note'));
    fireEvent.click(screen.getByText('Keep the origin as it is'));
    fireEvent.click(screen.getByRole('button', { name: /^Merge$/ }));
    await screen.findByText('2 merged · 1 deleted');
    const sent = rawRequest.mock.calls.find(([p, i]) => p === `${BASE}/merge` && JSON.parse(String(i?.body)).dryRun === false)!;
    expect(JSON.parse(String(sent[1].body)).resolutions['posts/hello'].title).toEqual({ custom: 'Both' });
  });

  it('undoes a merge run from the history; a schema promote offers no undo', async () => {
    wrap(<MergeRunHistory base={BASE} />);
    await screen.findByText('cannot be undone');
    expect(screen.getAllByRole('button', { name: /Undo/ })).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: /Undo/ }));
    await screen.findByText(/2 reverted/);
    expect(rawRequest).toHaveBeenCalledWith(`${BASE}/merge-runs/run_1/revert`, expect.objectContaining({ method: 'POST' }));
  });

  it('loads older runs page by page; a run past retention shows "undo expired" instead of Undo', async () => {
    rawRequest.mockImplementation(async (path: string, init?: RequestInit) => {
      const res = route(path, init) as { data: unknown; meta?: unknown };
      return path === `${BASE}/merge-runs` ? { ...res, meta: { limit: 20, nextCursor: 'run_0' } } : res;
    });
    wrap(<MergeRunHistory base={BASE} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Load more' }));
    await screen.findByText('undo expired');
    expect(screen.getAllByRole('button', { name: /Undo/ })).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
  });

  it('offers Undo on a failed merge run that wrote something, using `revertible`', async () => {
    rawRequest.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === `${BASE}/merge-runs`) {
        return { data: [{ id: 'run_p', kind: 'merge', status: 'failed', revertible: true, counts: { promoted: 1 }, plan: {}, error: 'MERGE_LOCK_LOST', startedAt: '2026-12-01T00:00:00Z', finishedAt: null }], meta: { nextCursor: null } };
      }
      return route(path, init);
    });
    wrap(<MergeRunHistory base={BASE} />);
    expect(await screen.findAllByRole('button', { name: /Undo/ })).toHaveLength(1);
  });

  it('a large apply answered 202 is followed until the run ends, then shows its counts', async () => {
    let polls = 0;
    rawRequest.mockImplementation(async (path: string) => {
      if (path !== `${BASE}/merge-runs/run_big`) throw new Error(`unexpected ${path}`);
      polls += 1;
      return polls === 1
        ? { data: { id: 'run_big', kind: 'content', status: 'running', counts: {}, plan: {}, error: null, startedAt: '', finishedAt: null, progress: { done: 25, total: 300 } } }
        : { data: { id: 'run_big', kind: 'content', status: 'succeeded', counts: { promoted: 300 }, plan: {}, error: null, startedAt: '', finishedAt: '', progress: { done: 300, total: 300 } } };
    });
    const onDone = vi.fn();
    wrap(<ApplyOutcome base={BASE} result={{ async: true, status: 'running', mergeRunId: 'run_big', progress: { done: 0, total: 300 } }} onDone={onDone} />);
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('25 / 300'));
    expect(await screen.findByText('300 promoted', {}, { timeout: 5000 })).toBeTruthy();
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it('a background run that failed says so; a synchronous answer shows its counts without polling', async () => {
    rawRequest.mockResolvedValue({ data: { id: 'run_bad', kind: 'merge', status: 'failed', counts: {}, plan: {}, error: 'PRINCIPAL_DENIED: revoked', startedAt: '', finishedAt: '' } });
    wrap(<ApplyOutcome base={BASE} result={{ async: true, mergeRunId: 'run_bad' }} />);
    expect((await screen.findByRole('alert')).textContent).toContain('PRINCIPAL_DENIED');
    cleanup();
    rawRequest.mockClear();
    wrap(<ApplyOutcome base={BASE} result={{ counts: { merged: 2 } }} />);
    expect(screen.getByText('2 merged')).toBeTruthy();
    expect(rawRequest).not.toHaveBeenCalled();
  });
});
