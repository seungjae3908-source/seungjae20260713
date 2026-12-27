import { test, expect, type Page } from '@playwright/test';
import {
  APP_NAVIGATION,
  APP_ROUTES,
  MOBILE_NAVIGATION,
  NAVIGATION_FEATURE_DECISIONS,
  SIDEBAR_NAVIGATION,
  UNIFIED_SEARCH_ROUTE_CONTRACT,
  navigationGroupMatches,
} from '../src/lib/app-navigation';
import { installFullProductFixtures } from './support/full-product-fixtures';

// 3화면 계약(2026-12-13): 화면은 사무실(/office) · 트레이딩(/trading) · 연구실(/lab) 세 개만 남는다.
// PC 좌측 사이드바와 하단 탭바('주요 메뉴' 랜드마크)는 사라졌고, Pixel Floor 상단 탭이 모든 메뉴를 담당한다.
const REMOVED_ROUTES = [
  '/stocks/kr', '/stocks/us', '/coins/spot', '/coins/futures',
  '/market-rankings', '/market-browser', '/themes', '/news-information', '/learn',
] as const;

const FLOOR_TABS = ['연구실', '분석실', '신호검색기', '바닥헌터', '트레이딩', '환경설정'] as const;

const ALLOWED_ROUTE_BASES = ['/office', '/trading', '/lab', '/scanner', '/hunter', '/login', '/__'] as const;

function group(id: 'home' | 'technical' | 'information') {
  const found = APP_NAVIGATION.find((item) => item.id === id);
  if (!found) throw new Error(`missing navigation group: ${id}`);
  return found;
}

async function openFloor(page: Page) {
  const fixtures = await installFullProductFixtures(page);
  const forbidden: string[] = [];
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (/order|cancel|transfer|withdraw/iu.test(path)) forbidden.push(`${request.method()} ${path}`);
  });
  await page.goto('/login');
  const loginName = page.getByLabel('아이디');
  const loginPassword = page.getByLabel('비밀번호');
  await expect(loginName).toBeVisible({ timeout: 60_000 });
  await loginName.fill('full-product-e2e');
  await loginPassword.fill('Browser-E2E-911!');
  await page.locator('form').getByRole('button', { name: '로그인', exact: true }).click();
  // 로그인 성공 후 /login 계정 화면이 뜨고, 하단 '주요 메뉴'의 사무실 버튼으로 바닥(/office)에 들어간다.
  const officeNav = page.getByRole('navigation', { name: '주요 메뉴' }).getByRole('button', { name: '사무실', exact: true });
  await expect(officeNav).toBeVisible({ timeout: 30_000 });
  await officeNav.click();
  await expect(page).toHaveURL(/\/office$/u);
  await expect(page.getByTestId('pixel-floor-page')).toBeVisible({ timeout: 30_000 });
  return { fixtures, forbidden };
}

test('navigation metadata has three screens, actual final-main routes, and no duplicate menu hrefs', () => {
  expect(APP_NAVIGATION.map((item) => item.id)).toEqual(['home', 'technical', 'information']);
  expect(APP_NAVIGATION.map((item) => item.label)).toEqual(['사무실', '트레이딩', '연구실']);
  expect(APP_NAVIGATION.map((item) => item.href)).toEqual(['/office', '/trading', '/lab']);

  const menuItems = APP_NAVIGATION.flatMap((item) => item.menu ?? []);
  expect(menuItems.map((item) => item.href)).toEqual(['/office', '/trading', '/lab']);
  expect(new Set(menuItems.map((item) => item.href)).size).toBe(menuItems.length);
  expect(UNIFIED_SEARCH_ROUTE_CONTRACT).toEqual({ primaryEntry: '/trading', searchAlias: '/trading' });

  expect(navigationGroupMatches(group('home'), '/office')).toBe(true);
  expect(navigationGroupMatches(group('home'), '/')).toBe(true);
  expect(navigationGroupMatches(group('technical'), '/trading')).toBe(true);
  expect(navigationGroupMatches(group('information'), '/lab')).toBe(true);
  expect(navigationGroupMatches(group('technical'), '/lab')).toBe(false);
  expect(navigationGroupMatches(group('information'), '/trading')).toBe(false);

  const allHrefs = [
    ...menuItems.map((item) => item.href),
    ...MOBILE_NAVIGATION.flatMap((item) => [item.href, ...(item.menu ?? []).map((menu) => menu.href)]),
    ...APP_NAVIGATION.map((item) => item.href),
  ];
  for (const removed of REMOVED_ROUTES) {
    expect(allHrefs, removed).not.toContain(removed);
    expect(Object.values(APP_ROUTES), removed).not.toContain(removed);
    for (const owner of APP_NAVIGATION) expect(navigationGroupMatches(owner, removed), `${owner.id} ${removed}`).toBe(false);
  }

  // 남은 경로 상수는 세 화면 · 바닥 탭 두 개(신호검색기/바닥헌터) · 로그인 · 테스트 전용 중 하나로만 접힌다.
  for (const [key, value] of Object.entries(APP_ROUTES)) {
    const base = value.split('?')[0];
    expect(ALLOWED_ROUTE_BASES, `${key}=${value}`).toContain(base);
  }
  // 검색기와 바닥헌터는 내비게이션 그룹이 아니라 Pixel Floor 탭이다.
  expect(APP_NAVIGATION.some((item) => item.href === APP_ROUTES.scanner)).toBe(false);
  expect(APP_NAVIGATION.some((item) => item.href === '/hunter')).toBe(false);
  expect(APP_ROUTES.scanner).toBe('/scanner');

  // Mobile tab bar: 세 화면만 남겼으므로 탭도 세 개다. 사이드바 목적지와 완전히 같다.
  expect(MOBILE_NAVIGATION.map((item) => item.label)).toEqual(['사무실', '트레이딩', '연구실']);
  expect(MOBILE_NAVIGATION.map((item) => item.href)).toEqual(['/office', '/trading', '/lab']);
  expect(SIDEBAR_NAVIGATION.map((section) => section.label)).toEqual(['사무실', '트레이딩', '연구실']);
  for (const section of SIDEBAR_NAVIGATION) {
    for (const item of section.items) {
      expect(MOBILE_NAVIGATION.map((tab) => tab.href), item.href).toContain(item.href);
    }
  }
  expect(Object.keys(NAVIGATION_FEATURE_DECISIONS)).toEqual(['office', 'trading', 'lab']);
});

test('three-screen floor tabs own navigation at 1440px and legacy sidebar landmarks are gone', async ({ page }) => {
  const { forbidden } = await openFloor(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/office');
  await expect(page.getByTestId('pixel-floor-page')).toBeVisible();

  // PC 좌측 사이드바 · 하단 탭바의 '주요 메뉴' 랜드마크는 더 이상 없다.
  await expect(page.getByRole('navigation', { name: '주요 메뉴' })).toHaveCount(0);
  await expect(page.getByTestId('desktop-sidebar')).toHaveCount(0);

  const tablist = page.getByRole('tablist').first();
  await expect(tablist.getByRole('tab')).toHaveText([...FLOOR_TABS]);
  for (const label of FLOOR_TABS) {
    await expect(page.getByRole('tab', { name: label, exact: true })).toBeVisible();
  }
  for (const removedLabel of ['홈', '종목', '통합검색', '국내주식', '미국주식', '코인현물', '코인선물', '시장 순위', '시장 탐색', '테마', '투자 공부', '자동매매', '검색기']) {
    // 4시장 선택 탭(국내주식 등)은 본문 안에 있으므로, 최상단 바닥 탭리스트만 검사한다.
    await expect(tablist.getByRole('tab', { name: removedLabel, exact: true })).toHaveCount(0);
  }
  await expect(page.getByRole('tab', { name: '분석실', exact: true })).toHaveAttribute('aria-selected', 'true');

  await page.getByRole('tab', { name: '트레이딩', exact: true }).click();
  await expect(page).toHaveURL(/\/trading$/u);
  await expect(page.getByRole('tab', { name: '트레이딩', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('tab', { name: '분석실', exact: true })).toHaveAttribute('aria-selected', 'false');
  await expect(page.getByRole('navigation', { name: '주요 메뉴' })).toHaveCount(0);

  const boxes = await tablist.getByRole('tab').evaluateAll((elements) =>
    elements.map((element) => {
      const rect = element.getBoundingClientRect();
      return { left: rect.left, right: rect.right, width: rect.width, height: rect.height };
    }));
  for (const box of boxes) {
    expect(box.width).toBeGreaterThan(0);
    expect(box.height).toBeGreaterThanOrEqual(32);
    expect(box.left).toBeGreaterThanOrEqual(0);
    expect(box.right).toBeLessThanOrEqual(1440);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(forbidden).toEqual([]);
});

for (const width of [360, 390, 430, 1023, 1024]) {
  test(`six top-level floor tabs avoid overflow at ${width}px`, async ({ page }) => {
    const { forbidden } = await openFloor(page);
    await page.setViewportSize({ width, height: width >= 1024 ? 900 : 844 });
    await page.goto('/office');
    await expect(page.getByTestId('pixel-floor-page')).toBeVisible();

    const tablist = page.getByRole('tablist').first();
    await expect(tablist.getByRole('tab')).toHaveCount(FLOOR_TABS.length);
    for (const label of FLOOR_TABS) {
      const tab = page.getByRole('tab', { name: label, exact: true });
      await expect(tab).toBeVisible();
      const box = await tab.boundingBox();
      expect(box?.width ?? 0, `${width}px ${label}`).toBeGreaterThan(0);
      expect((box?.x ?? 0) + (box?.width ?? 0), `${width}px ${label}`).toBeLessThanOrEqual(width);
    }

    await page.getByRole('tab', { name: '트레이딩', exact: true }).click();
    await expect(page).toHaveURL(/\/trading$/u);
    await expect(page.getByRole('tab', { name: '트레이딩', exact: true })).toHaveAttribute('aria-selected', 'true');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    expect(forbidden).toEqual([]);
  });
}

test('keyboard focus and Enter/Space activate floor tabs without losing selection', async ({ page }) => {
  const { forbidden } = await openFloor(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/office');

  const trading = page.getByRole('tab', { name: '트레이딩', exact: true });
  await trading.focus();
  await expect(trading).toBeFocused();
  await trading.press('Enter');
  await expect(page).toHaveURL(/\/trading$/u);
  await expect(trading).toHaveAttribute('aria-selected', 'true');

  const lab = page.getByRole('tab', { name: '연구실', exact: true });
  await lab.focus();
  await expect(lab).toBeFocused();
  await page.keyboard.press('Space');
  await expect(page).toHaveURL(/\/lab$/u);
  await expect(lab).toHaveAttribute('aria-selected', 'true');
  await expect(trading).toHaveAttribute('aria-selected', 'false');

  // 탭은 키보드 순서대로 접근 가능하다.
  await trading.focus();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('tab', { name: '환경설정', exact: true })).toBeFocused();
  expect(forbidden).toEqual([]);
});

test('removed screen URLs fall back to the office floor instead of 404', async ({ page }) => {
  test.setTimeout(240_000);
  await openFloor(page);
  await page.setViewportSize({ width: 430, height: 932 });
  for (const route of REMOVED_ROUTES) {
    await page.goto(route, { waitUntil: 'commit' });
    await expect(page, route).toHaveURL(/\/office$/u, { timeout: 30_000 });
    await expect(page.getByTestId('pixel-floor-page')).toBeVisible();
    await expect(page.getByRole('tab', { name: '분석실', exact: true })).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByText('페이지를 찾을 수 없습니다')).toHaveCount(0);
  }
});

test('floor tabs reach scanner, bottom hunter, and the three screens without legacy route confusion', async ({ page }) => {
  test.setTimeout(180_000);
  await openFloor(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/office');

  const cases = [
    ['신호검색기', '/scanner'],
    ['바닥헌터', '/hunter'],
    ['트레이딩', '/trading'],
    ['분석실', '/office'],
    ['연구실', '/lab'],
  ] as const;

  for (const [label, route] of cases) {
    await page.getByRole('tab', { name: label, exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`${route.replaceAll('/', '\\/')}$`));
    await expect(page.getByRole('tab', { name: label, exact: true })).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByTestId('pixel-floor-page')).toBeVisible();
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('mobile floor keeps all six tabs visible and reachable at 390px', async ({ page }) => {
  await openFloor(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/office');

  await expect(page.getByRole('navigation', { name: '주요 메뉴' })).toHaveCount(0);
  await expect(page.getByRole('tablist').first().getByRole('tab')).toHaveText([...FLOOR_TABS]);

  await page.getByRole('tab', { name: '트레이딩', exact: true }).click();
  await expect(page).toHaveURL(/\/trading$/u);
  await expect(page.getByRole('tab', { name: '트레이딩', exact: true })).toHaveAttribute('aria-selected', 'true');

  await page.getByRole('tab', { name: '바닥헌터', exact: true }).click();
  await expect(page).toHaveURL(/\/hunter$/u);
  await expect(page.getByRole('tab', { name: '바닥헌터', exact: true })).toHaveAttribute('aria-selected', 'true');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('direct URL, reload, back/forward, active tab state, and visibility return stay stable', async ({ page }) => {
  test.setTimeout(240_000);
  await openFloor(page);
  await page.setViewportSize({ width: 390, height: 844 });

  for (const [route, label] of [
    ['/office', '분석실'],
    ['/trading', '트레이딩'],
    ['/lab', '연구실'],
    ['/scanner', '신호검색기'],
    ['/hunter', '바닥헌터'],
  ] as const) {
    await page.goto(route);
    await expect(page.getByTestId('pixel-floor-page')).toBeVisible();
    await expect(page.getByRole('tab', { name: label, exact: true })).toHaveAttribute('aria-selected', 'true');
  }

  await page.goto('/trading');
  await page.reload();
  await expect(page.getByTestId('pixel-floor-page')).toBeVisible();
  await expect(page.getByRole('tab', { name: '트레이딩', exact: true })).toHaveAttribute('aria-selected', 'true');

  await page.goto('/lab');
  await expect(page.getByRole('tab', { name: '연구실', exact: true })).toHaveAttribute('aria-selected', 'true');
  await page.goto('/office');
  await expect(page.getByRole('tab', { name: '분석실', exact: true })).toHaveAttribute('aria-selected', 'true');
  await page.goBack();
  await expect(page.getByRole('tab', { name: '연구실', exact: true })).toHaveAttribute('aria-selected', 'true');
  await page.goForward();
  await expect(page.getByRole('tab', { name: '분석실', exact: true })).toHaveAttribute('aria-selected', 'true');

  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect(page.getByRole('tab', { name: '분석실', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('pixel-floor-page')).toBeVisible();
});
