import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page, type Route } from '@playwright/test';

const E2E_USER_ID = '44444444-4444-4444-8444-444444444444';
const E2E_AUTH_STORAGE_KEY = 'sb-127-auth-token';
const NOW = '2026-08-26T07:30:00.000Z';

/*
 * 3화면 계약(2026-12-13): 지수·시황 · 관심종목 · 가격 알림 · 종목 정보 · 연구센터 ·
 * 포트폴리오 · 계정 화면은 제품에서 삭제되었고, 사용자 화면은 Pixel Floor 탭
 * (연구실 · 분석실 · 신호검색기 · 바닥헌터 · 트레이딩)로만 남았다.
 *
 * 예전 화면의 하단 BottomNav 스크롤 셸(data-route-title 기반 CSS)은 더 이상 사용자
 * 경로에 존재하지 않는다. 현재 모바일 스크롤 계약은 Pixel Floor 셸이 소유한다:
 * 고정 헤더(상태 줄 + 탭)는 움직이지 않고, 본문(.pixel-floor-body)만 스크롤하며,
 * 문서는 스크롤되지 않고 가로 넘침도 없다.
 */
const FLOOR_ROUTES = [
  { path: '/office', tab: '분석실' },
  { path: '/trading', tab: '트레이딩' },
  { path: '/lab', tab: '연구실' },
  { path: '/scanner', tab: '신호검색기' },
  { path: '/hunter', tab: '바닥헌터' },
] as const;

// 삭제된 화면으로 들어오는 옛 링크는 404 대신 사무실(/office)로 접힌다.
// (E2E 전용 레거시 픽스처 라우트가 가로채지 않는 대표 경로)
const REMOVED_ROUTE_FALLBACKS = [
  '/market-rankings',
  '/stocks/kr',
  '/news-information',
  '/themes',
] as const;

function source(relativePath: string) {
  return fs.readFileSync(path.resolve(process.cwd(), relativePath), 'utf8');
}

function fulfill(route: Route, body: unknown, status = 200) {
  return route.fulfill({ status, contentType: 'application/json; charset=utf-8', body: JSON.stringify(body) });
}

async function installSessionAndMocks(page: Page) {
  await page.addInitScript(({ storageKey, userId, now }) => {
    const encode = (value: Record<string, unknown>) => window.btoa(JSON.stringify(value))
      .replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
    const expiresAt = 4_102_444_800;
    const accessToken = `${encode({ alg: 'none', typ: 'JWT' })}.${encode({ sub: userId, role: 'authenticated', exp: expiresAt })}.e2e`;
    window.localStorage.setItem(storageKey, JSON.stringify({
      access_token: accessToken,
      refresh_token: 'e2e-refresh-token',
      expires_in: 3600,
      expires_at: expiresAt,
      token_type: 'bearer',
      user: {
        id: userId,
        aud: 'authenticated',
        role: 'authenticated',
        email: 'remaining-scroll-shell@accounts.invalid',
        app_metadata: { provider: 'email', providers: ['email'] },
        user_metadata: { display_name: '스크롤 QA 관리자' },
        identities: [],
        created_at: now,
      },
    }));
  }, { storageKey: E2E_AUTH_STORAGE_KEY, userId: E2E_USER_ID, now: NOW });

  await page.route('**/__e2e-supabase/**', async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname.endsWith('/rest/v1/profiles')) {
      return fulfill(route, {
        id: E2E_USER_ID,
        login_name: 'remaining-scroll-shell',
        display_name: '스크롤 QA 관리자',
        role: 'admin',
        status: 'approved',
        membership_level: 'admin',
        is_active: true,
        permissions_updated_at: NOW,
        updated_at: NOW,
      });
    }
    if (pathname.endsWith('/auth/v1/user')) {
      return fulfill(route, {
        id: E2E_USER_ID,
        aud: 'authenticated',
        role: 'authenticated',
        email: 'remaining-scroll-shell@accounts.invalid',
        app_metadata: { provider: 'email', providers: ['email'] },
        user_metadata: { display_name: '스크롤 QA 관리자' },
        identities: [],
        created_at: NOW,
      });
    }
    if (pathname.includes('/rest/v1/portfolio_holdings')) return fulfill(route, []);
    if (pathname.includes('/rest/v1/')) return fulfill(route, []);
    return fulfill(route, { ok: true });
  });

  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    const pathname = url.pathname;
    if (pathname === '/api/notifications/price-alerts') return fulfill(route, { alerts: [] });
    if (pathname === '/api/notifications/history') return fulfill(route, { notifications: [] });
    if (pathname === '/api/crypto/status') return fulfill(route, { upbit: { ok: true }, bitget: { ok: true } });
    if (pathname === '/api/crypto/spot/markets') return fulfill(route, { markets: [] });
    if (pathname === '/api/crypto/spot/tickers') return fulfill(route, { tickers: [], updatedAt: NOW });
    if (pathname === '/api/crypto/futures/tickers') return fulfill(route, { tickers: [], updatedAt: NOW });
    if (pathname.includes('/portfolio/intelligence')) {
      return fulfill(route, { ok: false, status: 'UNAVAILABLE', portfolio: null }, 503);
    }
    if (pathname.includes('/research-center') || pathname.includes('/strategy-promotion')) {
      return fulfill(route, { ok: false, items: [], promotionCandidates: 0 }, 503);
    }
    if (pathname.includes('/briefing')) return fulfill(route, { headline: '스크롤 QA', lines: [] });
    if (pathname.includes('/sector')) return fulfill(route, { sectors: [] });
    if (pathname.includes('/special-feed')) {
      const asset = url.searchParams.get('asset') === 'coin' ? 'coin' : 'stock';
      const market = asset === 'coin' ? (url.searchParams.get('market') === 'futures' ? 'futures' : 'spot') : 'KR';
      return fulfill(route, { ok: true, asset, market, items: [], count: 0, latestDays: 7, updatedAt: NOW });
    }
    return fulfill(route, {
      ok: true,
      items: [],
      results: [],
      rows: [],
      quotes: [],
      alerts: [],
      notifications: [],
      sectors: [],
      positive: [],
      negative: [],
    });
  });
}

async function expectNoHorizontalOverflow(page: Page) {
  const value = await page.evaluate(() => Math.max(
    document.documentElement.scrollWidth,
    document.body.scrollWidth,
  ) - window.innerWidth);
  expect(value).toBeLessThanOrEqual(1);
}

async function wheelTargetInsideScrollOwner(scroll: ReturnType<Page['locator']>) {
  return scroll.evaluate((node) => {
    const rect = node.getBoundingClientRect();
    const x = rect.left + Math.min(Math.max(rect.width / 2, 1), Math.max(1, rect.width - 1));
    const y = rect.top + Math.min(Math.max(rect.height / 2, 1), Math.max(1, rect.height - 1));
    const hit = document.elementFromPoint(x, y);
    return {
      x,
      y,
      hitInside: Boolean(hit && node.contains(hit)),
      clientHeight: (node as HTMLElement).clientHeight,
      scrollHeight: (node as HTMLElement).scrollHeight,
    };
  });
}

/**
 * Pixel Floor 셸의 모바일 스크롤 소유권을 검증한다.
 * - 헤더(상태 줄 + 상단 탭)는 스크롤 컨테이너 밖에 고정되어 움직이지 않는다.
 * - 본문(.pixel-floor-body)이 유일한 세로 스크롤 소유자이며 문서는 스크롤되지 않는다.
 */
async function expectFloorOwnsContentScroll(
  page: Page,
  options: { path?: string; tab: string },
) {
  await page.goto(options.path ?? '/office');

  const shell = page.getByTestId('pixel-floor-page');
  await expect(shell).toBeVisible({ timeout: 30_000 });

  // 3화면 계약: 상단 탭에는 남은 화면만 있고, 현재 경로의 탭이 선택된다.
  const header = shell.locator('header').first();
  const tablist = header.getByRole('tablist');
  await expect(tablist.getByRole('tab')).toHaveText([
    '연구실', '분석실', '신호검색기', '바닥헌터', '트레이딩', '환경설정',
  ]);
  await expect(tablist.getByRole('tab', { name: options.tab, exact: true })).toHaveAttribute('aria-selected', 'true');

  const scroll = shell.locator('.pixel-floor-body');
  await expect(scroll).toBeVisible();
  expect(await scroll.evaluate((node) => getComputedStyle(node).overflowY)).toBe('auto');
  expect(await scroll.evaluate((node) => getComputedStyle(node).overscrollBehavior)).toBe('contain');

  // 셸 바깥에서 문서가 스크롤되지 않도록 상위 셸이 overflow: hidden 으로 묶여 있다.
  const shellOverflow = await page.getByTestId('app-shell').evaluate((node) => getComputedStyle(node).overflow);
  expect(shellOverflow).toBe('hidden');

  const compositorPrimed = await scroll.evaluate((node) => {
    const filler = document.createElement('div');
    filler.dataset.scrollShellFiller = 'true';
    filler.style.height = '1800px';
    // .pixel-floor-body 는 column flex 컨테이너라 flex-shrink 기본값(1)이면 filler 가 줄어든다.
    filler.style.flex = '0 0 1800px';
    filler.style.width = '1px';
    filler.style.pointerEvents = 'none';
    node.appendChild(filler);

    // This test makes an initially short overflow:auto node scrollable after paint.
    // Prime Chromium's compositor scroll node, then restore the real wheel start.
    const scrollNode = node as HTMLElement;
    scrollNode.scrollTop = 1;
    const primed = scrollNode.scrollTop === 1;
    scrollNode.scrollTop = 0;
    return primed;
  });
  expect(compositorPrimed).toBe(true);

  const target = await wheelTargetInsideScrollOwner(scroll);
  expect(target.clientHeight).toBeGreaterThan(40);
  expect(target.scrollHeight).toBeGreaterThan(target.clientHeight + 100);
  expect(target.hitInside).toBe(true);

  const headerBefore = await header.boundingBox();
  expect(headerBefore).not.toBeNull();
  expect(Math.abs(headerBefore!.y)).toBeLessThanOrEqual(1);

  await page.mouse.move(target.x, target.y);
  await page.mouse.wheel(0, 700);
  await expect.poll(() => scroll.evaluate((node) => (node as HTMLElement).scrollTop)).toBeGreaterThan(0);

  // 본문이 스크롤돼도 고정 헤더(탭 바)는 같은 위치에 남는다.
  const headerAfter = await header.boundingBox();
  expect(headerAfter).not.toBeNull();
  expect(Math.abs(headerAfter!.y - headerBefore!.y)).toBeLessThanOrEqual(1);
  expect(Math.abs(headerAfter!.height - headerBefore!.height)).toBeLessThanOrEqual(1);
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
  await expectNoHorizontalOverflow(page);
}

test('remaining scroll-shell CSS is route-title bounded and does not target AI Chart', () => {
  const css = source('public/production-ui-geometry.css');
  for (const legacyTitle of ['지수·시황', '관심종목', '가격 알림', '종목 정보', '연구센터', '포트폴리오', '계정']) {
    expect(css).toContain(`data-route-title=\"${legacyTitle}\"`);
  }
  expect(css).not.toContain('data-route-title=\"AI 차트\"');
  for (const removedTitle of ['시장 순위']) {
    expect(css).not.toContain(`data-route-title=\"${removedTitle}\"`);
  }
  expect(css).toContain('overflow: hidden !important');
  expect(css).toContain('overscroll-behavior: contain');
});

for (const route of FLOOR_ROUTES) {
  test(`${route.tab}(${route.path}) owns content scrolling without moving the floor header`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await installSessionAndMocks(page);
    await expectFloorOwnsContentScroll(page, { path: route.path, tab: route.tab });
  });
}

for (const removedPath of REMOVED_ROUTE_FALLBACKS) {
  test(`removed ${removedPath} falls back to the office floor and still owns content scrolling`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await installSessionAndMocks(page);
    await page.goto(removedPath);
    await expect(page).toHaveURL(/\/office$/u, { timeout: 30_000 });
    await expectFloorOwnsContentScroll(page, { path: '/office', tab: '분석실' });
  });
}
