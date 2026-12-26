// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import en from '@/locales/en/forms.json';
import vi_ from '@/locales/vi/forms.json';

/** Settings → Forms (#924): builder, inbox, masking, export, rights. */

const rawRequest = vi.hoisted(() => vi.fn());
const rawFetch = vi.hoisted(() => vi.fn());
const rights = vi.hoisted(() => ({ denied: new Set<string>() }));
vi.mock('@/lib/api', () => ({ getApiClient: () => ({ rawRequest, rawFetch }) }));
vi.mock('@/lib/use-permissions', () => ({ usePermissions: () => ({ can: (c: string, a: string) => !rights.denied.has(`${c}:${a}`) }) }));

import { LumiError } from '@lumibase/sdk';
import { FormCreateSchema } from '@lumibase/contracts/schemas';
import { FormsPage } from '../forms-page';
import { kindOf, newField, withKind, FIELD_KINDS } from '../forms-api';

const FORM = {
  id: 'f1',
  ...FormCreateSchema.parse({
    key: 'contact',
    name: 'Contact us',
    status: 'active',
    fields: [
      { name: 'name', type: 'string', interface: 'input', label: 'Your name', required: true },
      { name: 'email', type: 'string', interface: 'input', label: 'Email', classification: 'pii', validation: { rules: [{ rule: 'email' }] } },
    ],
  }),
  updatedAt: '2026-01-01T00:00:00.000Z',
};
const submission = (over: Record<string, unknown> = {}) => ({
  id: 's1',
  status: 'received',
  data: { name: 'Ada', email: '[masked]' },
  sensitiveFields: ['email'],
  masked: true,
  unreadable: false,
  consent: { accepted: true, version: 2 },
  flags: [],
  notify: { status: 'failed', attempts: 5, error: 'mailbox full' },
  createdAt: '2026-01-02T00:00:00.000Z',
  ...over,
});

let forms: unknown[];
let excluded: string[] = [];
let notify: Record<string, unknown> | null = null;
function route(path: string, init?: RequestInit) {
  if (path === '/api/v1/forms') return init?.method === 'POST' ? { data: { ...FORM, ...JSON.parse(String(init.body)), id: 'f2', fields: [] } } : { data: forms, meta: { counts: { f1: { received: 2, processed: 1, spam: 9 } } } };
  if (path === '/api/v1/forms/f1' && init?.method === 'PATCH') return { data: { ...FORM, ...JSON.parse(String(init.body)) } };
  if (path === '/api/v1/forms/f1/notify-recipients') return { data: { excluded } };
  if (path.startsWith('/api/v1/forms/f1/submissions?')) {
    const q = new URLSearchParams(path.split('?')[1]);
    const row = q.get('reveal') ? submission({ masked: false, data: { name: 'Ada', email: 'ada@example.com' } }) : submission(notify ? { notify } : {});
    return { data: [q.get('status') === 'spam' ? submission({ status: 'spam', flags: ['honeypot'] }) : row], meta: { nextCursor: null, counts: { received: 1, spam: 1 } } };
  }
  return { data: {} };
}

const renderPage = () =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <FormsPage />
    </QueryClientProvider>,
  );
const open = async () => {
  renderPage();
  fireEvent.click(await screen.findByText('Contact us'));
};
const openInbox = async () => {
  await open();
  fireEvent.click(screen.getByRole('tab', { name: 'Answers' }));
  fireEvent.click(await screen.findByRole('button', { name: /^Open answer from/ }));
  return within(screen.getByRole('region', { name: 'Answer' }));
};
const calls = (method: string) => rawRequest.mock.calls.filter((c) => c[1]?.method === method);

beforeEach(() => {
  forms = [FORM];
  rights.denied.clear();
  rawFetch.mockReset();
  rawRequest.mockReset();
  excluded = [];
  notify = null;
  rawRequest.mockImplementation(async (path: string, init?: RequestInit) => route(path, init));
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('form builder', () => {
  it('creates a form with a key taken from its name', async () => {
    forms = [];
    renderPage();
    expect(await screen.findByText('No forms yet.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'New form' }));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Đăng ký sự kiện' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create form' }));
    await waitFor(() => expect(calls('POST')).toHaveLength(1));
    expect(JSON.parse(calls('POST')[0]![1].body)).toEqual({ name: 'Đăng ký sự kiện', key: 'dang-ky-su-kien' });
  });

  it('adds, reorders and saves questions, and previews them', async () => {
    await open();
    fireEvent.click(screen.getByRole('button', { name: 'Add question' }));
    const card = within(screen.getByRole('group', { name: 'Question 3' }));
    fireEvent.change(card.getByLabelText('Label'), { target: { value: 'Topic' } });
    fireEvent.change(card.getByLabelText('Answer type'), { target: { value: 'dropdown' } });
    const preview = within(screen.getByRole('region', { name: 'Preview' }));
    expect((preview.getByLabelText('Topic') as HTMLSelectElement).disabled).toBe(true);
    expect(card.getByText('No choices yet. Add at least one.')).toBeTruthy();
    fireEvent.click(card.getByRole('button', { name: 'Add choice' }));
    fireEvent.change(card.getByLabelText('Text of choice 1'), { target: { value: 'Sales' } });
    expect(preview.getByRole('option', { name: 'Sales' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Move Topic up' }));
    fireEvent.change(screen.getByLabelText(/^Email these people/), { target: { value: 'ops@example.com\n\n' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls('PATCH')).toHaveLength(1));
    const body = JSON.parse(calls('PATCH')[0]![1].body);
    expect(body.fields.map((f: { label: string }) => f.label)).toEqual(['Your name', 'Topic', 'Email']);
    expect(body.fields[1]).toMatchObject({ interface: 'select-dropdown', options: { choices: [{ value: 'choice_1', text: 'Sales' }] } });
    expect(body.settings.notifyEmails).toEqual(['ops@example.com']);
    expect(await screen.findByText('Saved.')).toBeTruthy();
  });

  it('shows what is wrong and sends nothing', async () => {
    await open();
    fireEvent.click(screen.getByRole('button', { name: 'Add question' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect((await screen.findByRole('alert')).textContent).toContain('fields.2.label');
    expect(calls('PATCH')).toHaveLength(0);
  });

  it('offers only answer types the server accepts, and keeps email personal', () => {
    for (const kind of FIELD_KINDS) {
      const field = { ...withKind({ ...newField([]), label: 'Q' }, kind) };
      if (field.options.choices) field.options = { ...field.options, choices: [{ value: 'a', text: 'A' }] };
      const parsed = FormCreateSchema.safeParse({ key: 'k', name: 'K', fields: [field] });
      expect(parsed.error?.issues ?? [], kind).toEqual([]);
      expect(kindOf(parsed.data!.fields[0]!)).toBe(kind);
    }
    expect(withKind(newField([]), 'email').classification).toBe('pii');
  });

  it('names the recipients on the form who get no email, and says nothing when all do', async () => {
    forms = [{ ...FORM, settings: { ...FORM.settings, notifyEmails: ['ops@example.com', 'gone@elsewhere.example'] } }];
    excluded = ['gone@elsewhere.example'];
    await open();
    const note = within(await screen.findByRole('note'));
    expect(note.getByText(/^No email goes to these addresses/)).toBeTruthy();
    expect(note.getByText('gone@elsewhere.example')).toBeTruthy();
    expect(note.queryByText('ops@example.com')).toBeNull();
  });

  it('does not ask about recipients for a form that has none', async () => {
    await open();
    await screen.findByLabelText(/^Email these people/);
    expect(rawRequest.mock.calls.filter((c) => String(c[0]).endsWith('/notify-recipients'))).toHaveLength(0);
    expect(screen.queryByRole('note')).toBeNull();
  });

  it('is read-only without the right to change forms', async () => {
    rights.denied = new Set(['lumibase_forms:update', 'lumibase_forms:delete', 'lumibase_form_submissions:read']);
    await open();
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).matches(':disabled')).toBe(true);
    expect(screen.queryByRole('button', { name: 'Delete form' })).toBeNull();
    expect(screen.queryByRole('tab', { name: 'Answers' })).toBeNull();
  });
});

describe('answers inbox', () => {
  it('says how many recipients were left out of a sent email, in the reader\'s language', async () => {
    notify = { status: 'sent', attempts: 1, error: null, leftOut: 2 };
    const detail = await openInbox();
    expect(detail.getByText('Email sent')).toBeTruthy();
    expect(detail.getByText(/not an active Studio user of this site\): 2$/)).toBeTruthy();
  });

  it('hides personal data and offers no way to show it without the right', async () => {
    rights.denied = new Set(['lumibase_form_submissions:read_decrypted', 'lumibase_form_submissions:update', 'lumibase_form_submissions:delete']);
    const detail = await openInbox();
    expect(detail.getByText('Ada')).toBeTruthy();
    expect(detail.getByText('Hidden')).toBeTruthy();
    expect(detail.getByText('Email failed: mailbox full')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Show personal data' })).toBeNull();
    expect(detail.queryAllByRole('button')).toHaveLength(0);
  });

  it('shows personal data on request, and hides it again', async () => {
    await openInbox();
    fireEvent.click(screen.getByRole('button', { name: 'Show personal data' }));
    expect(await screen.findByText('ada@example.com')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Hide personal data' }));
    await waitFor(() => expect(screen.queryByText('ada@example.com')).toBeNull());
  });

  it('marks, filters spam and deletes', async () => {
    const detail = await openInbox();
    fireEvent.click(detail.getByRole('button', { name: 'Mark as done' }));
    await waitFor(() => expect(calls('PATCH')).toHaveLength(1));
    expect(calls('PATCH')[0]).toEqual(['/api/v1/forms/f1/submissions/s1', { method: 'PATCH', body: '{"status":"processed"}' }]);
    fireEvent.click(screen.getByRole('tab', { name: /^Spam/ }));
    expect(await screen.findByText('filled a hidden field')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Not spam' }));
    await waitFor(() => expect(calls('PATCH')).toHaveLength(2));
    vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(calls('DELETE')).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(calls('DELETE')).toHaveLength(1));
  });

  it('exports what is on screen: masked unless revealed', async () => {
    rawFetch.mockResolvedValue(new Response('x'));
    URL.createObjectURL = vi.fn(() => 'blob:x');
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    await openInbox();
    fireEvent.click(screen.getByRole('button', { name: 'Export CSV' }));
    await waitFor(() => expect(rawFetch).toHaveBeenCalledWith('/api/v1/forms/f1/submissions/export?status=received&format=csv'));
  });

  it('says so when the server refuses', async () => {
    rawRequest.mockRejectedValue(new LumiError(403, { errors: [] }));
    renderPage();
    expect((await screen.findByRole('alert')).textContent).toContain('You do not have access to forms');
  });
});

it('has the same strings in both languages', () => {
  const keys = (o: object, p = ''): string[] => Object.entries(o).flatMap(([k, v]) => (typeof v === 'object' ? keys(v, `${p}${k}.`) : [`${p}${k}`]));
  expect(keys(vi_)).toEqual(keys(en));
});
