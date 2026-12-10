// 실사이트 심층 UI 점검 (읽기 전용) — 주문/무장/정지 버튼은 누르지 않는다.
import { chromium } from '@playwright/test';

const BASE = 'https://lsj119.com';
const ID = process.env.AUDIT_ID;
const PW = process.env.AUDIT_PW;
const OUT = '/tmp/audit2';

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(`[pageerror] ${e.message}`));
page.on('console', (m) => { if (m.type() === 'error') errors.push(`[console] ${m.text().slice(0, 160)}`); });

const pages = [
  ['home', '/'],
  ['auto-status', '/auto-trading'],
  ['auto-settings', '/auto-trading?section=settings'],
  ['paper', '/paper-trading'],
  ['assets', '/assets'],
  ['trading', '/trading'],
];

try {
  await page.goto(`${BASE}/account`, { waitUntil: 'domcontentloaded', timeout: 60_000 });
  await page.getByLabel('아이디').waitFor({ timeout: 60_000 });
  await page.getByLabel('아이디').fill(ID);
  await page.getByLabel('비밀번호').fill(PW);
  await page.locator('form').getByRole('button', { name: '로그인', exact: true }).click();
  await page.waitForTimeout(3500);

  for (const [tag, path] of pages) {
    await page.goto(`${BASE}${path}`, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    await page.waitForTimeout(4500);
    await page.screenshot({ path: `${OUT}/${tag}.png` });
    const info = await page.evaluate(() => {
      const text = (document.body.innerText || '').replace(/\s+/g, ' ');
      const marketTabs = Array.from(document.querySelectorAll('[data-testid^="trading-market-"]'))
        .map((el) => (el.textContent || '').trim());
      return {
        title: document.title,
        markets: marketTabs,
        hasCryptoPaper: /모의매매[\s\S]{0,80}코인/.test(text),
        snippet: text.slice(0, 420),
      };
    });
    console.log(`PAGE[${tag}]=` + JSON.stringify(info));
  }
} catch (error) {
  console.log('AUDIT_ERROR=' + (error instanceof Error ? error.message : String(error)));
} finally {
  console.log('ERRORS=' + JSON.stringify(Array.from(new Set(errors)).slice(0, 8)));
  await browser.close();
}
