import { chromium } from '@playwright/test';

const log = (m) => console.log(m);

const browser = await chromium.launch({ executablePath: '/usr/bin/chromium-browser', args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
const page = await ctx.newPage();

try {
  await page.goto('https://lsj119.com/', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(2500);

  const pw = page.locator('input[type="password"]').first();
  if (await pw.count() > 0) {
    const email = page.locator('input[type="email"], input[placeholder*="아이디"], input[name="email"]').first();
    if (await email.count() > 0) await email.fill('test');
    await pw.fill('12341234');
    await page.locator('button[type="submit"], button:has-text("로그인")').first().click();
    await page.waitForTimeout(6000);
  }
  log('로그인 후 URL: ' + page.url());

  // 설정 진입점 텍스트 수집
  const navText = await page.locator('nav, aside').first().innerText().catch(() => '(없음)');
  log('사이드바 텍스트: ' + navText.replace(/\s+/g, ' ').slice(0, 300));

  // 설정 버튼 후보 찾기
  const cands = ['a:has-text("설정")', 'button:has-text("설정")', '[aria-label*="설정"]'];
  for (const sel of cands) {
    const c = await page.locator(sel).count();
    log(`후보 ${sel} 개수: ${c}`);
  }

  const target = page.locator('a:has-text("설정"), button:has-text("설정"), [aria-label*="설정"]').first();
  if (await target.count() > 0) {
    await target.click();
    await page.waitForTimeout(2500);
  }
  log('클릭 후 URL: ' + page.url());
  const modal = page.locator('[data-testid="settings-modal"]');
  log('모달 존재: ' + (await modal.count() > 0));
  log('오버레이 존재: ' + (await page.locator('[data-testid="settings-modal-overlay"]').count() > 0));
  log('모달 탭(연결): ' + (await page.locator('[data-testid="settings-modal-tab-connections"]').count() > 0));
  log('모달 탭(규칙): ' + (await page.locator('[data-testid="settings-modal-tab-rules"]').count() > 0));
  const body = await page.locator('body').innerText();
  log('본문에 "텔레그램 알림 연결": ' + body.includes('텔레그램 알림 연결'));
  log('본문에 "계좌 연결 상태" : ' + body.includes('계좌 연결 상태'));
  log('본문에 "이전 설정" : ' + body.includes('이전 설정'));
  log('본문 앞부분: ' + body.replace(/\s+/g, ' ').slice(0, 400));
  await page.screenshot({ path: '/tmp/probe-settings.png', fullPage: false });
  log('스크린샷 저장: /tmp/probe-settings.png');
} catch (e) {
  log('오류: ' + (e instanceof Error ? e.message : String(e)));
} finally {
  await browser.close();
}
