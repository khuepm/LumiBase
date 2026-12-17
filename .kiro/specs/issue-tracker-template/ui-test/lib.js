const { chromium } = require('playwright');
exports.open = async (scale = 1) => {
  const b = await chromium.launch(); const ctx = await b.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: scale });
  await ctx.addInitScript(() => { localStorage.setItem('lumibase.ui-language', 'en'); });
  const p = await ctx.newPage(); const errs = [];
  p.on('response', r => { if (r.status() >= 400 && r.url().includes('/api/')) errs.push(`${r.status()} ${r.request().method()} ${r.url().replace(/^.*\/api/, '/api')}`); });
  p.on('pageerror', e => errs.push('pageerror ' + e.message));
  return { b, ctx, p, errs };
};
exports.login = async (p) => {
  await p.goto((process.env.STUDIO_BASE || 'http://127.0.0.1:2026/qa-tracker-desk') + '/login', { waitUntil: 'load' });
  await p.locator('input[type=email]').fill(process.env.ADMIN_EMAIL || 'admin@example.test');
  await p.locator('input[type=password]').fill(process.env.ADMIN_PASSWORD || '');
  await p.locator('button[type=submit]').click();
  await p.waitForURL(u => !u.pathname.includes('login'), { timeout: 15000 });
};
