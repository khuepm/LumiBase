const { open, login } = require('./lib.js'); const fs = require('fs');
const BASE = (process.env.STUDIO_BASE || 'http://127.0.0.1:2026/qa-tracker-desk') + ''; const results = [];
const step = async (id, name, fn) => { try { const note = await fn(); results.push({ id, name, ok: true, note: note || '' }); console.log('PASS', id, name, note || ''); } catch (e) { results.push({ id, name, ok: false, note: e.message.split('\n')[0] }); console.log('FAIL', id, name, e.message.split('\n')[0]); } };
(async () => {
  const { b, p, errs } = await open(2); const statusPicker = () => p.locator('main div', { has: p.getByText('workflow_status', { exact: true }) }).last().locator('button:has(svg.lucide-chevron-down)').first(); const shot = n => p.screenshot({ path: `${process.env.SHOTS || __dirname + '/shots'}/${n}.png`, fullPage: true });
  await login(p);
  const expected = { projects: 1, members: 3, issue_types: 4, statuses: 4, priorities: 4, labels: 2, components: 2, versions: 2, sprints: 2, epics: 2, issues: 8, issue_labels: 3, issue_links: 2, comments: 3 };
  await step('UI-08', 'Every collection lists its demo records (14 collections, 42 records)', async () => {
    const got = {};
    for (const [c, n] of Object.entries(expected)) { await p.goto(`${BASE}/content/${c}`); await p.getByText(new RegExp(`of ${n}\\b`)).first().waitFor({ timeout: 10000 }).catch(() => {}); const t = await p.locator('main').innerText(); got[c] = (t.match(/of (\d+)/) || [])[1]; if (c === 'projects') await shot('08-projects'); if (c === 'sprints') await shot('08-sprints'); if (c === 'statuses') await shot('08-statuses'); }
    const bad = Object.entries(expected).filter(([c, n]) => String(n) !== got[c]); if (bad.length) throw new Error('counts differ: ' + JSON.stringify(got)); return JSON.stringify(got); });
  await p.goto(`${BASE}/content/issues`); await p.getByText('DEMO-4').waitFor();
  await step('UI-09', 'Issue list resolves relations to names (project, issue type)', async () => {
    await p.locator('tr', { hasText: 'DEMO-5' }).getByText('Bug').waitFor({ timeout: 8000 }); await p.locator('tr', { hasText: 'DEMO-5' }).getByText('Demo project').waitFor(); });
  await shot('09-issues-list');
  await step('UI-10', 'Sort the issue list by key', async () => {
    await p.locator('main').getByRole('button', { name: 'key', exact: true }).click(); await p.waitForTimeout(1200);
    const keys = await p.locator('main tbody tr').evaluateAll(r => r.map(x => (x.innerText.match(/DEMO-\d+/) || [''])[0]));
    const s1 = [...keys].sort(), s2 = [...s1].reverse(); if (keys.join() !== s1.join() && keys.join() !== s2.join()) throw new Error('not sorted: ' + keys.join()); return keys.join(' '); });
  await step('UI-11', 'Open issue DEMO-4: relation pickers show the related name without opening them', async () => {
    await p.locator('tr', { hasText: 'DEMO-4' }).locator('td').nth(1).click(); await p.waitForURL(/content\/issues\/[^/]+$/);
    await p.waitForTimeout(4000); await shot('11-issue-detail'); const t = (await statusPicker().innerText()).trim(); if (t !== 'In review') throw new Error('status picker shows "' + t + '" instead of "In review"'); });
  await shot('11-issue-detail');
  await step('UI-12', 'Edit the summary, save, reload: the change persists', async () => {
    await p.locator('main input[type=text]').nth(1).fill('Search API v2'); await p.waitForTimeout(300);
    await p.locator('main').getByRole('button', { name: /^Save/ }).first().click(); await p.waitForTimeout(2500);
    await p.reload(); await p.waitForTimeout(3000); const v = await p.locator('main input[type=text]').nth(1).inputValue(); if (v !== 'Search API v2') throw new Error('got ' + v); });
  await step('UI-13', 'Move the issue to another status (In review -> Done) with the picker and save', async () => {
    const picker = statusPicker(); await picker.click(); await p.waitForTimeout(1000); await shot('13-status-picker');
    await p.locator('main ul li button', { hasText: 'Done' }).first().click(); await p.waitForTimeout(400);
    await p.locator('main').getByRole('button', { name: /^Save/ }).first().click(); await p.waitForTimeout(2500);
    await p.reload(); await p.waitForTimeout(3000); const pk = statusPicker(); await pk.click(); await p.waitForTimeout(1200);
    const t = (await pk.innerText()).trim(); await pk.click(); if (t !== 'Done') throw new Error('picker shows ' + t); });
  await step('UI-14', 'Revisions tab lists the edits', async () => {
    await p.getByRole('button', { name: 'Revisions' }).click(); await p.waitForTimeout(2500); await shot('14-revisions');
    const t = await p.locator('main').innerText();  if (!/revision|update|v\d|#\d/i.test(t)) throw new Error('no revisions text'); });
  const pick = async (label, text) => { await p.getByRole('button', { name: label }).first().click(); await p.waitForTimeout(700); await p.getByText(text, { exact: true }).last().click(); await p.waitForTimeout(300); };
  const fillNew = async (key, summary) => {
    await p.goto(`${BASE}/content/issues/new`); await p.getByRole('button', { name: 'Create draft' }).waitFor();
    await p.locator('main input[type=text]').nth(0).fill(key); await p.locator('main input[type=text]').nth(1).fill(summary);
    await pick('Pick a projects…', 'Demo project'); await pick('Pick a issue_types…', 'Bug'); await pick('Pick a statuses…', 'To do'); };
  await step('UI-15', 'Create issue DEMO-9 from the form; it appears in the list (9 issues)', async () => {
    await fillNew('DEMO-9', 'Created from the UI test'); await shot('15-new-issue');
    await p.getByRole('button', { name: 'Create draft' }).click(); await p.waitForURL(u => /content\/issues\/(?!new)/.test(u.pathname), { timeout: 10000 });
    await p.goto(`${BASE}/content/issues`); await p.getByText('DEMO-9').waitFor(); await p.getByText(/of 9\b/).waitFor(); });
  await step('UI-16', 'A second issue with key DEMO-9 is refused (unique key)', async () => {
    await fillNew('DEMO-9', 'Duplicate key'); await p.getByRole('button', { name: 'Create draft' }).click(); await p.waitForTimeout(2500); await shot('16-duplicate-key');
    if (!/content\/issues\/new/.test(p.url())) throw new Error('navigated away: ' + p.url());
    const t = await p.locator('body').innerText(); const m = t.match(/[^\n]*(unique|already|RECORD_NOT_UNIQUE|exists)[^\n]*/i); if (!m) throw new Error('no error message visible'); return m[0].slice(0, 120); });
  await step('UI-17', 'Creating an issue without required fields is refused', async () => {
    await p.goto(`${BASE}/content/issues/new`); await p.getByRole('button', { name: 'Create draft' }).waitFor();
    await p.locator('main input[type=text]').nth(0).fill('DEMO-10'); await p.getByRole('button', { name: 'Create draft' }).click(); await p.waitForTimeout(2000); await shot('17-required');
    if (!/content\/issues\/new/.test(p.url())) throw new Error('navigated away'); });
   console.log(errs.filter(e => !/translations|settings\//.test(e))); await b.close();
})();
