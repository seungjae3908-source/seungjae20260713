import { expect, test } from '@playwright/test';
import { installFullProductFixtures } from './support/full-product-fixtures';

/**
 * 환경설정 → '계좌연동' 클릭이 실제로 화면을 열고, 뒤로가기가 동작하며,
 * 헤더/뒤로가기가 '계정찾기(계정)' 화면과 동일한지 검증한다.
 *
 * 주의: 로컬 Vite 개발 서버는 라우트 첫 진입 시 청크 컴파일로 화면이 한동안 비어 있다.
 * 고정 대기(waitForTimeout) 대신 '실제 요소가 보일 때까지' 기다린다.
 */
test.setTimeout(180_000);

test('계좌연동 열기 · 뒤로가기 · 계정 화면과 동일한 헤더', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(`[pageerror] ${error.message}`));
  page.on('console', (msg) => { if (msg.type() === 'error') errors.push(`[console] ${msg.text()}`); });

  await installFullProductFixtures(page);
  await page.goto('/login');
  await expect(page.getByLabel('아이디')).toBeVisible({ timeout: 120_000 });
  await page.getByLabel('아이디').fill('full-product-e2e');
  await page.getByLabel('비밀번호').fill('Browser-E2E-911!');
  await page.locator('form').getByRole('button', { name: '로그인', exact: true }).click();

  // 1) 기준 화면: '계정' 화면(계정찾기)의 뒤로가기 버튼 스타일
  await page.goto('/account');
  const accountBack = page.getByRole('button', { name: '뒤로 가기' }).first();
  await expect(accountBack).toBeVisible({ timeout: 120_000 });
  const reference = await accountBack.evaluate((el) => {
    const style = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    return { w: Math.round(rect.width), h: Math.round(rect.height), radius: style.borderRadius, bg: style.backgroundColor, border: style.borderTopWidth, icon: Math.round(el.querySelector('svg')?.getBoundingClientRect().width ?? 0) };
  });
  await page.screenshot({ path: '/tmp/account-reference.png' });
  // '계정찾기(계정)' 화면 뒤로가기 버튼의 클래스 계약 (pages/account.tsx backButton)
  const REFERENCE_CLASSES = ['flex', 'h-11', 'w-11', 'items-center', 'justify-center', 'rounded-xl', 'border', 'border-card-border', 'bg-card'];

  // 2) 환경설정 팝업 → '계좌연동' 클릭 (헤더 톱니 진입점 사용)
  const settingsEntry = page.getByTestId('header-settings-link').first();
  await expect(settingsEntry).toBeVisible({ timeout: 60_000 });
  await settingsEntry.click();
  await expect(page.getByTestId('settings-modal')).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('settings-menu-accounts').click();

  const modal = page.getByTestId('account-link-modal');
  await expect(modal).toBeVisible({ timeout: 10_000 });
  await expect(page.getByTestId('settings-modal')).toHaveCount(0);
  await expect(page.getByTestId('account-link-tiles')).toBeVisible();
  await expect(page.getByTestId('account-link-tile-KR')).toBeVisible();

  // 3) 뒤로가기 버튼이 '계정' 화면과 동일한 크기/스타일인지
  const linkBack = page.getByTestId('account-link-back');
  await expect(linkBack).toHaveAttribute('aria-label', '뒤로 가기');
  const actual = await linkBack.evaluate((el) => {
    const style = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    return { w: Math.round(rect.width), h: Math.round(rect.height), radius: style.borderRadius, bg: style.backgroundColor, border: style.borderTopWidth, icon: el.querySelector('svg')?.getBoundingClientRect().width ?? 0 };
  });
  const classes = (await linkBack.getAttribute('class')) ?? '';
  for (const token of REFERENCE_CLASSES) expect(classes.split(/\s+/)).toContain(token);
  expect(actual.w).toBe(44);
  expect(actual.h).toBe(44);
  // 계정 화면의 뒤로가기와 완전히 같은 값이어야 한다(크기·모서리·배경·아이콘).
  expect(actual).toEqual(reference);
  await page.screenshot({ path: '/tmp/account-link-open.png' });

  // 4) 시장 선택 → 안쪽 뒤로가기 → 목록 복귀, 바깥 뒤로가기 → 닫힘
  await page.getByTestId('account-link-tile-KR').click();
  await expect(page.getByTestId('account-link-back')).toHaveAttribute('aria-label', '계좌 선택으로 돌아가기');
  await page.screenshot({ path: '/tmp/account-link-market.png' });
  await page.getByTestId('account-link-back').click();
  await expect(page.getByTestId('account-link-tiles')).toBeVisible();
  await page.getByTestId('account-link-back').click();
  await expect(modal).toHaveCount(0);

  console.log(`DIAG reference=${JSON.stringify(reference)} actual=${JSON.stringify(actual)} errors=${JSON.stringify(errors.slice(0, 3))}`);
  expect(errors.filter((line) => !line.includes('watchlist-sync'))).toEqual([]);
});
