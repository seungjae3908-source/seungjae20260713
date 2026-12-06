import { expect, test, type Page } from '@playwright/test';

/**
 * 읽기 전용 E2E 게이트 — 무인증(공개) 구간.
 *
 * 규칙:
 *  - 조회만 한다. 주문/취소/자금이동/출금/설정 변경 요청을 만들지 않는다.
 *  - 인증 세션이 없으면 데이터 영역은 검증하지 않고 BLOCKED 로 남긴다(아래 skip 목록).
 *  - "API 200" 만으로 화면 E2E PASS 로 계산하지 않는다. 화면 렌더링 확인과 API 확인을 분리해 기록한다.
 */

const API_BASE = process.env.READONLY_GATE_API_BASE ?? 'http://127.0.0.1:8080';

/** 무인증 상태에서 로그인/계정 게이트가 뜨는지 확인할 텍스트(계정 안내 화면 또는 로딩 문구). */
const GATE_TEXT = /계정|로그인|화면을 불러오는 중/u;

async function settle(page: Page, path: string) {
  await page.goto(path, { waitUntil: 'domcontentloaded' });
  await expect
    .poll(async () => ((await page.textContent('body')) ?? '').replace(/\s+/gu, ' ').trim().length, { timeout: 25_000 })
    .toBeGreaterThan(20);
  return ((await page.textContent('body')) ?? '').replace(/\s+/gu, ' ').trim();
}

test.describe('공개 게이트 — 무인증에서 실제로 확인 가능한 범위', () => {
  test('API 헬스 엔드포인트는 인증 없이 200 이다', async ({ request }) => {
    const health = await request.get(`${API_BASE}/healthz`);
    expect(health.status(), '/healthz').toBe(200);
    const apiHealth = await request.get(`${API_BASE}/api/health`);
    expect(apiHealth.status(), '/api/health').toBe(200);
    const body = await apiHealth.json();
    expect(body.ok, '/api/health ok').toBe(true);
  });

  test('루트(/)는 무인증에서 로그인 게이트를 렌더링한다', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(String(error.message).slice(0, 120)));
    const text = await settle(page, '/');
    expect(text).toMatch(GATE_TEXT);
    expect(errors, 'pageerror 없이 게이트가 렌더링되어야 한다').toEqual([]);
  });

  test('매매일지(/journal)는 무인증에서 데이터 대신 로그인 게이트를 보여준다', async ({ page }) => {
    const text = await settle(page, '/journal');
    expect(text).toMatch(GATE_TEXT);
    expect(text.includes('통합 매매일지'), '무인증 상태에서 매매일지 데이터 UI 가 노출되면 안 된다').toBe(false);
  });
});

test.describe('인증 필요 — 세션 없으면 BLOCKED(건너뜀), PASS 아님', () => {
  const blockedReason = 'BLOCKED: 인증 세션 없음 — 테스트 계정/스토리지 상태를 주입한 뒤 실행해야 한다(무인증 결과를 PASS 로 계산하지 않는다)';

  const scenarios = [
    { id: 'login', path: '/login', check: '로그인 폼 표시 + 로그인 후 프로필 로드' },
    { id: 'dashboard', path: '/', check: '대시보드 4시장 요약 카드 렌더링' },
    { id: 'market-kr-us', path: '/market-overview', check: '국내/해외 시장 요약·지수 표시' },
    { id: 'market-crypto', path: '/crypto', check: '코인 현물/선물 시세·스냅샷 표시' },
    { id: 'research-center', path: '/research-center', check: '연구센터 최신 결과·실패·다음 연구 표시' },
    { id: 'signal-scanner', path: '/scanner', check: '신호검색기 결과·빈/오류 상태 구분' },
    { id: 'backtester', path: '/backtests', check: '백테스트 실행 이력·결과 표시' },
    { id: 'paper-trading', path: '/paper-trading', check: '모의매매 잔고·주문 계획(조회)' },
    { id: 'journal', path: '/journal', check: '매매일지 목록·상세·빈/오류 상태' },
    { id: 'account-connections', path: '/account', check: '거래소 연결 상태(조회 전용, 키 등록 금지)' },
  ];

  for (const scenario of scenarios) {
    test(`[${scenario.id}] ${scenario.check}`, () => {
      test.skip(true, blockedReason);
    });
  }
});

test.describe('읽기 전용 장치 자체 검증 — 세션 없이 실행 가능', () => {
  test('게이트는 non-GET 요청을 브라우저에서 차단한다(서버 도달 0)', async ({ page, context }) => {
    const blocked: string[] = [];
    await context.route('**/*', async (route) => {
      const method = route.request().method().toUpperCase();
      if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return route.continue();
      blocked.push(`${method} ${new URL(route.request().url()).pathname}`);
      return route.abort('blockedbyclient');
    });
    await settle(page, '/login');
    const outcome = await page.evaluate(async () => {
      try {
        await fetch('/api/health', { method: 'POST' });
        return 'SENT';
      } catch {
        return 'BLOCKED';
      }
    });
    expect(outcome, '쓰기 요청은 네트워크로 나가기 전에 차단되어야 한다').toBe('BLOCKED');
    expect(blocked.length).toBe(1);
    expect(blocked[0]).toMatch(/^POST \/api\/health$/u);
  });
});
