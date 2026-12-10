import { chromium } from '@playwright/test';

const log = (m) => console.log(m);
const browser = await chromium.launch({ executablePath: '/usr/bin/chromium-browser', args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
const page = await ctx.newPage();

page.on('response', async (r) => {
  const u = r.url();
  if (/auth|login|session|user-integrations/i.test(u)) {
    let body = '';
    try { body = (await r.text()).slice(0, 300); } catch { body = '(본문 없음)'; }
    log(`[NET] ${r.status()} ${u.replace(/https:\/\/[^/]+/, '')} :: ${body.replace(/\s+/g, ' ')}`);
  }
});
page.on('console', (m) => { if (m.type() === 'error') log('[CONSOLE] ' + m.text().slice(0, 200)); });

try {
  await page.goto('https://lsj119.com/', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(3000);

  const inputs = await page.locator('input').evaluateAll((els) => els.map((e) => ({ type: e.type, name: e.name, ph: e.placeholder })));
  log('입력칸: ' + JSON.stringify(inputs));

  const pw = page.locator('input[type="password"]').first();
  if (await pw.count() > 0) {
    const email = page.locator('input[type="email"], input[name="email"], input').first();
    log('아이디칸 값 넣기: test');
    await email.fill('test');
    await pw.fill('12341234');
    await page.locator('button[type="submit"], button:has-text("로그인")').first().click();
    await page.waitForTimeout(7000);
    const body = await page.locator('body').innerText();
    log('로그인 후 본문: ' + body.replace(/\s+/g, ' ').slice(0, 300));
    await page.screenshot({ path: '/tmp/probe-login.png' });
  }
} catch (e) {
  log('오류: ' + (e instanceof Error ? e.message : String(e)));
} finally {
  await browser.close();
}
