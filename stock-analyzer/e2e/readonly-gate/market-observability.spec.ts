import { expect, test } from '@playwright/test';

/**
 * 4개 시장(KR_STOCK / US_STOCK / CRYPTO_SPOT / CRYPTO_FUTURES) 진입점 실측 — 읽기 전용.
 *
 * 확인 항목:
 *  - 진입점이 오류 없이 렌더링되는가
 *  - 데이터가 없을 때 0/가짜 수치로 채우지 않고 정직한 상태(게이트·빈 상태·설정 필요)를 표시하는가
 *  - 쓰기 요청이 0건인가
 *
 * 시장별 세부 규칙(거래시간·수수료·틱·펀딩·롱숏)은 인증 세션 이후 데이터 화면에서 검증한다(BLOCKED).
 */

const MARKETS = [
  { id: 'KR_STOCK', path: '/stock-info', label: '국내주식' },
  { id: 'US_STOCK', path: '/market-overview', label: '미국주식' },
  { id: 'CRYPTO_SPOT', path: '/crypto', label: '코인 현물' },
  { id: 'CRYPTO_FUTURES', path: '/crypto?market=futures', label: '코인 선물' },
] as const;

/** 무인증 화면에서 "실데이터처럼 보이는 수치"가 나오면 안 되는 패턴. */
const FAKE_METRIC = /(수익률|승률)\s*[:=]?\s*\d+(\.\d+)?\s*%|손익\s*[:=]?\s*[+-]?[\d,]{3,}/u;

for (const market of MARKETS) {
  test(`[${market.id}] ${market.path} — 오류 0 · 정직한 상태 · 쓰기 0`, async ({ page, context }, testInfo) => {
    const writes: string[] = [];
    const pageErrors: string[] = [];
    await context.route('**/*', async (route) => {
      const method = route.request().method().toUpperCase();
      if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return route.continue();
      writes.push(`${method} ${new URL(route.request().url()).pathname}`);
      return route.abort('blockedbyclient');
    });
    page.on('pageerror', (error) => pageErrors.push(String(error.message).slice(0, 160)));

    await page.goto(market.path, { waitUntil: 'domcontentloaded' });
    await expect
      .poll(async () => ((await page.textContent('body')) ?? '').replace(/\s+/gu, ' ').trim().length, { timeout: 25_000 })
      .toBeGreaterThan(10);
    await page.waitForTimeout(3_000);

    const text = ((await page.textContent('body')) ?? '').replace(/\s+/gu, ' ').trim();
    await testInfo.attach('market-state.json', {
      body: JSON.stringify({ market: market.id, path: market.path, text: text.slice(0, 600), writes, pageErrors }, null, 2),
      contentType: 'application/json',
    });
    console.log(`MARKET_STATE ${JSON.stringify({ market: market.id, path: market.path, head: text.slice(0, 260) })}`);

    expect(pageErrors, `${market.id} 진입 시 pageerror 가 없어야 한다`).toEqual([]);
    expect(writes, `${market.id} 진입만으로 쓰기 요청이 나가면 안 된다`).toEqual([]);
    // 무인증 상태에서 수익률/손익 같은 실데이터성 수치를 표시하면 mock 을 실제처럼 보이는 것이다.
    expect(FAKE_METRIC.test(text), `${market.id} 무인증 화면에 실데이터성 수치가 노출되면 안 된다`).toBe(false);
  });
}
