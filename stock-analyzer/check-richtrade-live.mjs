import { chromium } from '@playwright/test';

const OUT = [];
const log = (m) => { OUT.push(m); console.log(m); };

const browser = await chromium.launch({ executablePath: '/usr/bin/chromium-browser', args: ['--no-sandbox','--disable-dev-shm-usage'] });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
const page = await ctx.newPage();
const failed = [];
page.on('response', (r) => { if (r.status() >= 500) failed.push(`${r.status()} ${r.url()}`); });

try {
  await page.goto('https://lsj119.com/', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(3000);

  // 로그인 폼
  const emailInput = page.locator('input[type="email"], input[placeholder*="아이디"], input[name="email"]').first();
  const pwInput = page.locator('input[type="password"]').first();
  if (await pwInput.count() === 0) {
    log('로그인 폼 미노출 — 이미 로그인 상태이거나 진입 화면 다름');
  } else {
    if (await emailInput.count() > 0) await emailInput.fill('test');
    await pwInput.fill('12341234');
    const btn = page.locator('button[type="submit"], button:has-text("로그인")').first();
    await btn.click();
    await page.waitForTimeout(6000);
  }
  const bodyAfterLogin = await page.locator('body').innerText();
  log('로그인 후 화면에 "로그아웃" 있음: ' + bodyAfterLogin.includes('로그아웃'));
  log('로그인 후 화면에 "test" 있음: ' + /test|테스트/.test(bodyAfterLogin));

  // 자동매매 화면
  await page.goto('https://lsj119.com/auto-trading', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(9000);

  const preset = page.locator('[data-testid="richtrade-preset"]');
  const count = await preset.count();
  log('프리셋 카드 존재: ' + (count > 0));
  if (count > 0) {
    const text = await preset.first().innerText();
    log('카드 문구 일부: ' + text.replace(/\s+/g, ' ').slice(0, 220));
    const applyBtn = preset.first().locator('[data-testid="richtrade-preset-apply"]');
    log('반영 버튼 존재: ' + (await applyBtn.count() > 0));
    await applyBtn.click();
    await page.waitForTimeout(1200);
    const msg = await page.locator('p[role="status"]').first().innerText().catch(() => '(메시지 없음)');
    log('버튼 클릭 후 메시지: ' + msg.replace(/\s+/g, ' ').slice(0, 300));
    const lev = await page.locator('label:has-text("Bitget 레버리지") select').inputValue().catch(() => '(없음)');
    log('반영된 레버리지 값: ' + lev);
  }
  // 레이아웃 넘침 확인
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  log('가로 넘침 px: ' + overflow);
  await page.screenshot({ path: '/tmp/richtrade.png', fullPage: false });
  log('스크린샷: /tmp/richtrade.png');
} catch (e) {
  log('오류: ' + (e instanceof Error ? e.message : String(e)));
} finally {
  log('500 이상 응답 수: ' + failed.length);
}

await browser.close();
