import { chromium } from '@playwright/test';

const BASE = 'http://127.0.0.1:8080';
const out = [];
const log = (...args) => { out.push(args.join(' ')); console.log(...args); };

const browser = await chromium.launch({ executablePath: '/usr/bin/chromium-browser', args: ['--no-sandbox'] });
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
page.on('console', (msg) => { if (msg.type() === 'error') log('CONSOLE_ERR', msg.text().slice(0, 120)); });

await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(3000);
const textInput = page.locator('input[type="text"]').first();
if (await textInput.count()) {
  await textInput.fill('test');
  await page.locator('input[type="password"]').first().fill('12341234');
  await page.getByRole('button', { name: '로그인', exact: true }).last().click();
  await page.waitForTimeout(5000);
}
log('logged_in_url', page.url());
await page.goto(`${BASE}/trading`, { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(9000);

const metrics = await page.locator('[data-testid^="tdash-metric-"]').allInnerTexts();
log('metrics', JSON.stringify(metrics));
const pageText = await page.locator('[data-testid="tdash-page"]').innerText().catch(() => 'none');
log('page', pageText);
const regime = await page.locator('[data-testid="tdash-regime"]').innerText().catch(() => 'none');
log('regime', regime.replace(/\n/g, ' | ').slice(0, 400));
const autoBtn = await page.locator('[data-testid="tdash-auto"]').innerText().catch(() => 'none');
const manualBtn = await page.locator('[data-testid="tdash-manual"]').innerText().catch(() => 'none');
log('buttons', `auto=${autoBtn} manual=${manualBtn}`);
const trades = await page.locator('[data-testid="tdash-trades"]').count();
log('trades_table', trades);
await page.screenshot({ path: '/tmp/tdash.png', fullPage: true });

await browser.close();
