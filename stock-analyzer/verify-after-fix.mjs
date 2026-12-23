import { chromium } from '@playwright/test';

const BASE = 'https://lsj119.com';
const browser = await chromium.launch({ executablePath: '/usr/bin/chromium-browser', args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
const page = await ctx.newPage();
const errs = [];
page.on('console', m => { if (m.type() === 'error') errs.push('console:' + m.text().slice(0, 160)); });
page.on('pageerror', e => errs.push('pageerror:' + String(e).slice(0, 200)));
page.on('response', r => { const s = r.status(); if (s >= 400 && new URL(r.url()).pathname.startsWith('/api/')) errs.push(`http ${s} ${new URL(r.url()).pathname}`); });

const log = (...a) => console.log(...a);
await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(3500);
await page.getByLabel('아이디').first().fill('test');
await page.getByLabel('비밀번호').first().fill('12341234');
await page.getByRole('button', { name: '로그인', exact: true }).first().click();
await page.waitForTimeout(6000);

// 1) 텔레그램 최소 딥링크
await page.goto(BASE + '/ai-chart?assetType=stock&market=KR&symbol=005930', { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(15000);
let body = (await page.locator('body').innerText()).replace(/\s+/g, ' ');
let canvases = await page.locator('canvas').count();
log('DEEPLINK_MISSING_TF:', /종목 미선택/.test(body) ? 'FAIL(미선택)' : 'PASS', '| canvas=', canvases, '| 005930=', body.includes('005930'), '| msg=', body.includes('자동 종목 선택을 하지 않습니다') ? 'rejected' : 'ok');
await page.screenshot({ path: '/tmp/v2-deeplink.png' });

// 2) 전체 파라미터 딥링크
await page.goto(BASE + '/ai-chart?assetType=stock&market=KR&symbol=005930&ticker=005930&name=%EC%82%BC%EC%84%B1%EC%A0%84%EC%9E%90&timeframe=5m', { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(13000);
body = (await page.locator('body').innerText()).replace(/\s+/g, ' ');
canvases = await page.locator('canvas').count();
log('DEEPLINK_FULL:', /종목 미선택/.test(body) ? 'FAIL' : 'PASS', '| canvas=', canvases, '| 삼성전자=', body.includes('삼성전자'));

// 3) 차트 조작 버튼
const buttons = await page.locator('button').evaluateAll(els => els.map(e => (e.innerText || '').replace(/\s+/g, ' ').trim()).filter(Boolean));
const wanted = ['1분', '5분', '15분', '1시간', '4시간', '일봉', 'MA', '볼린저', '거래량'];
log('CHART_BUTTONS:', wanted.map(w => `${w}:${buttons.includes(w) ? 'Y' : 'N'}`).join(' '));
for (const w of ['15분', '일봉', 'MA', '볼린저', '거래량']) {
  const btn = page.getByRole('button', { name: w, exact: true }).first();
  if (await btn.count()) { await btn.click(); await page.waitForTimeout(3000); }
}
canvases = await page.locator('canvas').count();
body = (await page.locator('body').innerText()).replace(/\s+/g, ' ');
log('CHART_AFTER_TOGGLES: canvas=', canvases, '| NaN=', body.includes('NaN'), '| undefined=', body.includes('undefined'));
await page.screenshot({ path: '/tmp/v2-chart-toggle.png' });

// 4) 자동매매 설정 섹션 + 프리셋
await page.goto(BASE + '/auto-trading', { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(8000);
const tabs = page.locator('[data-testid="trading-section-tabs"] button');
const tabCount = await tabs.count();
const tabLabels = await tabs.evaluateAll(els => els.map(e => (e.innerText || '').replace(/\s+/g, ' ').trim()));
log('SECTION_TABS:', tabCount, JSON.stringify(tabLabels));
for (let i = 0; i < tabCount; i++) {
  await tabs.nth(i).click(); await page.waitForTimeout(2500);
}
const settingsIdx = tabLabels.findIndex(t => t.includes('설정'));
if (settingsIdx >= 0) { await tabs.nth(settingsIdx).click(); await page.waitForTimeout(4000); }
// '고급 설정' 접이식 패널을 펼쳐야 프리셋이 보인다.
const advanced = page.locator('[data-testid="auto-trading-advanced-settings"] summary').first();
if (await advanced.count()) { await advanced.click(); await page.waitForTimeout(2500); }
const hasPreset = await page.locator('[data-testid="richtrade-preset"]').count();
const hasApply = await page.locator('[data-testid="richtrade-preset-apply"]').count();
log('PRESET: card=', hasPreset, 'apply=', hasApply);
let presetMsg = '(n/a)';
if (hasApply) {
  const before = await page.locator('body').innerText();
  try {
    const apply = page.locator('[data-testid="richtrade-preset-apply"]').first();
    await apply.scrollIntoViewIfNeeded();
    await apply.click({ timeout: 5000 });
    await page.waitForTimeout(3500);
    presetMsg = (await page.locator('p[role="status"]').first().innerText().catch(() => '(none)')).replace(/\s+/g, ' ').slice(0, 180);
  } catch (e) { presetMsg = 'CLICK_FAILED: ' + String(e).slice(0, 120); }
  const after = await page.locator('body').innerText();
  log('PRESET_APPLY:', presetMsg, '| liveStopBefore=', /실거래[^]{0,20}정지/.test(before), 'liveStopAfter=', /실거래[^]{0,20}정지/.test(after));
}
await page.screenshot({ path: '/tmp/v2-auto-settings.png' });

// 5) 설정 모달 재확인
await page.locator('[data-testid="header-settings-link"]').first().click().catch(async () => {
  await page.goto(BASE + '/settings', { waitUntil: 'domcontentloaded' }); await page.waitForTimeout(5000);
  await page.locator('[data-testid="header-settings-link"]').first().click();
});
await page.waitForTimeout(1000);
log('SETTINGS_MODAL:', await page.locator('[data-testid="settings-modal"]').first().isVisible().catch(() => false));
await page.locator('[data-testid="settings-menu-account"]').click(); await page.waitForTimeout(700);
log('SETTINGS_ACCOUNT_ID:', (await page.locator('[data-testid="settings-account-id"]').first().innerText().catch(() => '')).trim());
await page.screenshot({ path: '/tmp/v2-settings-modal.png' });

log('PAGE_ERRORS:', errs.length, JSON.stringify([...new Set(errs)].slice(0, 6)));
await browser.close();
