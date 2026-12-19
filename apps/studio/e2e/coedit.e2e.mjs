/**
 * Field co-editing — real-stack, two-browser e2e (epic #854, #917).
 *
 * Two Chromium contexts (two separate people: own storage, own realtime
 * socket) open the same item and type into the same `richtext` field at the
 * same time. Both editors must end up showing both people's text, and the
 * item stored in the CMS must hold it after a checkpoint. Then (#917):
 *
 *   - a remote cursor is drawn where the other person's caret is, out of the
 *     text flow, and stays on its character when text is inserted before it;
 *   - one editor goes offline for 10 s while both keep typing; after
 *     reconnecting both show both edits, each exactly once;
 *   - a third editor whose WebSocket can never open falls back to the normal
 *     save: the field is a plain form field, saved with the item.
 *
 * Unlike `rtl-layout` / `backend-templates`, nothing is faked: this drives a
 * REAL CMS (PostgreSQL + Redis, release flag `co-editing` on) through the
 * Studio served by Vite, whose `/api` proxy (pointed at `COEDIT_E2E_CMS`,
 * with `ws: true`) also carries the realtime WebSocket.
 *
 * Setup the script expects (it does the rest itself):
 *   1. An EMPTY database, migrated (`pnpm db:migrate` + `rls-policies.sql`).
 *   2. A CMS on Node with the co-editing release flag released, e.g. from apps/cms:
 *        DATABASE_URL=postgres://postgres@localhost:5436/lumibase_e2e \
 *        REDIS_URL=redis://127.0.0.1:6390 JWT_SECRET=<32+ chars> PORT=1999 \
 *        LUMIBASE_RUNTIME=docker LUMIBASE_RELEASE_FLAGS=co-editing=on \
 *        npx tsx src/serve.ts
 *   3. Playwright's Chromium (the repo's `playwright` dev dependency).
 *
 * The script completes the setup wizard (or logs in, when `COEDIT_E2E_EMAIL`
 * already exists), creates a `coedit_posts` collection with a `body` rich-text
 * field and one item, opts the default site in to the release flag, then runs
 * the browsers.
 *
 * Usage (from apps/studio):
 *   COEDIT_E2E_CMS=http://127.0.0.1:1999 node e2e/coedit.e2e.mjs
 *   COEDIT_E2E_OUT=/tmp/shots ...   # screenshots on failure
 *   COEDIT_E2E_CHROMIUM=/path/to/chrome-headless-shell ...   # another Chromium build
 */
import { mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const studioRoot = path.resolve(here, '..');
const CMS = (process.env.COEDIT_E2E_CMS ?? 'http://127.0.0.1:1989').replace(/\/+$/, '');
const OUT = path.resolve(process.env.COEDIT_E2E_OUT ?? path.join(studioRoot, 'e2e', 'artifacts'));
const SITE = process.env.COEDIT_E2E_SITE ?? '__default__';
const EMAIL = process.env.COEDIT_E2E_EMAIL ?? 'coedit-e2e@example.test';
const PASSWORD = process.env.COEDIT_E2E_PASSWORD ?? 'Coedit-e2e-Passw0rd!';
const COLLECTION = 'coedit_posts';

/** Mirrors `STANDARD_LOCKOUT_POLICY` (apps/cms setup/policy-codec): `/setup/complete` wants every field. */
const STANDARD_LOCKOUT_POLICY = {
  userMaxFailedAttempts: 5,
  userLockoutDurationSeconds: 900,
  ipMaxFailedAttempts: 20,
  ipLockoutDurationSeconds: 3600,
  lockoutWindowSeconds: 900,
  geoAnomalyEnabled: true,
  timeAnomalyEnabled: false,
  deviceAnomalyEnabled: true,
  anomalyScoreThreshold: 0.7,
  anomalyAction: 'notify_only',
  notifyChannels: ['email'],
  loginStallMs: 500,
};

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function api(method, pathname, { token, body, site = SITE } = {}) {
  const res = await fetch(`${CMS}${pathname}`, {
    method,
    headers: {
      'content-type': 'application/json',
      'x-lumi-site': site,
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = text; }
  return { status: res.status, json };
}

/** Initialize the instance (first run) and log in as its admin. */
async function signIn() {
  const state = await api('GET', '/api/v1/setup/state');
  if (state.json?.state === 'uninitialized') {
    const done = await api('POST', '/api/v1/setup/complete', {
      body: {
        account: { email: EMAIL, password: PASSWORD, firstName: 'Coedit', lastName: 'E2E' },
        adminPath: '/lumi-e2e-coedit',
        policy: STANDARD_LOCKOUT_POLICY,
        project: { defaultLanguage: 'en', siteUrl: 'https://coedit.example.test', displayTitle: 'Co-edit e2e' },
      },
    });
    assert(done.status === 201, `setup/complete: ${done.status} ${JSON.stringify(done.json)}`);
  }
  const login = await api('POST', '/api/v1/auth/login', { body: { email: EMAIL, password: PASSWORD } });
  assert(login.status === 200 && login.json?.data?.token, `login: ${login.status} ${JSON.stringify(login.json)}`);
  return login.json.data.token;
}

/** A collection with a rich-text `body`, one item, and the site opted in to co-editing. */
async function seed(token) {
  const existing = await api('GET', `/api/v1/collections/${COLLECTION}`, { token });
  if (existing.status === 404) {
    const made = await api('POST', '/api/v1/collections', { token, body: { name: COLLECTION, label: 'Co-edit posts' } });
    assert(made.status === 201, `create collection: ${made.status} ${JSON.stringify(made.json)}`);
    for (const field of [
      { name: 'title', type: 'string', interface: 'input' },
      { name: 'body', type: 'richtext', interface: 'richtext' },
    ]) {
      const put = await api('PUT', `/api/v1/collections/${COLLECTION}/fields/${field.name}`, { token, body: field });
      assert(put.status === 200, `field ${field.name}: ${put.status} ${JSON.stringify(put.json)}`);
    }
  }
  const body = { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Shared start.' }] }] };
  const item = await api('POST', `/api/v1/items/${COLLECTION}`, { token, body: { data: { title: 'Two editors', body } } });
  assert(item.status === 201, `create item: ${item.status} ${JSON.stringify(item.json)}`);
  const flag = await api('PUT', '/api/v1/release-flags/site', { token, body: { flags: { 'co-editing': true } } });
  assert(flag.status === 200, `opt in to co-editing: ${flag.status} ${JSON.stringify(flag.json)} (is LUMIBASE_RELEASE_FLAGS=co-editing=on set on the CMS?)`);
  return item.json.data.id;
}

async function startStudio() {
  const { createServer } = await import(require.resolve('vite', { paths: [studioRoot] }));
  const server = await createServer({
    root: studioRoot,
    configFile: path.join(studioRoot, 'vite.config.ts'),
    logLevel: 'warn',
    // `ws: true`: the realtime socket (`/api/v1/realtime`) rides the same proxy.
    server: { port: 0, host: '127.0.0.1', strictPort: false, hmr: false, proxy: { '/api': { target: CMS, changeOrigin: true, ws: true } } },
  });
  await server.listen();
  const address = server.httpServer?.address();
  const port = typeof address === 'object' && address ? address.port : 2026;
  return { server, origin: `http://127.0.0.1:${port}` };
}

async function editor(browser, origin, token, itemId, errors, { noWebSocket = false } = {}) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  if (noWebSocket) {
    // A network that lets HTTP through and never completes a WebSocket handshake.
    await context.addInitScript(() => {
      window.WebSocket = class {
        static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
        readyState = 0;
        constructor() { setTimeout(() => { this.readyState = 3; this.onclose?.({ code: 1006 }); }, 50); }
        send() {}
        close() {}
        addEventListener() {}
        removeEventListener() {}
      };
    });
  }
  await context.addInitScript(({ token: t, site }) => {
    localStorage.setItem('lumibase.dev.token', t);
    localStorage.setItem('lumibase.dev.site', site);
    localStorage.setItem('lumibase.ui-language', 'en');
  }, { token, site: SITE });
  const page = await context.newPage();
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') console.log(`  [browser] ${m.text()}`); });
  try {
    await page.goto(`${origin}/content/${COLLECTION}/${itemId}`, { waitUntil: 'load' });
    if (noWebSocket) {
      await page.getByTestId('coedit-unavailable').waitFor({ timeout: 60_000 });
      const field = page.locator('[contenteditable="true"]').filter({ hasText: 'Shared start.' }).first();
      await field.waitFor({ timeout: 30_000 });
      return { context, page, field };
    }
    await page.getByTestId('coedit-status').waitFor({ timeout: 60_000 });
    await page.waitForFunction(
      () => document.querySelector('[data-testid="coedit-status"]')?.textContent === 'Saved · editing together',
      null,
      { timeout: 30_000 },
    );
    const field = page.locator('[contenteditable="true"]').filter({ hasText: 'Shared start.' }).first();
    await field.waitFor({ timeout: 30_000 });
    return { context, page, field };
  } catch (err) {
    await page.screenshot({ path: path.join(OUT, `coedit-fail-open-${errors.length}-${Date.now()}.png`), fullPage: true }).catch(() => {});
    await context.close().catch(() => {});
    throw err;
  }
}

/** Put the caret at the end of the field's last paragraph and type there. */
async function typeAtEnd(field, text) {
  await field.click();
  await field.press('Control+End');
  await field.pressSequentially(text, { delay: 15 });
}

const SYNCED = 'Saved · editing together';
const statusIs = (side, text, timeout = 30_000) =>
  side.page.waitForFunction((t) => document.querySelector('[data-testid="coedit-status"]')?.textContent === t, text, { timeout });
const docJson = (side) => side.page.evaluate(() => JSON.stringify(document.querySelector('.ProseMirror')?.editor?.getJSON() ?? null));
const count = (haystack, needle) => haystack.split(needle).length - 1;

/** Wait until both editors hold the same document that satisfies `ok`; returns it. */
async function converged(a, b, ok, what) {
  let docA = '';
  let docB = '';
  for (let i = 0; i < 300; i++) {
    [docA, docB] = await Promise.all([docJson(a), docJson(b)]);
    if (docA === docB && ok(docA)) return docA;
    await a.page.waitForTimeout(200);
  }
  throw new Error(`${what}:\nA: ${docA}\nB: ${docB}`);
}

/**
 * Where `side` draws the other person's caret: the text of the caret's
 * paragraph before it, and whether the name label is out of the text flow.
 */
const remoteCaret = (side) =>
  side.page.evaluate(() => {
    const caret = document.querySelector('.ProseMirror .collaboration-carets__caret');
    if (!caret) return null;
    const block = caret.closest('p');
    const range = document.createRange();
    range.setStart(block, 0);
    range.setEndBefore(caret);
    const label = caret.querySelector('.collaboration-carets__label');
    return {
      before: range.toString(),
      labelPosition: label ? getComputedStyle(label).position : null,
      caretWidth: caret.getBoundingClientRect().width,
    };
  });

/** Remote cursors: position, styling, and stability under inserts before them (#917). */
async function remoteCursorScenario(a, b) {
  // Ana's caret at the end of her paragraph.
  await a.page.locator('.ProseMirror p', { hasText: 'From Ana.' }).click();
  await a.field.press('End');
  let seen = null;
  for (let i = 0; i < 100 && !(seen && seen.before === 'From Ana.'); i++) {
    await b.page.waitForTimeout(200);
    seen = await remoteCaret(b);
  }
  assert(seen, 'B never drew a remote caret');
  assert(seen.before === 'From Ana.', `remote caret is after "${seen.before}", expected "From Ana."`);
  assert(seen.labelPosition === 'absolute', `the caret's name label is in the text flow (position: ${seen.labelPosition})`);
  assert(seen.caretWidth <= 3, `the remote caret takes ${seen.caretWidth}px of text width`);

  // Ben inserts at the start of that same paragraph, before Ana's caret.
  await b.page.locator('.ProseMirror p', { hasText: 'From Ana.' }).click();
  await b.field.press('Home');
  await b.field.pressSequentially('Intro: ', { delay: 15 });
  await converged(a, b, (doc) => doc.includes('Intro: From Ana.'), 'the insert before the caret did not converge');
  for (let i = 0; i < 100; i++) {
    seen = await remoteCaret(b);
    if (seen?.before === 'Intro: From Ana.') break;
    await b.page.waitForTimeout(200);
  }
  assert(seen?.before === 'Intro: From Ana.', `after an insert before it, the remote caret is after "${seen?.before}"`);
  // And Ana's own caret is where B draws it: typing lands at the end.
  await a.field.pressSequentially(' Tail.', { delay: 15 });
  await converged(a, b, (doc) => doc.includes('Intro: From Ana. Tail.'), 'typing at the remote caret landed elsewhere');
}

/** 10 s without network while both type; everything merges once, nothing twice (#917). */
async function offlineScenario(a, b) {
  await a.context.setOffline(true);
  await a.page.locator('.ProseMirror p', { hasText: 'From Ana.' }).click();
  await a.field.press('End');
  await a.field.pressSequentially(' Typed-offline-1.', { delay: 20 });
  await b.page.locator('.ProseMirror p', { hasText: 'From Ben.' }).click();
  await b.field.press('End');
  await b.field.pressSequentially(' Typed-online.', { delay: 20 });
  await a.page.waitForFunction(
    () => /Offline/.test(document.querySelector('[data-testid="coedit-status"]')?.textContent ?? ''),
    null,
    { timeout: 20_000 },
  ).catch(() => { throw new Error('the offline editor never said it was offline'); });
  await a.page.waitForTimeout(5_000);
  await a.field.pressSequentially(' Typed-offline-2.', { delay: 20 });
  await a.page.waitForTimeout(5_000);
  const during = await docJson(a);
  assert(during.includes('Typed-offline-1.') && during.includes('Typed-offline-2.'), 'offline typing was not kept in the editor');
  await a.context.setOffline(false);

  const merged = await converged(
    a,
    b,
    (doc) => doc.includes('Typed-offline-2.') && doc.includes('Typed-online.'),
    'after reconnecting the editors did not converge',
  );
  for (const text of ['Typed-offline-1.', 'Typed-offline-2.', 'Typed-online.']) {
    assert(count(merged, text) === 1, `"${text}" appears ${count(merged, text)} times after the reconnect`);
  }
  await statusIs(a, SYNCED, 60_000);
  await statusIs(b, SYNCED, 60_000);
}

/** No realtime channel: the field is a normal form field with the normal save (#917). */
async function fallbackScenario(browser, origin, token, itemId, errors) {
  const c = await editor(browser, origin, token, itemId, errors, { noWebSocket: true });
  try {
    assert((await c.page.getByTestId('coedit-status').count()) === 0, 'a field without realtime still shows a co-editing status');
    await typeAtEnd(c.field, ' Saved-by-form.');
    await c.page.getByRole('button', { name: /^Save/ }).first().click();
    let flat = '';
    for (let i = 0; i < 100; i++) {
      const stored = await api('GET', `/api/v1/items/${COLLECTION}/${itemId}`, { token });
      flat = JSON.stringify(stored.json?.data?.data?.body ?? stored.json?.data?.body ?? null);
      if (flat.includes('Saved-by-form.')) break;
      await c.page.waitForTimeout(200);
    }
    assert(flat.includes('Saved-by-form.'), `the normal save did not store the field: ${flat}`);
  } finally {
    await c.context.close().catch(() => {});
  }
}

async function main() {
  const { chromium } = require('playwright');
  await mkdir(OUT, { recursive: true });
  const token = await signIn();
  const itemId = await seed(token);
  const { server, origin } = await startStudio();
  // `COEDIT_E2E_CHROMIUM`: a Chromium binary to use instead of the one this
  // Playwright version downloads (a machine with another build in its cache).
  const browser = await chromium.launch(process.env.COEDIT_E2E_CHROMIUM ? { executablePath: process.env.COEDIT_E2E_CHROMIUM } : {});
  const errors = [];
  let a;
  let b;
  let step = 'two editors, same rich-text field';
  try {
    a = await editor(browser, origin, token, itemId, errors);
    b = await editor(browser, origin, token, itemId, errors);

    // Both type at once, each into its own new paragraph.
    await Promise.all([
      (async () => { await typeAtEnd(a.field, ''); await a.field.press('Enter'); await a.field.pressSequentially('From Ana.', { delay: 20 }); })(),
      (async () => { await typeAtEnd(b.field, ''); await b.field.press('Enter'); await b.field.pressSequentially('From Ben.', { delay: 20 }); })(),
    ]);

    // Each editor shows both people's text, and the same text.
    for (const [who, side] of [['A', a], ['B', b]]) {
      await side.page.waitForFunction(
        () => {
          const el = document.querySelector('[contenteditable="true"]');
          return Boolean(el && el.textContent.includes('From Ana.') && el.textContent.includes('From Ben.'));
        },
        null,
        { timeout: 30_000 },
      ).catch(() => { throw new Error(`editor ${who} never showed both edits`); });
    }
    // Same document on both sides (TipTap's JSON, not innerText: remote carets
    // render the other person's name inline).
    const docOf = (side) => side.page.evaluate(() => JSON.stringify(document.querySelector('.ProseMirror')?.editor?.getJSON() ?? null));
    let docA = '';
    let docB = '';
    for (let i = 0; i < 50; i++) {
      [docA, docB] = await Promise.all([docOf(a), docOf(b)]);
      if (docA === docB) break;
      await a.page.waitForTimeout(200);
    }
    assert(docA === docB, `editors diverged:\nA: ${docA}\nB: ${docB}`);
    assert(docA.includes('Shared start.'), 'the starting text was lost');

    // Fold into the item, then read it back through the API.
    for (const side of [a, b]) {
      await side.page.waitForFunction(
        () => document.querySelector('[data-testid="coedit-status"]')?.textContent === 'Saved · editing together',
        null,
        { timeout: 30_000 },
      );
    }
    const doc = `${COLLECTION}/${itemId}/~/body/~`;
    const cp = await api('POST', '/api/v1/coedit/checkpoint', { token, body: { doc } });
    assert(cp.status === 200, `checkpoint: ${cp.status} ${JSON.stringify(cp.json)}`);
    const stored = await api('GET', `/api/v1/items/${COLLECTION}/${itemId}`, { token });
    const flat = JSON.stringify(stored.json?.data?.data?.body ?? stored.json?.data?.body ?? null);
    assert(flat.includes('From Ana.') && flat.includes('From Ben.'), `item body after checkpoint: ${flat}`);
    if (errors.length) throw new Error(`page errors: ${errors.join('; ')}`);
    console.log('ok   two editors, same rich-text field: both see both edits; the item stores them');

    step = 'remote cursor: drawn at the other caret, out of the text flow, stable under inserts before it';
    await remoteCursorScenario(a, b);
    console.log(`ok   ${step}`);

    step = 'offline for 10 s while typing: edits merge on reconnect, nothing duplicated';
    await offlineScenario(a, b);
    console.log(`ok   ${step}`);

    step = 'no realtime channel: the field falls back to the normal save';
    // The two co-editors leave first (their leave checkpoints the field): with
    // them still typing, this editor's save would rightly meet the item's
    // optimistic lock (412) and the stale-draft merge, which is not under test.
    await a.context.close();
    await b.context.close();
    a = undefined;
    b = undefined;
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    await fallbackScenario(browser, origin, token, itemId, errors);
    console.log(`ok   ${step}`);
    if (errors.length) throw new Error(`page errors: ${errors.join('; ')}`);
  } catch (err) {
    console.log(`FAIL ${step}\n       - ${err instanceof Error ? err.message : String(err)}`);
    for (const [who, side] of [['a', a], ['b', b]]) {
      await side?.page.screenshot({ path: path.join(OUT, `coedit-fail-${who}.png`), fullPage: true }).catch(() => {});
    }
    process.exitCode = 1;
  } finally {
    await a?.context.close().catch(() => {});
    await b?.context.close().catch(() => {});
    await browser.close();
    await server.close();
  }
  if (process.exitCode) {
    console.error('\nCo-editing e2e failed.');
    process.exit(1);
  }
  console.log('\nCo-editing e2e: 4 passed in Chromium (two contexts, plus one without WebSockets).');
}

await main();
