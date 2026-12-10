import { chromium } from '@playwright/test';

const browser = await chromium.launch({ executablePath: '/usr/bin/chromium-browser', args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
const page = await ctx.newPage();
const out = (l, v) => console.log(`### ${l} :: ${typeof v === 'string' ? v : JSON.stringify(v)}`);
const netIssues = [], cerr = [];
page.on('response', (r) => { if (r.status() >= 400) netIssues.push(`${r.status()} ${r.url().replace(/https:\/\/[^/]+/, '')}`); });
page.on('console', (m) => { if (m.type() === 'error') cerr.push(m.text().slice(0, 160)); });
page.on('pageerror', (e) => cerr.push('PAGEERROR ' + String(e).slice(0, 160)));

await page.goto('https://lsj119.com/', { waitUntil: 'domcontentloaded', timeout: 60000 });
await page.waitForTimeout(2000);
const inp = page.locator('form input, input');
await inp.nth(0).fill('test');
await inp.nth(1).fill('12341234');
await page.locator('button:has-text("로그인")').last().click();
await page.waitForTimeout(6000);
out('로그인후', (await page.locator('body').innerText()).replace(/\s+/g, ' ').slice(0, 500));
await page.screenshot({ path: '/tmp/r0.png' });

// 연구실 탭
await page.locator('header button:has-text("연구실"), button:has-text("연구실")').first().click().catch(() => {});
await page.waitForTimeout(7000);
const t1 = (await page.locator('body').innerText()).replace(/\s+/g, ' ');
out('연구실', t1.slice(0, 2000));
await page.screenshot({ path: '/tmp/r1.png', fullPage: true });

// 탭/버튼 목록
const btns = await page.locator('button, [role="tab"]').evaluateAll((els) => els.map((e) => e.innerText.replace(/\s+/g, ' ').trim()).filter((t) => t && t.length < 20));
out('버튼목록', [...new Set(btns)].slice(0, 60));

out('콘솔오류', cerr.slice(0, 8));
out('HTTP오류', [...new Set(netIssues)].slice(0, 12));
await browser.close();
