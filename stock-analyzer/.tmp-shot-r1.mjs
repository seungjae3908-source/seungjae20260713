import { chromium } from '@playwright/test';
const url = 'http://127.0.0.1:5199/ai-research-team';
const shots = [
  { name: 'r1-1440', width: 1440, height: 900 },
  { name: 'r1-834', width: 834, height: 1112 },
  { name: 'r1-390', width: 390, height: 844 },
];
const browser = await chromium.launch({ executablePath: '/usr/bin/chromium-browser', args: ['--no-sandbox'] });
for (const shot of shots) {
  const ctx = await browser.newContext({ viewport: { width: shot.width, height: shot.height }, deviceScaleFactor: 1, locale: 'ko-KR' });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(url, { waitUntil: 'networkidle' });
  await page.waitForTimeout(1200);
  await page.screenshot({ path: `/tmp/${shot.name}.png`, fullPage: false });
  console.log(shot.name, 'text:', (await page.locator('body').innerText()).slice(0, 200).replace(/\n/g, ' | '));
  if (errors.length) console.log('  pageerrors:', errors.slice(0, 3));
  await ctx.close();
}
await browser.close();
