// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import i18next from 'i18next';
import { I18nextProvider, initReactI18next } from 'react-i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import enBundle from '@/locales/en/mission-control.json';
import viBundle from '@/locales/vi/mission-control.json';

/**
 * Composing an intent on a site without collections: the create-collection
 * panel comes first, and every other state of the picker says what it is.
 */

const schema = vi.hoisted(() => ({ listCollections: vi.fn(), createCollection: vi.fn() }));
const permissions = vi.hoisted(() => ({ me: vi.fn() }));

vi.mock('../api', () => ({
  missionControlApi: { compileIntent: vi.fn(), createIntent: vi.fn() },
}));
vi.mock('@/lib/api', () => ({ getApiClient: () => ({ schema, permissions }) }));
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => vi.fn() }));

import { IntentComposer } from '../intent-composer';

const ARTICLES = { name: 'articles', label: 'Articles' };
const onClose = vi.fn();

function newClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
}

function renderComposer(client = newClient()) {
  render(
    <QueryClientProvider client={client}>
      <IntentComposer onClose={onClose} />
    </QueryClientProvider>,
  );
}

const grant = (bundle: { admin?: boolean; byKey?: Record<string, unknown> }) =>
  permissions.me.mockResolvedValue({ data: { admin: false, byKey: {}, ...bundle } });

const composer = () =>
  screen.getByRole('dialog', { name: /compose a content intent/i, hidden: true });
const findPanel = () => screen.findByRole('dialog', { name: /new collection/i });
const queryPanel = () => screen.queryByRole('dialog', { name: /new collection/i });
const describeBox = () => screen.getByLabelText(/describe the desired state/i);
const reopenButton = () => screen.findByRole('button', { name: /^create a collection$/i });

/**
 * The panel's key handler and its initial focus are both set in effects, which
 * may land after the dialog is in the DOM (slower on Node 22). Focus inside the
 * panel is the signal that they have, so wait for it before pressing a key.
 */
async function findFocusedPanel() {
  const panel = await findPanel();
  await waitFor(() => expect(panel.contains(document.activeElement)).toBe(true));
  return panel;
}

/** Lets pending queries and effects settle before asserting an absence. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

async function createInPanel(name: string) {
  const panel = within(await findPanel());
  fireEvent.change(panel.getByLabelText(/machine name/i), { target: { value: name } });
  for (let step = 1; step < 5; step++) fireEvent.click(panel.getByRole('button', { name: /next/i }));
  fireEvent.click(panel.getByRole('button', { name: /^create collection$/i }));
}

beforeEach(() => {
  schema.listCollections.mockResolvedValue({ data: [] });
  schema.createCollection.mockImplementation(async (input: { name: string }) => {
    const created = { ...input, id: `col_${input.name}` };
    schema.listCollections.mockResolvedValue({ data: [created] });
    return { data: created };
  });
  grant({ admin: true });
});

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

describe('IntentComposer on a site without collections', () => {
  it('opens the create-collection panel first and says why', async () => {
    renderComposer();
    const panel = await findPanel();
    expect(panel).toHaveTextContent(/an intent needs a collection/i);
    expect(panel).toContainElement(document.activeElement as HTMLElement);
    expect(composer()).toHaveAttribute('inert');
  });

  it('accepts the schema:create grant without admin', async () => {
    grant({ byKey: { 'schema::schema:create': {} } });
    renderComposer();
    expect(await findPanel()).toBeInTheDocument();
  });

  it('shows a loading picker, not the panel, while collections load', async () => {
    schema.listCollections.mockReturnValue(new Promise(() => {}));
    renderComposer();
    expect(screen.getByLabelText(/^collection$/i)).toBeDisabled();
    expect(screen.getByRole('option', { name: /loading collections/i })).toBeInTheDocument();
    await settle();
    expect(queryPanel()).toBeNull();
  });

  it('does not open the panel while permissions are still loading', async () => {
    permissions.me.mockReturnValue(new Promise(() => {}));
    renderComposer();
    await settle();
    expect(queryPanel()).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent(/loading/i);
  });

  it('offers manual entry and a retry when the request fails', async () => {
    schema.listCollections.mockRejectedValueOnce(new Error('boom'));
    schema.listCollections.mockResolvedValue({ data: [ARTICLES] });
    renderComposer();
    expect(await screen.findByRole('alert')).toHaveTextContent(/could not be loaded/i);
    expect(screen.getByPlaceholderText(/collection name/i)).toBeEnabled();
    expect(queryPanel()).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /try again/i }));
    expect(await screen.findByRole('option', { name: 'Articles' })).toBeInTheDocument();
  });

  it('never shows the panel when the site has collections', async () => {
    schema.listCollections.mockResolvedValue({ data: [ARTICLES] });
    renderComposer();
    await screen.findByRole('option', { name: 'Articles' });
    await settle();
    expect(queryPanel()).toBeNull();
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('ignores a cached empty list that a refresh replaces', async () => {
    const client = newClient();
    client.setQueryData(['collections'], []);
    schema.listCollections.mockResolvedValue({ data: [ARTICLES] });
    renderComposer(client);
    await screen.findByRole('option', { name: 'Articles' });
    expect(queryPanel()).toBeNull();
  });

  it('preselects the created collection and keeps the typed text', async () => {
    renderComposer();
    await findFocusedPanel();
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    fireEvent.change(describeBox(), { target: { value: 'posts stay fresh' } });
    fireEvent.click(await reopenButton());

    await createInPanel('posts');

    const select = await screen.findByLabelText(/^collection$/i);
    await waitFor(() => expect(select).toHaveValue('posts'));
    expect(queryPanel()).toBeNull();
    expect(describeBox()).toHaveValue('posts stay fresh');
    expect(select).toHaveFocus();
    expect(composer()).not.toHaveAttribute('inert');
    expect(screen.getByRole('button', { name: /compile to rules/i })).toBeEnabled();
    // First load, then the refresh after creating.
    await waitFor(() => expect(schema.listCollections).toHaveBeenCalledTimes(2));
  });

  it('keeps the panel open with the error when creation fails', async () => {
    schema.createCollection.mockRejectedValue(new Error('Name is taken'));
    renderComposer();
    await createInPanel('posts');
    expect(await screen.findByText('Name is taken')).toBeInTheDocument();
    expect(queryPanel()).toBeInTheDocument();
  });

  it.each([
    ['Escape', (_: HTMLElement) => fireEvent.keyDown(document.activeElement!, { key: 'Escape' })],
    ['the close button', (panel: HTMLElement) =>
      fireEvent.click(within(panel).getByRole('button', { name: /close create collection/i }))],
    ['Cancel', (panel: HTMLElement) =>
      fireEvent.click(within(panel).getByRole('button', { name: /^cancel$/i }))],
    ['a backdrop click', (panel: HTMLElement) => fireEvent.mouseDown(panel.parentElement!)],
  ])('closes only the panel with %s, then offers to reopen it', async (_how, dismiss) => {
    renderComposer();
    dismiss(await findFocusedPanel());

    const reopen = await reopenButton();
    await settle();
    expect(queryPanel()).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(reopen).toHaveFocus();
    expect(screen.getByRole('status')).toHaveTextContent(/no collections yet/i);
    expect(screen.queryByLabelText(/^collection$/i)).toBeNull();
    expect(describeBox()).toBeEnabled();

    fireEvent.click(reopen);
    expect(await findPanel()).toBeInTheDocument();
  });

  it('cancels the backdrop mousedown, whose default would take focus back from the composer', async () => {
    renderComposer();
    const panel = await findPanel();
    // `fireEvent` returns false when the default was prevented.
    expect(fireEvent.mouseDown(panel.parentElement!)).toBe(false);
  });

  it('stays open on a click inside the panel and keeps Tab inside it', async () => {
    renderComposer();
    const panel = await findPanel();
    fireEvent.mouseDown(within(panel).getByLabelText(/machine name/i));
    expect(queryPanel()).toBeInTheDocument();

    const first = within(panel).getByRole('button', { name: /close create collection/i });
    const last = within(panel).getByRole('button', { name: /^cancel$/i }); // Next is disabled
    last.focus();
    fireEvent.keyDown(last, { key: 'Tab' });
    expect(first).toHaveFocus();
    fireEvent.keyDown(first, { key: 'Tab', shiftKey: true });
    expect(last).toHaveFocus();
  });

  it('explains instead of showing a form the user may not submit', async () => {
    grant({ byKey: { 'schema::schema:read': {} } });
    renderComposer();
    expect(await screen.findByText(/your role cannot create them/i)).toBeInTheDocument();
    await settle();
    expect(queryPanel()).toBeNull();
    expect(screen.queryByRole('button', { name: /^create a collection$/i })).toBeNull();
  });

  it('says so and retries when permissions cannot be checked', async () => {
    permissions.me.mockRejectedValueOnce(new Error('boom'));
    renderComposer();
    expect(await screen.findByText(/permissions could not be checked/i)).toBeInTheDocument();
    expect(queryPanel()).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /try again/i }));
    expect(await findPanel()).toBeInTheDocument();
  });

  it('fills the new collection into raw JSON and leaves the rest alone', async () => {
    renderComposer();
    await findFocusedPanel();
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    fireEvent.click(await screen.findByRole('button', { name: /raw json/i }));
    const raw = () => screen.getByLabelText(/raw intent json/i) as HTMLTextAreaElement;
    const typed = { ...JSON.parse(raw().value), name: 'Fresh posts' };
    fireEvent.change(raw(), { target: { value: JSON.stringify(typed) } });

    fireEvent.click(await reopenButton());
    await createInPanel('posts');

    await waitFor(() => expect(JSON.parse(raw().value)).toEqual({ ...typed, collection: 'posts' }));
    expect(raw()).toHaveFocus();
    fireEvent.click(screen.getByRole('button', { name: /back to form/i }));
    expect(await screen.findByLabelText(/^collection$/i)).toHaveValue('posts');
  });

  it('keeps unfinished raw JSON untouched when a collection is created', async () => {
    renderComposer();
    await findFocusedPanel();
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    fireEvent.click(await screen.findByRole('button', { name: /raw json/i }));
    fireEvent.change(screen.getByLabelText(/raw intent json/i), { target: { value: '{ "name": ' } });
    fireEvent.click(await reopenButton());
    await createInPanel('posts');
    await waitFor(() => expect(queryPanel()).toBeNull());
    expect(screen.getByLabelText(/raw intent json/i)).toHaveValue('{ "name": ');
  });
});

describe('mission-control locale bundles', () => {
  it('have the same keys in every shipped locale', () => {
    const keys = (node: object, prefix = ''): string[] =>
      Object.entries(node).flatMap(([k, v]) =>
        typeof v === 'object' ? keys(v, `${prefix}${k}.`) : [`${prefix}${k}`],
      );
    expect(keys(viBundle)).toEqual(keys(enBundle));
  });

  it('render in the active language', async () => {
    const i18n = i18next.createInstance();
    await i18n.use(initReactI18next).init({ lng: 'vi', fallbackLng: 'en', resources: {} });
    grant({});
    render(
      <I18nextProvider i18n={i18n}>
        <QueryClientProvider client={newClient()}>
          <IntentComposer onClose={onClose} />
        </QueryClientProvider>
      </I18nextProvider>,
    );
    expect(await screen.findByText(viBundle.intentComposer.collections.noPermission)).toBeInTheDocument();
  });
});
