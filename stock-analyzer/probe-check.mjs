import { chromium } from '@playwright/test';
const base = process.argv[2] || 'http://127.0.0.1:8080/';
const b = await chromium.launch({ executablePath: '/usr/bin/chromium-browser', args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const p = await (await b.newContext({ viewport: { width: 1440, height: 1000 } })).newPage();
const errs = [];
p.on('pageerror', e => errs.push(e.message.slice(0, 120)));
await p.goto(base, { waitUntil: 'domcontentloaded', timeout: 60000 });
await p.waitForTimeout(3000);
const gear = p.locator('[data-testid="header-settings-link"]');
console.log('설정버튼 수:', await gear.count());
if (await gear.count()) { await gear.first().click(); await p.waitForTimeout(1500); }
console.log('모달:', await p.locator('[data-testid="settings-modal"]').count());
console.log('메뉴:', (await p.locator('[data-testid^="settings-menu-"]').allInnerTexts().catch(() => [])).map(s => s.replace(/\s+/g, ' ').trim()).join(' | '));
await p.screenshot({ path: '/tmp/check-modal.png' });
console.log('ERRORS:', errs.slice(0, 3).join(' | ') || 'none');
await b.close();
