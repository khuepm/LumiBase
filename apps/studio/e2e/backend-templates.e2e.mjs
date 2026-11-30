/**
 * Backend templates install review — real-browser e2e (epic #900 review, BT08).
 *
 * Drives the Studio page in Chromium: preview → install, a REAL page reload
 * while the install request is in flight (sessionStorage survives, React
 * state does not), Resume with the same plan and idempotency key, a site
 * switch from another tab while a request is in flight, and a double click.
 *
 * Like `rtl-layout.e2e.mjs`, no CMS is needed: Vite serves the Studio and
 * `page.route` answers `/api/**` from a small STATEFUL fake of the template
 * API (plans and installations are kept per site; an install is idempotent per
 * key, as the real installer is). What this proves is the browser side —
 * storage, reload, events, request identity. The server side of the same rules
 * is proven against PostgreSQL by the `backend-templates` DB integration suites.
 *
 * Usage (from apps/studio):
 *   node e2e/backend-templates.e2e.mjs
 *   TEMPLATES_E2E_OUT=/tmp/shots node e2e/backend-templates.e2e.mjs
 */
import { mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const studioRoot = path.resolve(here, '..');
const OUT = path.resolve(process.env.TEMPLATES_E2E_OUT ?? path.join(studioRoot, 'e2e', 'artifacts'));
const SITE_A = 'site_a';
const SITE_B = 'site_b';

function fakeJwt() {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: 'user_1', siteId: SITE_A, exp: 4102444800 })}.sig`;
}

const OFFICIAL = [{ id: 'wordpress-alike', source: 'official', slug: 'wordpress-alike', displayName: 'WordPress alike', draftRevision: null, versions: ['1.0.0'] }];

/** A stateful fake of the template API, shared by every page of one test. */
function fakeCms() {
  const state = { plans: new Map(), installations: new Map(), requests: [], hold: null };
  let seq = 0;
  const report = (body) => ({
    template: { source: 'official', sourceSiteId: null, slug: 'wordpress-alike', version: '1.0.0', digest: `sha256:${'a'.repeat(64)}`, displayName: 'WordPress alike' },
    targetSiteId: body.targetSiteId,
    namespace: {},
    components: { collections: ['authors', 'categories', 'comments', 'pages', 'post_categories', 'post_tags', 'posts', 'tags'], fields: 37, relations: [] },
    counts: { collections: 8, fields: 37, relations: 11, seedRecords: body.seedPack ? 17 : 0 },
    seedPack: body.seedPack ?? null,
    storage: { modes: ['jsonb'], transactional: true },
    conflicts: [],
    unrelatedCollections: 0,
    warnings: [],
  });
  async function handle(method, pathname, site, body) {
    const p = pathname.replace(/\/+$/, '');
    if (p.endsWith('/backend-templates/official')) return { status: 200, body: { data: OFFICIAL } };
    if (p.endsWith('/backend-templates')) return { status: 200, body: { data: [], meta: { total: 0 } } };
    if (p.endsWith('/backend-templates/plans') && method === 'POST') {
      state.requests.push({ kind: 'plan', site, body });
      const plan = { id: `plan_${++seq}`, site, status: 'planned', expiresAt: new Date(Date.now() + 900_000).toISOString(), targetFingerprint: 'fp', report: report(body) };
      state.plans.set(plan.id, plan);
      return { status: 201, body: { data: plan } };
    }
    const planMatch = p.match(/\/backend-templates\/plans\/([^/]+)$/);
    if (planMatch && method === 'GET') {
      const plan = state.plans.get(planMatch[1]);
      if (!plan || plan.site !== site) return { status: 404, body: { errors: [{ code: 'NOT_FOUND', message: 'Plan not found.' }] } };
      return { status: 200, body: { data: plan } };
    }
    if (p.endsWith('/backend-templates/installations') && method === 'POST') {
      state.requests.push({ kind: 'install', site, body });
      if (state.hold) await state.hold; // the response is on the wire when the tab reloads
      const plan = state.plans.get(body.planId);
      if (!plan || plan.site !== site) return { status: 404, body: { errors: [{ code: 'NOT_FOUND', message: 'Plan not found.' }] } };
      const key = `${site}:${body.idempotencyKey}`;
      const existing = state.installations.get(key);
      if (existing) return { status: 200, body: { data: existing, meta: { replayed: true } } };
      const installation = {
        id: `inst_${state.installations.size + 1}`, planId: plan.id, slug: 'wordpress-alike', templateVersion: '1.0.0',
        digest: plan.report.template.digest, seedPack: plan.report.seedPack,
        resources: { collections: plan.report.components.collections, fields: 37, relations: 11, seedRecords: plan.report.counts.seedRecords },
      };
      plan.status = 'completed';
      state.installations.set(key, installation);
      return { status: 201, body: { data: installation, meta: { replayed: false } } };
    }
    // The shell around the page.
    if (p.endsWith('/me/preferences')) return { status: 200, body: { data: { language: 'en' } } };
    if (p.endsWith('/me/permissions') || p.endsWith('/permissions/me')) return { status: 200, body: { data: { admin: true, isAdmin: true, permissions: [], policies: [] } } };
    if (/\/(auth\/)?me$/.test(p)) return { status: 200, body: { data: { id: 'user_1', email: 'e2e@example.test', name: 'Admin', role: 'admin', isAdmin: true } } };
    if (/\/orgs$/.test(p)) return { status: 200, body: { data: [{ id: 'org_1', name: 'Org', slug: 'org' }] } };
    if (/\/orgs\/org_1\/sites$/.test(p)) return { status: 200, body: { data: [{ id: SITE_A, name: 'Site A' }, { id: SITE_B, name: 'Site B' }] } };
    if (/\/site(\/config)?$/.test(p)) return { status: 200, body: { data: { displayTitle: 'LumiBase', defaultLanguage: 'en' } } };
    if (/\/setup\/state$/.test(p)) return { status: 200, body: { state: 'initialized', requiresSetupToken: false } };
    return { status: 200, body: { data: [] } };
  }
  return { state, handle };
}

async function startStudio() {
  const { createServer } = await import(require.resolve('vite', { paths: [studioRoot] }));
  const server = await createServer({
    root: studioRoot,
    configFile: path.join(studioRoot, 'vite.config.ts'),
    logLevel: 'warn',
    server: { port: 0, host: '127.0.0.1', strictPort: false, hmr: false },
  });
  await server.listen();
  const address = server.httpServer?.address();
  const port = typeof address === 'object' && address ? address.port : 2026;
  return { server, origin: `http://127.0.0.1:${port}` };
}

async function newContext(browser, cms) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.addInitScript(({ token, site }) => {
    if (!localStorage.getItem('lumibase.dev.token')) localStorage.setItem('lumibase.dev.token', token);
    if (!localStorage.getItem('lumibase.dev.site')) localStorage.setItem('lumibase.dev.site', site);
    localStorage.setItem('lumibase.ui-language', 'en');
  }, { token: fakeJwt(), site: SITE_A });
  await context.route('**/api/**', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const body = req.postData() ? JSON.parse(req.postData()) : undefined;
    const { status, body: out } = await cms.handle(req.method(), url.pathname, req.headers()['x-lumi-site'] ?? null, body);
    await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(out) }).catch(() => {});
  });
  return context;
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function choose(page, origin) {
  await page.goto(`${origin}/data-model/templates`, { waitUntil: 'load' });
  await page.getByLabel('Template', { exact: true }).waitFor({ timeout: 30_000 });
  await page.getByLabel('Template', { exact: true }).selectOption('official:wordpress-alike');
  await page.getByLabel('Target site (required)').selectOption(SITE_B);
}

const TESTS = {
  /** Preview → install; a double click sends one request; the result names the target site. */
  async 'install once, double click sends one request'({ page, origin, cms }) {
    await choose(page, origin);
    await page.getByRole('button', { name: /Preview/ }).click();
    await page.getByTestId('plan-preview').waitFor();
    await page.getByRole('button', { name: /^Install$/ }).dblclick();
    await page.getByText(`Installed in ${SITE_B}`).waitFor();
    const installs = cms.state.requests.filter((r) => r.kind === 'install');
    assert(installs.length === 1, `expected 1 install request, got ${installs.length}`);
    assert(installs[0].site === SITE_B && installs[0].body.idempotencyKey === `studio:${installs[0].body.planId}`, 'install identity');
    assert((await page.evaluate(() => sessionStorage.getItem('lumibase.backend-templates.pending-install'))) === null, 'pending record cleared after success');
  },

  /** A real reload while the install is in flight: Resume completes it with the same identity, once. */
  async 'reload mid-install, then resume'({ page, origin, cms }) {
    await choose(page, origin);
    await page.getByRole('button', { name: /Preview/ }).click();
    await page.getByTestId('plan-preview').waitFor();
    let release;
    cms.state.hold = new Promise((resolve) => { release = resolve; });
    await page.getByRole('button', { name: /^Install$/ }).click();
    await page.waitForFunction(() => sessionStorage.getItem('lumibase.backend-templates.pending-install')?.includes('"installing"'));
    await page.reload({ waitUntil: 'load' }); // React state is gone here
    release(); // the first request commits server-side; its response never reaches the page
    cms.state.hold = null;
    const resume = page.getByRole('button', { name: /Resume install/ });
    await resume.waitFor({ timeout: 30_000 });
    assert((await page.getByLabel('Target site (required)').inputValue()) === SITE_B, 'choices restored after reload');
    await page.screenshot({ path: path.join(OUT, 'backend-templates-resume.png'), fullPage: true });
    await resume.click();
    await page.getByText(`Installed in ${SITE_B}`).waitFor();
    const installs = cms.state.requests.filter((r) => r.kind === 'install');
    assert(installs.length === 2, `expected the original + 1 resume, got ${installs.length}`);
    assert(new Set(installs.map((r) => `${r.site}|${r.body.planId}|${r.body.idempotencyKey}`)).size === 1, 'resume reuses plan, key and target');
    assert(cms.state.installations.size === 1, `expected 1 installation, got ${cms.state.installations.size}`);
  },

  /** A reload after preview shows the same plan again, read back from the target site. */
  async 'reload after preview restores the plan'({ page, origin, cms }) {
    await choose(page, origin);
    await page.getByRole('button', { name: /Preview/ }).click();
    await page.getByTestId('plan-preview').waitFor();
    const plans = cms.state.requests.filter((r) => r.kind === 'plan').length;
    await page.reload({ waitUntil: 'load' });
    await page.getByTestId('plan-preview').waitFor({ timeout: 30_000 });
    assert(cms.state.requests.filter((r) => r.kind === 'plan').length === plans, 'no new plan after reload');
    assert(await page.getByRole('button', { name: /^Install$/ }).isEnabled(), 'restored preview can install');
  },

  /** Another tab switches the active site while an install is in flight: the late result is not shown. */
  async 'site switch in another tab drops the late result'({ page, origin, cms, context }) {
    await choose(page, origin);
    await page.getByRole('button', { name: /Preview/ }).click();
    await page.getByTestId('plan-preview').waitFor();
    let release;
    cms.state.hold = new Promise((resolve) => { release = resolve; });
    await page.getByRole('button', { name: /^Install$/ }).click();
    await page.waitForFunction(() => sessionStorage.getItem('lumibase.backend-templates.pending-install')?.includes('"installing"'));
    const other = await context.newPage();
    await other.goto(`${origin}/data-model/templates`, { waitUntil: 'load' });
    await other.evaluate(() => localStorage.setItem('lumibase.dev.site', 'site_c')); // fires `storage` in the first tab
    await page.waitForFunction(() => document.querySelector('[data-testid="plan-preview"]') === null);
    release();
    cms.state.hold = null;
    await page.waitForTimeout(500);
    assert((await page.getByText(/Installed in/).count()) === 0, 'a result of the previous site was shown after the switch');
    assert((await page.getByLabel('Target site (required)').inputValue()) === '', 'the new site starts with a clean review');
    await other.close();
  },
};

async function main() {
  const { chromium } = require('playwright');
  await mkdir(OUT, { recursive: true });
  const { server, origin } = await startStudio();
  const browser = await chromium.launch();
  const failures = [];
  try {
    for (const [name, run] of Object.entries(TESTS)) {
      const cms = fakeCms();
      const context = await newContext(browser, cms);
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      try {
        await run({ page, origin, cms, context });
        if (errors.length) throw new Error(`page errors: ${errors.join('; ')}`);
        console.log(`ok   ${name}`);
      } catch (err) {
        failures.push(name);
        console.log(`FAIL ${name}\n       - ${err instanceof Error ? err.message : String(err)}`);
        await page.screenshot({ path: path.join(OUT, `backend-templates-fail-${name.replace(/\W+/g, '-')}.png`), fullPage: true }).catch(() => {});
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
    await server.close();
  }
  if (failures.length) {
    console.error(`\nBackend templates e2e: ${failures.length} of ${Object.keys(TESTS).length} failed.`);
    process.exit(1);
  }
  console.log(`\nBackend templates e2e: ${Object.keys(TESTS).length} passed in Chromium.`);
}

await main();
