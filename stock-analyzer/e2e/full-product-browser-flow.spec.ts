import type { Page } from '@playwright/test';
import { expect, test } from './support/full-product-evidence';
import { ageBrowserSession, installFullProductFixtures } from './support/full-product-fixtures';

// 3화면 계약(2026-12-13): 앱은 로그인 게이트(Pixel Floor)와 탭 구조로만 동작한다.
// 예전 메뉴(종목/기술/설정/정보)와 개별 화면(/account, /portfolio, /research-center 등)은
// 모두 사라졌고 남은 링크는 사무실(/office)로 보낸다.
async function loginThroughUi(page: Page) {
  await page.goto('/office');
  await expect(page.getByTestId('login-gate')).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('login-gate-id').fill('full-product-e2e');
  await page.getByTestId('login-gate-pw').fill('Browser-E2E-911!');
  await page.getByTestId('login-gate-pw').press('Enter');
  await expect(page.getByTestId('pixel-floor-page')).toBeVisible({ timeout: 15_000 });
}

test('real user path stays coherent from login through session expiry', async ({ page }) => {
  const fixtures = await installFullProductFixtures(page);

  await loginThroughUi(page);

  // 바닥 화면의 탭 계약: 연구실 / 분석실 / 신호검색기 / 바닥헌터 / 트레이딩 / 환경설정.
  const tablist = page.getByRole('tablist').first();
  await expect(tablist.getByRole('tab', { name: '연구실', exact: true })).toBeVisible();
  await expect(tablist.getByRole('tab', { name: '트레이딩', exact: true })).toBeVisible();

  await tablist.getByRole('tab', { name: '트레이딩', exact: true }).click();
  await expect(page).toHaveURL(/\/trading$/u);
  await expect(page.getByRole('tab', { name: '트레이딩', exact: true })).toHaveAttribute('aria-selected', 'true');

  await page.getByRole('tab', { name: '연구실', exact: true }).click();
  await expect(page).toHaveURL(/\/lab$/u);
  await expect(page.getByRole('tab', { name: '연구실', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('pixel-floor-page')).toBeVisible();

  await page.reload();
  await expect(page).toHaveURL(/\/lab$/u);
  await expect(page.getByTestId('pixel-floor-page')).toBeVisible();
  await expect(page.getByRole('tab', { name: '연구실', exact: true })).toHaveAttribute('aria-selected', 'true');

  fixtures.expireSession();
  await ageBrowserSession(page);
  await page.reload();
  await expect(page.getByTestId('login-gate')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('pixel-floor-page')).toHaveCount(0);
});

test('legacy links fall back to the office floor and latest tab selection wins without order requests', async ({ page }) => {
  const forbidden: string[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (/order|cancel|transfer|withdraw/iu.test(url.pathname)) forbidden.push(url.pathname);
  });

  await installFullProductFixtures(page);
  await loginThroughUi(page);

  for (const legacy of ['/stocks', '/account', '/portfolio', '/research-center', '/auto-trading', '/paper-trading', '/ai-chart']) {
    await page.goto(legacy);
    await expect(page).toHaveURL(/\/office$/u);
    await expect(page.getByTestId('pixel-floor-page')).toBeVisible();
  }

  const tablist = page.getByRole('tablist').first();
  await tablist.getByRole('tab', { name: '트레이딩', exact: true }).click();
  await tablist.getByRole('tab', { name: '연구실', exact: true }).click();
  await expect(page.getByRole('tab', { name: '연구실', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(page).toHaveURL(/\/lab$/u);
  expect(forbidden).toEqual([]);
});
