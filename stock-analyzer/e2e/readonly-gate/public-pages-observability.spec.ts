import { expect, test } from '@playwright/test';

/**
 * 공개 라우트 정직성 점검 — 무인증에서 접근 가능한 화면들이 데이터 실패를 숨기지 않는지 확인한다.
 *
 * 대상: /alerts(알림), /settings(설정), /more(더보기), /install(설치 안내)
 * 규칙: pageerror 0, 5xx 0, 쓰기 0. 데이터가 없으면 빈/오류/설정 필요 상태를 구분해 표시해야 한다.
 */

const PAGES = [
  { id: 'alerts', path: '/alerts', need: /알림|로그인|권한|불러오지 못/u },
  { id: 'settings', path: '/settings', need: /설정|계정|시장/u },
  { id: 'more', path: '/more', need: /설정|더보기|계정/u },
  { id: 'install', path: '/install', need: /설치|홈 화면|브라우저/u },
  // 기존 스펙이 다루지 않은 공개 라우트(중복 없이 추가)
  { id: 'watchlist', path: '/watchlist', need: /관심|계정|로그인|권한/u },
  { id: 'legacy-stock-redirect', path: '/stock/005930', need: /계정|로그인|권한|종목|삼성/u },
  { id: 'crypto-search-redirect', path: '/crypto/search', need: /계정|로그인|권한|코인|검색/u },
] as const;

for (const pageDef of PAGES) {
  test(`[${pageDef.id}] ${pageDef.path} — 오류 0 · 정직한 상태 · 쓰기 0`, async ({ page, context }, testInfo) => {
    const writes: string[] = [];
    const pageErrors: string[] = [];
    const apiCalls: string[] = [];

    await context.route('**/*', async (route) => {
      const method = route.request().method().toUpperCase();
      if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return route.continue();
      writes.push(`${method} ${new URL(route.request().url()).pathname}`);
      return route.abort('blockedbyclient');
    });
    page.on('pageerror', (error) => pageErrors.push(String(error.message).slice(0, 160)));
    page.on('response', (response) => {
      const url = new URL(response.url());
      if (url.pathname.startsWith('/api/')) apiCalls.push(`${response.request().method()} ${url.pathname} → ${response.status()}`);
    });

    await page.goto(pageDef.path, { waitUntil: 'domcontentloaded' });

    // 로딩 스켈레톤만 있는 상태를 PASS 로 세지 않기 위해, "로딩이 아닌 내용"이 나올 때까지 최대 25초 기다린다.
    const deadline = Date.now() + 25_000;
    let text = '';
    let settledAfterMs = 0;
    const startedAt = Date.now();
    while (Date.now() < deadline) {
      text = ((await page.textContent('body')) ?? '').replace(/\s+/gu, ' ').trim();
      const loadingOnly = /불러오는 중/u.test(text) && text.length < 80;
      if (!loadingOnly && text.length > 10) { settledAfterMs = Date.now() - startedAt; break; }
      await page.waitForTimeout(400);
    }
    await page.waitForTimeout(2_000);
    text = ((await page.textContent('body')) ?? '').replace(/\s+/gu, ' ').trim();
    const summary = {
      page: pageDef.id,
      path: pageDef.path,
      apiCalls,
      serverErrors: apiCalls.filter((c) => /→ 5\d\d$/u.test(c)),
      /** 무한 로딩 판정: 3.5초 뒤에도 "불러오는 중"만 있고 다른 내용이 없으면 결함. */
      looksLikeInfiniteLoading: /불러오는 중/u.test(text) && text.length < 80,
      settledAfterMs,
      head: text.slice(0, 400),
      writes,
      pageErrors,
    };
    await testInfo.attach('public-page-state.json', { body: JSON.stringify(summary, null, 2), contentType: 'application/json' });
    console.log(`PUBLIC_PAGE ${JSON.stringify({ page: pageDef.id, apiCalls: apiCalls.length, infinite: summary.looksLikeInfiniteLoading, settledAfterMs, head: summary.head.slice(0, 160) })}`);

    expect(pageErrors, `${pageDef.path} 에서 pageerror 가 없어야 한다`).toEqual([]);
    expect(writes, `${pageDef.path} 진입만으로 쓰기 요청이 나가면 안 된다`).toEqual([]);
    expect(summary.serverErrors, `${pageDef.path} 에서 5xx 가 나오면 실제 결함이다`).toEqual([]);
    expect(summary.looksLikeInfiniteLoading, `${pageDef.path} 가 로딩 상태에 갇히면 안 된다`).toBe(false);
    expect(text, `${pageDef.path} 는 의미 있는 상태를 표시해야 한다`).toMatch(pageDef.need);
  });
}
