import { chromium } from '@playwright/test';

const BASE = process.env.BASE || 'https://lsj119.com';
const browser = await chromium.launch({ executablePath: '/usr/bin/chromium-browser', args: ['--no-sandbox','--disable-dev-shm-usage'] });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
const page = await ctx.newPage();
const net = [];
page.on('response', async (r) => {
  const u = r.url();
  if (/auth|login|session|member|profile/i.test(u)) net.push(`${r.status()} ${r.request().method()} ${u.slice(0,160)}`);
});
page.on('console', m => { if (m.type() === 'error') console.log('CONSOLE_ERR:', m.text().slice(0,200)); });
page.on('pageerror', e => console.log('PAGE_ERR:', String(e).slice(0,300)));

await page.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: 60000 });
await page.waitForTimeout(5000);
console.log('URL:', page.url());
const inputs = await page.locator('input').evaluateAll(els => els.map(e => ({type:e.type, name:e.name, ph:e.placeholder, label:e.getAttribute('aria-label'), id:e.id})));
console.log('INPUTS:', JSON.stringify(inputs));
const buttons = await page.locator('button').evaluateAll(els => els.slice(0,20).map(e => (e.innerText||'').replace(/\s+/g,' ').trim()).filter(Boolean));
console.log('BUTTONS:', JSON.stringify(buttons));
const txt = await page.locator('body').innerText();
console.log('BODY:', txt.replace(/\s+/g,' ').slice(0, 600));
await page.screenshot({ path: '/tmp/login-page.png', fullPage: false });

// try fill by label
const emailById = page.getByLabel('아이디');
const pwByLabel = page.getByLabel('비밀번호');
console.log('label id count', await emailById.count(), await pwByLabel.count());
if (await emailById.count() > 0) {
  await emailById.first().fill('test');
  await pwByLabel.first().fill('12341234');
  await page.getByRole('button', { name: '로그인', exact: true }).first().click().catch(async () => {
    await page.locator('button[type="submit"]').first().click();
  });
  await page.waitForTimeout(8000);
  console.log('AFTER URL:', page.url());
  const t2 = await page.locator('body').innerText();
  console.log('AFTER BODY:', t2.replace(/\s+/g,' ').slice(0, 700));
  await page.screenshot({ path: '/tmp/login-after.png', fullPage: false });
}
console.log('NET:', JSON.stringify(net.slice(0,20), null, 1));
await browser.close();
