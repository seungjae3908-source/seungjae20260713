import type { Page } from '@playwright/test';
import { expect, test } from './support/full-product-evidence';
import { ageBrowserSession, installFullProductFixtures } from './support/full-product-fixtures';

// 3화면 계약(2026-12-13): 앱은 로그인 게이트(Pixel Floor)와 탭 구조로만 동작한다.
// 예전 메뉴(종목/기술/설정/정보)와 개별 화면(/account, /portfolio, /research-center 등)은
// 모두 사라졌고 남은 링크는 사무실(/office)로 보낸다.
async function loginThroughUi(page: Page) {
  // 미인증 상태에서는 /login(계정 화면)이 뜨고, 로그인 후 바닥(사무실)으로 들어간다.
  await page.goto('/login');
  const loginName = page.getByLabel('아이디');
  const loginPassword = page.getByLabel('비밀번호');
  await expect(loginName).toBeVisible({ timeout: 60_000 });
  await loginName.fill('full-product-e2e');
  await loginPassword.fill('Browser-E2E-911!');
  await page.locator('form').getByRole('button', { name: '로그인', exact: true }).click();
  // 로그인 성공 후 /login 계정 화면이 뜨고, 하단 '주요 메뉴'의 사무실 버튼이 바닥(/office)으로 보낸다.
  const officeNav = page.getByRole('navigation', { name: '주요 메뉴' }).getByRole('button', { name: '사무실', exact: true });
  await expect(officeNav).toBeVisible({ timeout: 30_000 });
  await officeNav.click();
  await expect(page).toHaveURL(/\/office$/u);
  await expect(page.getByTestId('pixel-floor-page')).toBeVisible({ timeout: 30_000 });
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
  await expect(page.getByLabel('아이디')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('pixel-floor-page')).toHaveCount(0);
});

test('legacy links fall back to the office floor and latest tab selection wins without order requests', async ({ page }) => {
  test.setTimeout(180_000);
  const forbidden: string[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    // 주문·이체 API 요청만 금지한다. 읽기 전용 호가창 모듈(/src/components/orderbook-*.tsx)은
    // 주문 권한이 아니므로 Vite 모듈 경로는 대상에서 제외한다.
    if (url.pathname.startsWith('/api/') && /order|cancel|transfer|withdraw/iu.test(url.pathname)) forbidden.push(url.pathname);
  });

  await installFullProductFixtures(page);
  await loginThroughUi(page);

  // E2E 서버는 회귀용으로 /stocks · /account 같은 레거시 화면을 직접 마운트하므로,
  // 사용자 화면 라우터에 존재하지 않는 삭제 경로가 /office 로 접히는지 검증한다.
  for (const legacy of ['/stocks/kr', '/stocks/us', '/coins/spot', '/coins/futures', '/market-rankings', '/market-browser', '/themes', '/news-information', '/learn']) {
    await page.goto(legacy);
    await expect(page).toHaveURL(/\/office$/u, { timeout: 30_000 });
    await expect(page.getByTestId('pixel-floor-page')).toBeVisible();
  }

  const tablist = page.getByRole('tablist').first();
  await tablist.getByRole('tab', { name: '트레이딩', exact: true }).click();
  await tablist.getByRole('tab', { name: '연구실', exact: true }).click();
  await expect(page.getByRole('tab', { name: '연구실', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(page).toHaveURL(/\/lab$/u);
  expect(forbidden).toEqual([]);
});
