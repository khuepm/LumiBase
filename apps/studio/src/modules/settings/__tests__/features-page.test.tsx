// @vitest-environment jsdom
/** Settings → Features: catalog, the change dialog (preflight, required reason), check and history with undo. */
import type { FeatureChangeView, FeatureSwitchView, FeatureView } from '@lumibase/contracts/feature-catalog';
import { LumiError } from '@lumibase/sdk';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import en from '@/locales/en/feature-catalog.json';
import vi_ from '@/locales/vi/feature-catalog.json';

const rawRequest = vi.fn();
vi.mock('@/lib/api', () => ({ getApiClient: () => ({ rawRequest }), getActiveSite: () => 'site-a' }));

import { FeaturesPage } from '../features-page';

const BASE = '/api/v1/system/feature-catalog';
const flag = (over: Partial<FeatureSwitchView>): FeatureSwitchView => ({
  key: 'greeter', description: 'Greets.', stage: 'ga', released: true, releasedBy: 'stage', enabled: false, enabledBy: 'site-default',
  siteValue: null, organizationValue: null, siteToggle: true, humanOnly: false, agentProposable: true, ...over,
});
const feature = (over: Partial<FeatureView>): FeatureView => ({
  key: 'greeter', title: 'Greeter', description: 'Greets visitors.', owner: '#1', schemaVersion: 1, docs: 'x.md', enabled: false,
  flag: flag({}), subFlags: [], config: [], dependsOn: [], disable: { effect: 'Nobody is greeted.', retainsData: true }, ...over,
});
const row = (over: Partial<FeatureChangeView>): FeatureChangeView => ({
  id: 'c1', featureKey: 'greeter', kind: 'change', source: 'rest_catalog', reason: 'why not', actorType: 'user', requestedByAgent: null,
  revertsChangeId: null, createdAt: '2026-12-24T10:00:00.000Z', targets: [{ type: 'flag', key: 'greeter', before: null, after: true }], ...over,
});

let features: FeatureView[], pages: Record<string, { data: FeatureChangeView[]; meta: { nextCursor: string | null } }>;
let answers: Record<string, unknown>;
const posted = (path: string) => rawRequest.mock.calls.filter(([p, init]) => p === `${BASE}${path}` && init?.method === 'POST').map(([, init]) => JSON.parse(init.body));

function renderPage() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(<QueryClientProvider client={qc}><FeaturesPage /></QueryClientProvider>);
}

beforeEach(() => {
  features = [feature({})];
  pages = { '': { data: [], meta: { nextCursor: null } } };
  answers = { '/features/greeter/preflight': { ok: true, findings: [], fingerprint: 'f'.repeat(64) } };
  rawRequest.mockReset().mockImplementation(async (path: string) => {
    const rest = path.slice(BASE.length);
    if (rest === '') return { data: features };
    if (rest.startsWith('/changes') && !rest.endsWith('/rollback')) return pages[rest.split('cursor=')[1] ?? ''];
    const answer = answers[rest];
    if (answer instanceof Error) throw answer;
    return { data: answer ?? {} };
  });
});
afterEach(cleanup);

describe('FeaturesPage', () => {
  it('shows switches with their source, locks what the site cannot switch, and marks what only a person may change', async () => {
    features = [
      feature({ subFlags: [flag({ key: 'greeter.gate', humanOnly: true, enabled: true, enabledBy: 'site' }), flag({ key: 'greeter.dark', released: false, enabledBy: 'release' })],
        config: [{ id: 'pause', description: 'Minutes.', value: 60, isDefault: true, agentProposable: false }] }),
      feature({ key: 'core', title: 'Core', flag: null, enabled: true }),
    ];
    renderPage();
    const card = await screen.findByRole('listitem', { name: 'Greeter' });
    const dark = within(card).getByRole('checkbox', { name: 'Switch on greeter.dark' }) as HTMLInputElement;
    expect(dark.disabled).toBe(true);
    expect(document.getElementById(dark.getAttribute('aria-describedby')!)!.textContent).toBe(en.notReleased);
    expect((within(card).getByRole('checkbox', { name: 'Switch off greeter.gate' }) as HTMLInputElement).checked).toBe(true);
    expect(within(card).getByText(en.enabledBy.site)).toBeTruthy();
    expect(within(card).getAllByText(en.humanOnly)).toHaveLength(2);
    expect(within(card).getByText('60')).toBeTruthy();
    expect(within(screen.getByRole('listitem', { name: 'Core' })).getByText(en.alwaysOn)).toBeTruthy();
    expect(await screen.findByText(en.historyEmpty)).toBeTruthy();
  });

  it('switches a feature on only with a reason, and sends the fingerprint of the preflight', async () => {
    renderPage();
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Switch on greeter' }));
    const dialog = screen.getByRole('dialog', { name: 'Switch on greeter' });
    await waitFor(() => expect(posted('/features/greeter/preflight')).toEqual([{ change: { flags: { greeter: true } } }]));
    const confirm = within(dialog).getByRole('button', { name: en.confirm }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.change(within(dialog).getByLabelText(en.reason), { target: { value: '   ' } });
    expect(confirm.disabled).toBe(true);
    fireEvent.change(within(dialog).getByLabelText(en.reason), { target: { value: 'Asked for' } });
    await waitFor(() => expect(confirm.disabled).toBe(false));
    fireEvent.click(confirm);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(posted('/features/greeter/changes')).toEqual([{ flags: { greeter: true }, reason: 'Asked for', expectedFingerprint: 'f'.repeat(64) }]);
  });

  it('shows what blocks a change and does not let it through', async () => {
    answers['/features/greeter/preflight'] = {
      ok: false, fingerprint: 'f'.repeat(64),
      findings: [{ code: 'ENV_MISSING', severity: 'blocker', message: 'GREETER_URL is not set.', check: 'core.env', remediation: { actor: 'operator', hint: 'Set it.' } }],
    };
    renderPage();
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Switch on greeter' }));
    expect(await screen.findByText('GREETER_URL is not set.', { exact: false })).toBeTruthy();
    fireEvent.change(screen.getByLabelText(en.reason), { target: { value: 'x' } });
    expect((screen.getByRole('button', { name: en.confirm }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('checks a feature on request', async () => {
    answers['/features/greeter/verify'] = { ok: true, findings: [], checkedAt: '' };
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: en.verify }));
    expect(await screen.findByText(en.verifyOk)).toBeTruthy();
  });

  it('undoes a change with a reason, says why it could not, and pages through the history', async () => {
    pages = {
      '': { data: [row({ id: 'c3', kind: 'rollback', revertsChangeId: 'c2' }), row({ id: 'c2' })], meta: { nextCursor: 'c2' } },
      c2: { data: [row({ id: 'c1', requestedByAgent: 'copilot', targets: [{ type: 'config', id: 'pause', settingsKey: 'g', field: 'p', after: null }] })], meta: { nextCursor: null } },
    };
    answers['/changes/c1/rollback'] = new LumiError(409, { errors: [{ code: 'ROLLBACK_CONFLICT', message: 'It has changed since.' }] });
    renderPage();
    expect(await screen.findByText(en.rolledBack)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: en.more }));
    // Config `null` is a value; nothing stored is something else.
    expect(await screen.findByText(/not set → null/)).toBeTruthy();
    expect(screen.getByText(/proposed by the agent copilot/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: en.more })).toBeNull();

    fireEvent.click(screen.getAllByRole('button', { name: en.rollback }).at(-1)!);
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText(/null → not set/)).toBeTruthy();
    fireEvent.change(within(dialog).getByLabelText(en.reason), { target: { value: 'mistake' } });
    fireEvent.click(within(dialog).getByRole('button', { name: en.confirm }));
    expect((await within(dialog).findByRole('alert')).textContent).toBe('It has changed since.');
    expect(posted('/changes/c1/rollback')).toEqual([{ reason: 'mistake' }]);
  });

  it('tells a member that the page is for admins', async () => {
    rawRequest.mockRejectedValue(new LumiError(403, { errors: [{ code: 'FORBIDDEN', message: 'no' }] }));
    renderPage();
    expect(await screen.findByText(en.forbidden)).toBeTruthy();
  });

  // @covers feature-lifecycle 11.4
  it('says that the features could not be loaded, and shows neither a list nor a history', async () => {
    rawRequest.mockRejectedValue(new LumiError(500, { errors: [{ code: 'INTERNAL', message: 'boom' }] }));
    renderPage();
    expect(await screen.findByText(en.error)).toBeTruthy();
    expect(screen.queryByText(en.loading)).toBeNull();
    expect(screen.queryByText(en.forbidden)).toBeNull();
    expect(screen.queryByRole('list')).toBeNull();
    expect(screen.queryByText(en.history)).toBeNull();
    expect(screen.queryByText('boom')).toBeNull();
  });

  // @covers feature-lifecycle 11.4
  it('tells a history that could not be loaded from one that is empty', async () => {
    const answer = rawRequest.getMockImplementation()!;
    rawRequest.mockImplementation(async (path: string, init?: unknown) => {
      if (path.startsWith(`${BASE}/changes`)) throw new LumiError(500, { errors: [{ code: 'INTERNAL', message: 'boom' }] });
      return answer(path, init);
    });
    renderPage();
    expect(await screen.findByText(en.historyError)).toBeTruthy();
    expect(screen.queryByText(en.historyEmpty)).toBeNull();
    expect(screen.getByRole('listitem', { name: 'Greeter' })).toBeTruthy();
  });

  // @covers feature-lifecycle 11.4
  it('shows an empty history as text, and no dropdown without values', async () => {
    renderPage();
    expect(await screen.findByText(en.historyEmpty)).toBeTruthy();
    expect(screen.queryByRole('button', { name: en.rollback })).toBeNull();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Switch on greeter' }));
    await screen.findByRole('dialog');
    for (const select of document.querySelectorAll('select, [role="listbox"], [role="menu"], [role="combobox"]')) {
      expect(select.querySelectorAll('option, [role="option"], [role="menuitem"]').length).toBeGreaterThan(0);
    }
  });

  it('has the same strings in every language', () => {
    const paths = (node: object, at = ''): string[] =>
      Object.entries(node).flatMap(([key, value]) => (typeof value === 'string' ? [`${at}${key}`] : paths(value, `${at}${key}.`)));
    expect(paths(vi_)).toEqual(paths(en));
  });
});
