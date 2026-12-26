// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Connection, Edge, Node } from '@xyflow/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyConditionUpgrade, type FlowGraph } from '@lumibase/contracts';
import en from '@/locales/en/flows.json';
import vi_ from '@/locales/vi/flows.json';

/** Flow editor of E06: condition branches, warnings, the mail form, versions. */

vi.mock('@/lib/api', () => ({
  getActiveToken: () => 'token',
  getActiveSite: () => 'site_1',
  studioFetch: (path: string, init?: RequestInit) => fetch(path, init),
}));
let flowId = 'f1';
vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ id: flowId }),
  useNavigate: () => vi.fn(),
  Link: ({ to, children }: { to: string; children: ReactNode }) => <a href={to}>{children}</a>,
}));

interface CanvasProps {
  nodes: Node[];
  edges: Edge[];
  onConnect: (c: Connection) => void;
  onNodeClick: (e: unknown, n: Node) => void;
}
/** The canvas as the editor drives it; jsdom cannot drag an edge. */
let canvas: CanvasProps;
vi.mock('@xyflow/react', async (original) => ({
  ...(await original<typeof import('@xyflow/react')>()),
  ReactFlow: (props: CanvasProps) => {
    canvas = props;
    return null;
  },
}));

import { edgeForConnection, FlowEditor } from '../flow-editor';
import { parseRecipients } from '../flow-mail-form';
import { skippedSteps } from '../run-history-panel';

const node = (id: string, key: string, rest: object = {}) => ({ id, key, options: {}, next: null, onError: null, position: { x: 0, y: 0 }, ...rest });
const LEGACY: FlowGraph = {
  entry: 'c',
  nodes: [node('c', 'condition', { options: { path: 'input.ok' }, next: 'x', onError: 'y' }), node('x', 'log'), node('y', 'log')],
};
const V1 = '2026-12-20T10:00:00.000Z';
const V2 = '2026-12-20T10:05:00.000Z';

type Reply = { status?: number; body: unknown };
let replies: Record<string, Reply | (() => Reply)>;
let sent: Array<{ method: string; path: string; body: Record<string, never> }>;

beforeEach(() => {
  flowId = 'f1';
  sent = [];
  replies = {
    'GET /flows/operations': { body: { data: { operations: ['condition', 'mail', 'log'].map((key) => ({ key, description: key })) } } },
    'GET /flows/doctor': { body: { data: { checks: [{ id: 'mail.flag', status: 'pass' }] } } },
    'GET /email/templates': { body: { data: [] } },
  };
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const path = url.replace('/api/v1', '');
    if (method !== 'GET') sent.push({ method, path, body: JSON.parse(String(init?.body ?? '{}')) });
    const found = replies[`${method} ${path}`];
    const { status = 200, body } = (typeof found === 'function' ? found() : found) ?? { status: 404, body: { errors: [{ message: `no reply for ${method} ${path}` }] } };
    return new Response(JSON.stringify(body), { status });
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function open(graph: FlowGraph) {
  const flow = { id: 'f1', name: 'Flow', description: null, status: 'draft', triggerType: 'manual', triggerOptions: {}, graph, updatedAt: V1 };
  replies['GET /flows/f1'] ??= { body: { data: flow } };
  replies['PATCH /flows/f1'] ??= { body: { data: { ...flow, updatedAt: V2 } } };
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <FlowEditor />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(canvas.nodes).toHaveLength(graph.nodes.length));
  await screen.findByRole('button', { name: /Send Mail/ });
}
const select = (id: string) => act(() => canvas.onNodeClick(null, canvas.nodes.find((n) => n.id === id)!));
const connect = (source: string, sourceHandle: string | null, target: string) =>
  act(() => canvas.onConnect({ source, sourceHandle, target, targetHandle: null }));
const save = async () => {
  const before = sent.length;
  fireEvent.click(screen.getByRole('button', { name: /Save Flow/ }));
  await waitFor(() => expect(sent.length).toBe(before + 1));
  return sent.at(-1)!.body as unknown as { graph: FlowGraph; baseUpdatedAt?: string };
};
const savedNode = (graph: FlowGraph, id: string) => graph.nodes.find((n) => n.id === id)!;

describe('condition', () => {
  it('a new condition ends on both branches until YES and NO are connected', async () => {
    await open({ entry: 'x', nodes: [node('x', 'log'), node('y', 'log')] });
    fireEvent.click(screen.getByRole('button', { name: /Condition \(if\)/ }));
    const id = canvas.nodes.at(-1)!.id;
    expect(screen.queryByTestId('legacy-condition')).toBeNull();
    connect(id, 'true', 'x');
    let saved = savedNode((await save()).graph, id);
    expect(saved).toMatchObject({ branches: { true: 'x', false: null }, next: null, onError: null });
    connect(id, 'false', 'y');
    connect(id, 'onError', 'y');
    await waitFor(() => expect(screen.getByRole('button', { name: /Save Flow/ })).toBeEnabled());
    saved = savedNode((await save()).graph, id);
    expect(saved).toMatchObject({ branches: { true: 'x', false: 'y' }, next: null, onError: 'y' });
  });

  it('a decision choice named onError is still a branch', () => {
    const c = { source: 'd', target: 't', sourceHandle: 'onError', targetHandle: null };
    expect(edgeForConnection(c, 'ai:decision').data).toEqual({ branch: 'branch', branchKey: 'onError' });
    expect(edgeForConnection(c, 'condition').data).toEqual({ branch: 'onError' });
  });

  it('draws stored branches from their own handles', async () => {
    await open(applyConditionUpgrade(LEGACY, [{ nodeId: 'c', action: 'no-branch' }]).graph!);
    expect(canvas.edges.map((e) => [e.sourceHandle, e.target])).toEqual([['true', 'x'], ['false', 'y']]);
  });

  it('shows what an old condition does today, blocks YES / NO, and saves it unchanged if nobody chooses', async () => {
    await open(LEGACY);
    // The old "NO" edge is drawn as what it is: the error edge.
    expect(canvas.edges.map((e) => [e.sourceHandle, e.target])).toEqual([['true', 'x'], ['onError', 'y']]);
    expect(canvas.nodes.find((n) => n.id === 'c')!.className).toContain('ring-amber-500');
    connect('c', 'false', 'y');
    expect(canvas.edges).toHaveLength(2);
    expect(await screen.findByText(en.condition.connectBlocked)).toBeInTheDocument();
    expect(screen.getByTestId('legacy-condition')).toHaveTextContent('true → x, false → x, failure → y');
    expect(within(screen.getByTestId('node-warnings')).getByText(en.warnings.CONDITION_LEGACY_NO_EDGE)).toBeInTheDocument();
    const saved = savedNode((await save()).graph, 'c');
    expect(saved).toMatchObject({ next: 'x', onError: 'y' });
    expect(saved.branches).toBeUndefined();
  });

  it.each(['no-branch', 'error-edge', 'end-on-false'] as const)('choosing %s saves what the shared upgrade makes of it', async (action) => {
    await open(LEGACY);
    select('c');
    fireEvent.click(await screen.findByRole('button', { name: en.condition.actions[action] }));
    expect(screen.queryByTestId('legacy-condition')).toBeNull();
    const saved = savedNode((await save()).graph, 'c');
    const wanted = applyConditionUpgrade(LEGACY, [{ nodeId: 'c', action }]).graph!.nodes[0]!;
    expect(saved.branches).toEqual(wanted.branches);
    expect(saved.onError ?? null).toBe(wanted.onError ?? null);
    expect(saved.next ?? null).toBe(wanted.next ?? null);
  });

  it('offers only "keep" while the path is broken', async () => {
    await open({ ...LEGACY, nodes: [{ ...LEGACY.nodes[0]!, options: { path: 'nope' } }, ...LEGACY.nodes.slice(1)] });
    select('c');
    const notice = await screen.findByTestId('legacy-condition');
    expect(within(notice).getAllByRole('button').map((b) => b.textContent)).toEqual([en.condition.actions['error-edge']]);
  });
});

describe('send mail', () => {
  const mail = (options: object = {}): FlowGraph => ({ entry: 'm', nodes: [node('m', 'mail', { options })] });

  it('writes the options the step accepts', async () => {
    await open(mail());
    select('m');
    fireEvent.change(await screen.findByLabelText('Recipients'), { target: { value: 'a@b.example, {{input.email}}' } });
    fireEvent.change(screen.getByLabelText('Subject'), { target: { value: 'Hi' } });
    fireEvent.change(screen.getByLabelText('Text'), { target: { value: 'Hello {{name}}' } });
    fireEvent.change(screen.getByLabelText('Variables (JSON)'), { target: { value: '{"name":{"path":"input.name"}}' } });
    expect(savedNode((await save()).graph, 'm').options).toEqual({
      to: ['a@b.example', '{{input.email}}'], subject: 'Hi', text: 'Hello {{name}}', variables: { name: { path: 'input.name' } },
    });
  });

  it('switching to a template drops the inline text; an empty list says so and links to where one is made', async () => {
    await open(mail({ to: 'a@b.example', subject: 'Hi', text: 'x' }));
    select('m');
    fireEvent.change(await screen.findByLabelText('Content'), { target: { value: 'template' } });
    const list = await screen.findByLabelText('Template');
    expect(await screen.findByText(en.mail.templateNoneHelp, { exact: false })).toBeInTheDocument();
    expect(within(list).getAllByRole('option').map((o) => [o.textContent, (o as HTMLOptionElement).disabled])).toEqual([['No templates yet', true]]);
    expect(screen.getByRole('link', { name: en.mail.templateCreate })).toHaveAttribute('href', '/settings/email');
    expect(savedNode((await save()).graph, 'm').options).toEqual({ to: 'a@b.example', templateKey: '' });
  });

  it('lists templates and keeps a stored key that no longer exists visible', async () => {
    replies['GET /email/templates'] = { body: { data: [{ id: 't1', key: 'notice', name: 'Notice', enabled: true }] } };
    await open(mail({ to: 'a@b.example', templateKey: 'gone' }));
    select('m');
    await screen.findByRole('option', { name: 'Notice (notice)' });
    expect(screen.getByLabelText('Template')).toHaveDisplayValue('gone (not found)');
    fireEvent.change(screen.getByLabelText('Template'), { target: { value: 'notice' } });
    expect(savedNode((await save()).graph, 'm').options).toEqual({ to: 'a@b.example', templateKey: 'notice' });
  });

  it('says when sending is off, and warns about a mail without a body', async () => {
    replies['GET /flows/doctor'] = { body: { data: { checks: [{ id: 'mail.flag', status: 'off', detail: { released: true } }] } } };
    await open(mail({ to: 'a@b.example', subject: 'old' }));
    select('m');
    expect(await screen.findByTestId('mail-off')).toHaveTextContent('flows.mail');
    expect(screen.getByTestId('node-warnings')).toHaveTextContent(en.warnings.MAIL_BODY_MISSING);
  });

  it('reads recipients the way the step does', () => {
    expect([parseRecipients(''), parseRecipients('a@b.co, '), parseRecipients('a@b.co,c@d.co')]).toEqual(['', 'a@b.co', ['a@b.co', 'c@d.co']]);
  });
});

describe('versions', () => {
  it('a save names the version it is based on, then the one it made', async () => {
    const stored = (updatedAt: string) => ({ body: { data: { id: 'f1', name: 'Flow', status: 'draft', triggerType: 'manual', graph: LEGACY, updatedAt } } });
    replies['GET /flows/f1'] = () => stored(sent.length > 0 ? V2 : V1);
    await open(LEGACY);
    expect((await save()).baseUpdatedAt).toBe(V1);
    await waitFor(() => expect(screen.getByRole('button', { name: /Save Flow/ })).toBeEnabled());
    expect((await save()).baseUpdatedAt).toBe(V2);
  });

  it('a conflict keeps the canvas, says why, and reloads on request', async () => {
    replies['PATCH /flows/f1'] = { status: 409, body: { errors: [{ code: 'FLOW_VERSION_CONFLICT', message: 'raw' }] } };
    await open(LEGACY);
    fireEvent.change(screen.getByLabelText('Flow name'), { target: { value: 'Mine' } });
    await save();
    expect(await screen.findByText(en.save.conflict, { exact: false })).toBeInTheDocument();
    expect(screen.getByLabelText('Flow name')).toHaveValue('Mine');
    fireEvent.click(screen.getByRole('button', { name: en.save.reload }));
    await waitFor(() => expect(screen.getByLabelText('Flow name')).toHaveValue('Flow'));
    expect(screen.queryByText(en.save.conflict, { exact: false })).toBeNull();
  });

  it('lists earlier versions and goes back to one only after a yes', async () => {
    replies['GET /flows/f1/revisions'] = { body: { data: [{ id: 'r1', reason: 'upgrade', authorType: 'agent', createdAt: V1 }] } };
    replies['POST /flows/f1/revisions/r1/revert'] = { body: { data: {} } };
    const answer = vi.fn(() => false);
    vi.stubGlobal('confirm', answer);
    await open(LEGACY);
    fireEvent.click(screen.getByRole('button', { name: en.revisions.tab }));
    expect(await screen.findByText(en.revisions.before.upgrade)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: en.revisions.revert }));
    expect(sent).toEqual([]);
    answer.mockReturnValue(true);
    fireEvent.click(screen.getByRole('button', { name: en.revisions.revert }));
    await waitFor(() => expect(sent).toEqual([{ method: 'POST', path: '/flows/f1/revisions/r1/revert', body: { baseUpdatedAt: V1 } }]));
  });

  it('explains an empty history', async () => {
    replies['GET /flows/f1/revisions'] = { body: { data: [] } };
    await open(LEGACY);
    fireEvent.click(screen.getByRole('button', { name: en.revisions.tab }));
    expect(await screen.findByText(en.revisions.empty)).toBeInTheDocument();
  });
});

it('names skipped steps in a run', () => {
  expect(skippedSteps({ previous: { skipped: true }, m: { skipped: true, code: 'FLOW_MAIL_DISABLED' }, x: { ok: true }, y: null })).toEqual([
    { nodeId: 'm', code: 'FLOW_MAIL_DISABLED' },
  ]);
});

it('has the same strings and variables in both languages', () => {
  const flat = (value: unknown, path = ''): string[] =>
    typeof value === 'string'
      ? [`${path}:${[...value.matchAll(/\{\{\w+\}\}/g)].map((m) => m[0]).sort().join()}`]
      : Object.entries(value as object).flatMap(([key, child]) => flat(child, `${path}.${key}`));
  expect(flat(vi_)).toEqual(flat(en));
});
