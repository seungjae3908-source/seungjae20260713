import { expect, test } from '@playwright/test';
import { installFullProductFixtures } from './support/full-product-fixtures';

/**
 * 설정 팝업 UI 통일 계약 (자동매매 / 계좌연동).
 *
 * - 두 팝업의 껍데기(배경색·모서리·그림자)가 동일해야 한다.
 * - 두 팝업 모두 '← 뒤로가기' + 'X(닫기)' 를 같은 헤더 컴포넌트로 갖는다.
 * - 두 팝업 모두 화면 정중앙에 놓인다(중심 오차 2px 이내).
 * - 저장 성공 시 두 팝업 모두 "저장되었습니다." + [확인] 팝업을 띄운다.
 *
 * 주의: 모든 API 는 page.route 로 대체한다(운영·DB 접근 없음).
 */
test.setTimeout(240_000);

const NOW = '2026-12-11T02:00:00.000Z';

const POLICY = {
  mode: 'paper',
  automaticEnabled: false,
  emergencyStopped: false,
  newEntriesStopped: false,
  marketEnabled: { CRYPTO_FUTURES: true, CRYPTO_SPOT: false },
  totalCapitalKrw: 1_000_000,
  maxOrderKrw: 20_000,
  dailyLossLimitPercent: 3,
  maxAssetPercent: 20,
  maxOpenPositions: 3,
  maxDailyOrders: 10,
  maxConsecutiveLosses: 3,
  bitgetLeverage: 3,
  maxAssetClassKrw: { domestic_stock: 200_000, us_stock: 200_000, crypto_spot: 100_000, crypto_futures: 200_000 },
};

async function mockSettingsApis(page: import('@playwright/test').Page) {
  await page.route('**/api/trade-automation/status', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ policy: POLICY, maximumBitgetLeverage: 5, dataAsOf: NOW }),
  }));
  await page.route('**/api/trade-automation/policy', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ policy: POLICY, maximumBitgetLeverage: 5, dataAsOf: NOW }),
  }));
  await page.route('**/api/accounts/read-only/credentials/**', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ ok: true, configured: true, dataAsOf: NOW }),
  }));
}

type Shell = { bg: string; radius: string; w: number; h: number; cx: number; cy: number };

async function shellOf(page: import('@playwright/test').Page, testId: string): Promise<Shell> {
  return page.getByTestId(testId).evaluate((el) => {
    const style = getComputedStyle(el as HTMLElement);
    const rect = el.getBoundingClientRect();
    return {
      bg: style.backgroundColor,
      radius: style.borderTopLeftRadius,
      w: Math.round(rect.width),
      h: Math.round(rect.height),
      cx: rect.left + rect.width / 2,
      cy: rect.top + rect.height / 2,
    };
  });
}

test('자동매매·계좌연동 팝업: 화이트 테마 · 중앙 정렬 · 뒤로가기/X · 저장 알림 통일', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(`[pageerror] ${error.message}`));

  await installFullProductFixtures(page);
  await mockSettingsApis(page);

  await page.goto('/login');
  await expect(page.getByLabel('아이디')).toBeVisible({ timeout: 120_000 });
  await page.getByLabel('아이디').fill('full-product-e2e');
  await page.getByLabel('비밀번호').fill('Browser-E2E-911!');
  await page.locator('form').getByRole('button', { name: '로그인', exact: true }).click();
  await expect(page.getByTestId('header-settings-link').first()).toBeVisible({ timeout: 60_000 });

  const viewport = page.viewportSize() ?? { width: 1280, height: 720 };

  // 1) 자동매매 팝업
  await page.getByTestId('header-settings-link').first().click();
  await expect(page.getByTestId('settings-modal')).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('settings-menu-auto-trading').click();
  await expect(page.getByTestId('auto-trade-modal')).toBeVisible({ timeout: 15_000 });

  const autoShell = await shellOf(page, 'auto-trade-modal');
  expect(Math.abs(autoShell.cx - viewport.width / 2)).toBeLessThanOrEqual(2);
  expect(Math.abs(autoShell.cy - viewport.height / 2)).toBeLessThanOrEqual(2);
  // 화이트 테마 판정: 배경 밝기가 200 이상(어두운 다크 배경 금지)
  const autoLum = await page.getByTestId('auto-trade-modal').evaluate((el) => {
    const rgb = getComputedStyle(el as HTMLElement).backgroundColor.match(/\d+/g)!.map(Number);
    return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
  });
  expect(autoLum).toBeGreaterThan(200);
  // 뒤로가기 + 닫기 버튼이 같은 헤더 컴포넌트
  await expect(page.getByTestId('auto-trade-back')).toBeVisible();
  await expect(page.getByTestId('auto-trade-close')).toBeVisible();
  const autoBackClass = (await page.getByTestId('auto-trade-back').getAttribute('class')) ?? '';
  const autoCloseClass = (await page.getByTestId('auto-trade-close').getAttribute('class')) ?? '';
  expect(autoBackClass).toBe(autoCloseClass);
  await page.screenshot({ path: '/tmp/ui-unify/01-auto-trade-modal.png' });

  // 2) 자동매매 저장 → "저장되었습니다." + [확인]
  await page.getByTestId('auto-trade-tile-CRYPTO_FUTURES').click();
  await expect(page.getByTestId('auto-trade-capital')).toBeVisible({ timeout: 15_000 });
  await page.getByRole('button', { name: '저장', exact: true }).click();
  const autoConfirm = page.getByTestId('save-confirm-dialog');
  await expect(autoConfirm).toBeVisible({ timeout: 15_000 });
  await expect(autoConfirm).toContainText('저장되었습니다.');
  await page.screenshot({ path: '/tmp/ui-unify/02-auto-trade-saved.png' });
  await page.getByTestId('save-confirm-ok').click();
  await expect(autoConfirm).toHaveCount(0);
  await page.getByTestId('auto-trade-close').click();
  await expect(page.getByTestId('auto-trade-modal')).toHaveCount(0);

  // 3) 계좌연동 팝업 — 껍데기 스타일이 자동매매와 동일해야 한다
  await page.getByTestId('header-settings-link').first().click();
  await expect(page.getByTestId('settings-modal')).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('settings-menu-accounts').click();
  await expect(page.getByTestId('account-link-modal')).toBeVisible({ timeout: 15_000 });
  const linkShell = await shellOf(page, 'account-link-modal');
  expect(linkShell.bg).toBe(autoShell.bg);
  expect(linkShell.radius).toBe(autoShell.radius);
  expect(Math.abs(linkShell.cx - viewport.width / 2)).toBeLessThanOrEqual(2);
  expect(Math.abs(linkShell.cy - viewport.height / 2)).toBeLessThanOrEqual(2);
  await expect(page.getByTestId('account-link-back')).toBeVisible();
  await expect(page.getByTestId('account-link-close')).toBeVisible();
  await page.screenshot({ path: '/tmp/ui-unify/03-account-link-modal.png' });

  // 4) 계좌연동 저장 → 같은 "저장되었습니다." + [확인] 팝업
  await page.getByTestId('account-link-tile-KR').click();
  await expect(page.getByTestId('account-link-form')).toBeVisible({ timeout: 15_000 });
  const inputs = page.getByTestId('account-link-form').locator('input');
  const inputCount = await inputs.count();
  for (let i = 0; i < inputCount; i += 1) await inputs.nth(i).fill(`e2e-key-${i}`);
  await page.getByTestId('account-link-form').getByRole('button', { name: '저장', exact: false }).first().click();
  const linkConfirm = page.getByTestId('save-confirm-dialog');
  await expect(linkConfirm).toBeVisible({ timeout: 15_000 });
  await expect(linkConfirm).toContainText('저장되었습니다.');
  await page.screenshot({ path: '/tmp/ui-unify/04-account-link-saved.png' });
  await page.getByTestId('save-confirm-ok').click();
  await expect(linkConfirm).toHaveCount(0);

  expect(errors).toEqual([]);
});
