import { chromium } from '@playwright/test';
import fs from 'node:fs';

const BASE = process.env.BASE || 'https://lsj119.com';
const ROUTES = [
  '/', '/trading', '/office', '/lab', '/home',
  '/auto-trading', '/ai-chart', '/ai-chat', '/scanner',
  '/market-overview', '/assets', '/portfolio', '/watchlist', '/alerts',
  '/research-center', '/ai-research-team', '/paper-trading', '/backtests',
  '/strategy-promotion', '/account', '/stock-info', '/recommendations',
  '/journal', '/position', '/settings', '/more', '/admin',
];

const out = { base: BASE, routes: [], login: null };
const browser = await chromium.launch({ executablePath: '/usr/bin/chromium-browser', args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
const page = await ctx.newPage();

// ---- login ----
const net = [];
page.on('response', r => { if (r.status() >= 400) net.push(`${r.status()} ${r.request().method()} ${new URL(r.url()).pathname}`); });
await page.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: 60000 });
await page.waitForTimeout(4000);
const idf = page.getByLabel('아이디');
if (await idf.count() > 0) {
  await idf.first().fill('test');
  await page.getByLabel('비밀번호').first().fill('12341234');
  await page.getByRole('button', { name: '로그인', exact: true }).first().click();
  await page.waitForTimeout(7000);
}
out.login = { url: page.url(), loggedIn: (await page.locator('body').innerText()).includes('로그아웃') };

for (const route of ROUTES) {
  const consoleErrors = [], pageErrors = [], httpErrors = [];
  const onConsole = m => { if (m.type() === 'error') consoleErrors.push(m.text().slice(0, 300)); };
  const onPageError = e => pageErrors.push(String(e).slice(0, 400));
  const onResponse = r => {
    const s = r.status();
    if (s >= 400) {
      const u = new URL(r.url());
      if (u.pathname.startsWith('/api/') || u.hostname.includes('supabase')) httpErrors.push(`${s} ${r.request().method()} ${u.pathname}`);
    }
  };
  page.on('console', onConsole); page.on('pageerror', onPageError); page.on('response', onResponse);
  const started = Date.now();
  let navError = null;
  try {
    await page.goto(BASE + route, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await page.waitForTimeout(6000);
  } catch (e) { navError = String(e).slice(0, 300); }
  const durationMs = Date.now() - started;
  let bodyText = '', overflow = 0, rootChildren = 0;
  try {
    bodyText = await page.locator('body').innerText();
    overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    rootChildren = await page.locator('#root > *').count();
  } catch {}
  const suspicious = ['NaN', 'undefined', 'Infinity', 'null', '[object Object]'].filter(t => bodyText.includes(t));
  const healthish = ['조회 실패', '불러오지 못', '오류가 발생', '다시 시도', '로딩 중'].filter(t => bodyText.includes(t));
  const shot = `/tmp/sweep${route.replace(/\//g, '_') || '_root'}.png`;
  await page.screenshot({ path: shot, fullPage: false }).catch(() => {});
  out.routes.push({ route, durationMs, navError, overflow, rootChildren, suspicious, healthish, consoleErrors, pageErrors, httpErrors: [...new Set(httpErrors)], textSample: bodyText.replace(/\s+/g, ' ').slice(0, 200) });
  page.off('console', onConsole); page.off('pageerror', onPageError); page.off('response', onResponse);
}

fs.writeFileSync('/tmp/sweep.json', JSON.stringify(out, null, 2));
console.log(JSON.stringify(out.login));
for (const r of out.routes) {
  const flags = [];
  if (r.navError) flags.push('NAV_ERR');
  if (r.consoleErrors.length) flags.push(`console=${r.consoleErrors.length}`);
  if (r.pageErrors.length) flags.push(`pageerr=${r.pageErrors.length}`);
  if (r.httpErrors.length) flags.push(`http=${r.httpErrors.join('|')}`);
  if (r.suspicious.length) flags.push(`suspect=${r.suspicious.join(',')}`);
  if (r.overflow > 4) flags.push(`overflow=${r.overflow}`);
  if (r.rootChildren === 0) flags.push('BLANK');
  console.log(`${r.route} ${r.durationMs}ms :: ${flags.join(' ') || 'ok'} :: ${r.textSample.slice(0, 90)}`);
}
await browser.close();
