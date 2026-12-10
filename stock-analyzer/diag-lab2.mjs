import { chromium } from '@playwright/test';

const browser = await chromium.launch({ executablePath: '/usr/bin/chromium-browser', args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
const page = await ctx.newPage();
const out = (l, v) => console.log(`### ${l} :: ${typeof v === 'string' ? v : JSON.stringify(v)}`);

const netIssues = [], cerr = [];
page.on('response', (r) => { if (r.status() >= 400) netIssues.push(`${r.status()} ${r.url().replace(/https:\/\/[^/]+/, '')}`); });
page.on('console', (m) => { if (m.type() === 'error') cerr.push(m.text().slice(0, 180)); });
page.on('pageerror', (e) => cerr.push('PAGEERROR ' + String(e).slice(0, 180)));

await page.goto('https://lsj119.com/', { waitUntil: 'domcontentloaded', timeout: 60000 });
await page.waitForTimeout(2500);

const inputs = page.locator('form input, input');
const cnt = await inputs.count();
const meta = await inputs.evaluateAll((els) => els.map((e) => ({ type: e.type, ph: e.placeholder, max: e.maxLength })));
out('입력칸', meta);

await inputs.nth(0).fill('tset');
await inputs.nth(1).fill('12341234');
const pwType = meta[1]?.type;
out('비밀번호필드타입', pwType);
await page.locator('button:has-text("로그인")').last().click();
await page.waitForTimeout(7000);
const body1 = await page.locator('body').innerText();
out('로그인후', body1.replace(/\s+/g, ' ').slice(0, 400));
await page.screenshot({ path: '/tmp/lab-2-loggedin.png' });

// 연구실 탭
const lab = page.locator('button:has-text("연구실"), a:has-text("연구실")').first();
if (await lab.count() > 0) {
  await lab.click().catch(() => {});
  await page.waitForTimeout(6000);
  const t = await page.locator('body').innerText();
  out('연구실화면', t.replace(/\s+/g, ' ').slice(0, 1500));
  await page.screenshot({ path: '/tmp/lab-3-research.png', fullPage: false });
}

out('콘솔오류', cerr.slice(0, 10));
out('HTTP오류', [...new Set(netIssues)].slice(0, 15));
await browser.close();
