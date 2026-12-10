import { chromium } from '@playwright/test';
const browser = await chromium.launch({ executablePath: '/usr/bin/chromium-browser', args: ['--no-sandbox'] });
const page = await browser.newPage({ viewport: { width: 1440, height: 1100 } });
await page.goto('http://127.0.0.1:8080/', { waitUntil: 'domcontentloaded' });
const idf = page.getByPlaceholder('한글·영문·숫자 2~20자');
await idf.waitFor({ state: 'visible', timeout: 60000 });
await idf.fill('test');
await page.getByPlaceholder('8자 이상').fill('12341234');
await page.locator('button', { hasText: '로그인' }).last().click();
await page.waitForTimeout(6000);
await page.goto('http://127.0.0.1:8080/trading', { waitUntil: 'commit', timeout: 90000 });
await page.waitForTimeout(14000);
for (const label of ['코인선물', '코인현물']) {
  const tab = page.locator('button', { hasText: label }).first();
  if (await tab.count()) {
    await tab.click();
    await page.waitForTimeout(12000);
    const regime = await page.locator('[data-testid="tdash-regime"]').innerText().catch(() => 'none');
    console.log('[' + label + ']', regime.replace(/\n/g, ' | ').slice(0, 420));
  }
}
await page.screenshot({ path: '/tmp/tdash2.png', fullPage: true });
await browser.close();
