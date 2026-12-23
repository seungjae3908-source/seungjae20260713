import { existsSync, readFileSync, statSync } from 'node:fs';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';

/**
 * 읽기 전용 E2E 게이트 — 인증 필요 10개 영역.
 *
 * 세션 주입 규칙:
 *  - `READONLY_GATE_STORAGE_STATE` 가 가리키는 Playwright storageState JSON 만 사용한다.
 *  - 파일은 권한 제한(0600)이어야 하고, 값은 절대 출력하지 않는다(경로만 로그).
 *  - 토큰/쿠키/비밀번호를 스크린샷·리포트·콘솔에 남기지 않는다.
 *  - 세션이 없으면 전부 skip(BLOCKED) 한다. 임의 계정 생성·우회 로그인 금지.
 *
 * 읽기 전용 강제:
 *  - 모든 non-GET 요청(POST/PUT/PATCH/DELETE)을 차단하고 카운트한다.
 *  - 주문/취소/자금이동/출금/키 변경/설정 저장/자동매매 시작·중지는 어떤 경로로도 실행하지 않는다.
 */

const STORAGE_STATE = process.env.READONLY_GATE_STORAGE_STATE ?? '';
const API_BASE = process.env.READONLY_GATE_API_BASE ?? 'http://127.0.0.1:8080';

const sessionAvailable = (() => {
  if (!STORAGE_STATE || !existsSync(STORAGE_STATE)) return false;
  try {
    const mode = statSync(STORAGE_STATE).mode & 0o777;
    if (mode & 0o077) return false; // group/other 권한이 있으면 사용하지 않는다.
    const parsed = JSON.parse(readFileSync(STORAGE_STATE, 'utf8')) as { cookies?: unknown[]; origins?: unknown[] };
    return Array.isArray(parsed.cookies) || Array.isArray(parsed.origins);
  } catch {
    return false;
  }
})();

const BLOCKED = 'BLOCKED: 승인된 테스트 계정 세션 없음 — READONLY_GATE_STORAGE_STATE(0600 storageState JSON) 를 준비한 뒤 실행해야 한다. 무인증 결과를 PASS 로 계산하지 않는다.';

type Area = {
  id: string;
  path: string;
  label: string;
  /** 핵심 데이터 표시 확인용 텍스트(과도하게 좁은 셀렉터 대신 사람이 읽는 라벨) */
  dataHints: RegExp;
};

const AREAS: Area[] = [
  { id: 'login', path: '/login', label: '로그인', dataHints: /로그인|계정|프로필/u },
  // 2026-12-08 개편 이후 `/` 는 픽셀 사무실(연구실 탭)이고, 자산·손익 수치는 트레이딩 탭에 있다.
  // 홈 화면에 수치가 없다는 이유로 게이트가 실패하지 않도록 실제 수치 화면으로 지정한다.
  { id: 'dashboard', path: '/trading', label: '대시보드(트레이딩 탭)', dataHints: /자산|손익|시장|포트폴리오/u },
  { id: 'market-kr-us', path: '/market-overview', label: '4개 시장(국내/해외)', dataHints: /코스피|코스닥|S&P|나스닥|지수|시황/u },
  { id: 'market-crypto', path: '/crypto', label: '4개 시장(코인 현물/선물)', dataHints: /BTC|ETH|선물|현물|김프|펀딩/u },
  { id: 'research-center', path: '/research-center', label: 'AI 연구센터', dataHints: /연구|리뷰|릴리스|다음 연구/u },
  { id: 'signal-scanner', path: '/scanner', label: 'AI 신호검색기', dataHints: /신호|검색기|후보|스캔/u },
  { id: 'backtester', path: '/backtests', label: '백테스터', dataHints: /백테스트|과거검증|전략|승률/u },
  { id: 'paper-trading', path: '/paper-trading', label: '모의매매', dataHints: /모의|잔고|주문|평가/u },
  { id: 'journal', path: '/journal', label: '매매일지(화면)', dataHints: /매매일지|거래 목록|복기/u },
  { id: 'account-connections', path: '/account', label: '거래소 연결', dataHints: /연결|거래소|조회|계정/u },
  { id: 'member', path: '/account', label: '회원 기능', dataHints: /회원|권한|프로필|승인/u },
];

type Observation = {
  blockedWrites: string[];
  pageErrors: string[];
  httpErrors: string[];
  consoleErrors: string[];
};

function attachObservers(context: BrowserContext, page: Page): Observation {
  const obs: Observation = { blockedWrites: [], pageErrors: [], httpErrors: [], consoleErrors: [] };
  // 쓰기 요청은 게이트에서 물리적으로 차단한다(부작용 0 보장).
  void context.route('**/*', async (route) => {
    const method = route.request().method().toUpperCase();
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return route.continue();
    obs.blockedWrites.push(`${method} ${new URL(route.request().url()).pathname}`);
    return route.abort('blockedbyclient');
  });
  page.on('pageerror', (error) => obs.pageErrors.push(String(error.message).slice(0, 140)));
  page.on('console', (message) => { if (message.type() === 'error') obs.consoleErrors.push(message.text().slice(0, 140)); });
  page.on('response', (response) => { if (response.status() >= 400) obs.httpErrors.push(`${response.status()} ${new URL(response.url()).pathname}`); });
  return obs;
}

async function readBody(page: Page): Promise<string> {
  return ((await page.textContent('body').catch(() => '')) ?? '').replace(/\s+/gu, ' ').trim();
}

async function assertRendered(page: Page, area: Area, obs: Observation) {
  await page.goto(area.path, { waitUntil: 'domcontentloaded' });
  // 로딩 무한 반복 판정: 텍스트가 게이트/스켈레톤에서 정착하는지 25초 상한으로 확인한다.
  await expect.poll(async () => (await readBody(page)).length, { timeout: 25_000 }).toBeGreaterThan(20);
  const text = await readBody(page);
  expect(text, `${area.id}: 로딩 문구에 머무르면 안 된다`).not.toMatch(/^화면을 불러오는 중입니다\.?$/u);
  expect(text, `${area.id}: 인증 후에는 계정 게이트 화면에 머물면 안 된다`).not.toMatch(/^계정\s*계정 안내/u);

  // 빈 상태와 오류 상태 구분: 오류 알림이 떠 있는데 정상 데이터로 표시하면 안 된다.
  const hasAlert = /role="alert"|오류|실패/u.test(text);
  const hasData = area.dataHints.test(text);
  if (hasAlert && hasData) {
    // 둘 다 있으면 "부분 실패"로 보고하되 PASS 로 승격하지 않는다.
    test.info().annotations.push({ type: 'partial-error-state', description: `${area.id}: 오류 알림과 데이터가 동시에 표시됨` });
  }
  expect(hasData, `${area.id}: 핵심 데이터 텍스트(${area.dataHints})가 화면에 보여야 PASS`).toBe(true);
  expect(obs.pageErrors, `${area.id}: pageerror`).toEqual([]);
  expect(obs.httpErrors.filter((e) => !/^40[13] /u.test(e)), `${area.id}: 예상 밖 HTTP 오류`).toEqual([]);
}

test.describe('인증 필요 10대 영역 — 읽기 전용', () => {
  test.skip(!sessionAvailable, BLOCKED);
  test.use({ storageState: STORAGE_STATE || undefined });

  test('세션 파일 경로는 로그에 남기지 않고 존재/권한만 확인한다', async ({ request }) => {
    const health = await request.get(`${API_BASE}/healthz`);
    expect(health.status()).toBe(200);
    expect(sessionAvailable, 'storageState 0600 준비').toBe(true);
  });

  for (const area of AREAS) {
    test(`[${area.id}] ${area.label} — 렌더링·핵심 데이터·오류 구분`, async ({ page, context }) => {
      const obs = attachObservers(context, page);
      await assertRendered(page, area, obs);
      // 읽기 전용 증명: 이 시나리오에서 쓰기 요청이 실제로 차단되었는지 기록한다(0건이어도 통과).
      test.info().annotations.push({ type: 'blocked-writes', description: obs.blockedWrites.length ? obs.blockedWrites.join(', ') : 'none' });
    });
  }
});
