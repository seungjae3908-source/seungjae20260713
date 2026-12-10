import { chromium } from '@playwright/test';

const BASE = 'https://lsj119.com';
const browser = await chromium.launch({ executablePath: '/usr/bin/chromium-browser', args: ['--no-sandbox','--disable-dev-shm-usage'] });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
const page = await ctx.newPage();
const t0 = Date.now();
const log = (...a) => console.log(((Date.now()-t0)/1000).toFixed(1)+'s', ...a);
page.on('console', m => { if (m.type()==='error') log('CONSOLE_ERR', m.text().slice(0,200)); });
page.on('pageerror', e => log('PAGE_ERR', String(e).slice(0,400)));
page.on('framenavigated', f => { if (f === page.mainFrame()) log('NAV', f.url()); });
page.on('response', r => { if (r.status() >= 400 && new URL(r.url()).pathname.startsWith('/api/')) log('HTTP', r.status(), new URL(r.url()).pathname); });

await page.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: 60000 });
for (let i = 1; i <= 12; i++) {
  await page.waitForTimeout(2000);
  const n = await page.locator('#root > *').count().catch(()=>-1);
  const len = (await page.locator('body').innerText().catch(()=>'' )).length;
  log(`t=${i*2}s root=${n} textlen=${len} url=${page.url()}`);
  if (len > 50) break;
}
const idf = page.getByLabel('아이디');
if (await idf.count() > 0) {
  await idf.first().fill('test');
  await page.getByLabel('비밀번호').first().fill('12341234');
  await page.getByRole('button', { name: '로그인', exact: true }).first().click();
  log('login clicked');
  for (let i = 1; i <= 12; i++) {
    await page.waitForTimeout(2000);
    const n = await page.locator('#root > *').count().catch(()=>-1);
    const len = (await page.locator('body').innerText().catch(()=>'' )).length;
    log(`after login t=${i*2}s root=${n} textlen=${len} url=${page.url()}`);
    if (len > 50) break;
  }
}
await page.screenshot({ path: '/tmp/root-after-login.png' });
await browser.close();
