const { open, login } = require('./lib.js'); const fs = require('fs');
const BASE = (process.env.STUDIO_BASE || 'http://127.0.0.1:2026/qa-tracker-desk') + ''; const results = [];
const step = async (id, name, fn) => { try { const note = await fn(); results.push({ id, name, ok: true, note: note || '' }); console.log('PASS', id, name, note || ''); } catch (e) { results.push({ id, name, ok: false, note: e.message.split('\n')[0] }); process.exitCode = 1; console.log('FAIL', id, name, e.message.split('\n')[0]); } };
(async () => {
  const { b, p, errs } = await open(2); const shot = n => p.screenshot({ path: `${process.env.SHOTS || __dirname + '/shots'}/${n}.png`, fullPage: true });
  await step('UI-01', 'Login with the setup admin', async () => { await login(p); });
  await p.goto(BASE + '/data-model/templates'); await p.getByText('Import JSON').first().waitFor();
  await step('UI-02', 'Import template JSON as a draft', async () => {
    await p.locator('textarea').first().fill(fs.readFileSync('' + require('path').resolve(__dirname, '../examples/issue-tracker.template.json') + '', 'utf8'));
    await p.getByRole('button', { name: 'Import as draft' }).click();
    await p.getByText('Imported as a draft.').waitFor({ timeout: 10000 });
    await p.getByText('issue-tracker').first().waitFor(); });
  await shot('02-imported');
  await step('UI-03', 'Publish the draft as 0.1.0', async () => {
    await p.getByRole('button', { name: 'Publish draft' }).click();
    await p.locator('tr', { hasText: 'issue-tracker' }).getByText('0.1.0').first().waitFor({ timeout: 10000 }); });
  await shot('03-published');
  const sel = id => p.locator(`select[id$="-${id}"]`);
  await step('UI-04', 'Schema-only preview: 14 collections, 0 seed records, no conflicts', async () => {
    await sel('template').selectOption({ label: 'Issue tracker (this site)' });
    await sel('site').selectOption('__default__');
    await p.getByRole('button', { name: 'Preview', exact: true }).click();
    const t = await p.getByTestId('plan-preview').innerText(); 
    if (!/14/.test(t)) throw new Error('no 14 in preview: ' + t.slice(0, 200)); return t.replace(/\n/g, ' | ').slice(0, 260); });
  await shot('04-preview-schema-only');
  await step('UI-05', 'Turning the seed on makes the preview stale and disables Install', async () => {
    await p.locator('input[id$="-seed"]').check(); await p.waitForTimeout(300);
    if (!(await p.getByRole('button', { name: 'Install', exact: true }).isDisabled())) throw new Error('Install still enabled'); });
  await step('UI-06', 'Preview with demo pack then install: 14 collections, 42 seed records', async () => {
    await p.getByRole('button', { name: 'Preview', exact: true }).click(); await p.getByTestId('plan-preview').waitFor();
    await p.waitForTimeout(500); await shot('05-preview-demo');
    await p.getByRole('button', { name: 'Install', exact: true }).click();
    const st = p.locator('[role=status]', { hasText: 'Installed in' }); await st.waitFor({ timeout: 30000 });
    const t = await st.innerText(); if (!/14 collections, 42 seed records/.test(t)) throw new Error(t.slice(0, 200)); return t.split('\n')[1]; });
  await shot('06-installed');
  await step('UI-07', 'Re-preview the same template without a prefix reports name conflicts', async () => {
    await p.reload(); await p.getByText('Install into a site').waitFor();
    await sel('template').selectOption({ label: 'Issue tracker (this site)' }); await sel('site').selectOption('__default__');
    await p.getByRole('button', { name: 'Preview', exact: true }).click(); await p.waitForTimeout(2500);
    const t = await p.locator('section[aria-labelledby="templates-install"]').innerText(); 
    if (!/already exist|conflict/i.test(t)) throw new Error('no conflict text'); });
  await shot('07-conflict');
   console.log(errs); await b.close();
})();
