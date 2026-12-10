import { chromium } from '@playwright/test';

const IDS = ['tset', 'test', 'tset@test.com', 'test@test.com'];
const browser = await chromium.launch({ executablePath: '/usr/bin/chromium-browser', args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
const page = await ctx.newPage();
const out = (l, v) => console.log(`### ${l} :: ${typeof v === 'string' ? v : JSON.stringify(v)}`);

let tokenBody = '';
page.on('response', async (r) => {
  if (/auth\/v1\/token/.test(r.url())) { try { tokenBody = `[${r.status()}] ` + (await r.text()).slice(0, 300); } catch {} }
});

for (const id of IDS) {
  tokenBody = '';
  await page.goto('https://lsj119.com/', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(2000);
  const inp = page.locator('form input, input');
  await inp.nth(0).fill(id);
  await inp.nth(1).fill('12341234');
  await page.locator('button:has-text("로그인")').last().click();
  await page.waitForTimeout(5000);
  const body = await page.locator('body').innerText();
  const nickname = await page.locator('body').innerText();
  out('시도 ' + id, tokenBody || '토큰요청없음');
  const loggedIn = !/비밀번호/.test(nickname.slice(0, 300));
  out('  로그인성공?', loggedIn ? '성공' : '실패');
  if (loggedIn) { await page.screenshot({ path: '/tmp/ok-home.png' }); break; }
  // 화면에 뜬 오류문구
  const msg = nickname.replace(/\s+/g, ' ').match(/(아이디|비밀번호|오류|없는|틀)[^ ]{0,40}/g);
  out('  화면문구', (msg || []).slice(0, 3));
}
await browser.close();
