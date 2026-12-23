import { expect, test } from '@playwright/test';
import { installFullProductFixtures } from './support/full-product-fixtures';

/**
 * 모의매매 실행 설정 — 시장/투자금액/레버리지 입력 + 상한 캡핑 계약.
 *
 * 검증 항목
 * 1) 코인선물 · 투자금액 20,000원 입력이 화면에 반영된다.
 * 2) 레버리지 3배 / 5배는 요청값 그대로 적용된다.
 * 3) 10배 요청은 서버 상한(7배)으로 자동 제한되고 요청/적용/상한이 모두 고지된다.
 * 4) 저장 시 "저장되었습니다." + [확인] 팝업이 뜨고, 저장값은 로컬 설정에만 남는다.
 *
 * 주의: 모든 API 는 page.route 로 대체한다(운영·DB·실주문 접근 없음).
 */
test.setTimeout(240_000);

const NOW = '2026-12-11T02:00:00.000Z';
const MAX_LEVERAGE = 7;
const SHOT_DIR = '/tmp/paper-leverage-e2e';

const POLICY = {
  mode: 'paper',
  automaticEnabled: true,
  emergencyStopped: false,
  newEntriesStopped: false,
  marketEnabled: { CRYPTO_FUTURES: true, CRYPTO_SPOT: false, domestic_stock: false, us_stock: false },
  totalCapitalKrw: 1_000_000,
  maxOrderKrw: 20_000,
  dailyLossLimitPercent: 3,
  maxAssetPercent: 20,
  maxOpenPositions: 3,
  maxDailyOrders: 10,
  maxConsecutiveLosses: 3,
  bitgetLeverage: MAX_LEVERAGE,
  maxAssetClassKrw: { domestic_stock: 0, us_stock: 0, crypto_spot: 0, crypto_futures: 200_000 },
};

/** 안전 게이트 뷰 — 실제 API와 같은 형태(배열 필드 필수). 형태가 어긋나면 화면이 죽는다. */
const SAFETY_GATE_VIEW = {
  overall: 'CAUTION',
  blocked: false,
  blockedReasons: [],
  preconditions: [
    { code: 'POLICY_EXISTS', label: '자동매매 정책 저장', met: true, scope: 'AUTO_TRADE' },
    { code: 'PAPER_ACCOUNT', label: '모의 계좌 준비', met: true, scope: 'PAPER' },
  ],
  areas: [
    { area: 'CRYPTO_FUTURES', severity: 'OK', detail: '모의 선물 시장 정상' },
    { area: 'CRYPTO_SPOT', severity: 'CAUTION', detail: '모의 현물 시장 꺼짐' },
  ],
  requirements: [
    { kind: 'SETTING', code: 'LEVERAGE_CAP', label: '레버리지 상한 7배 이하', met: true },
  ],
  protections: [
    { code: 'LIVE_SWITCH_OFF', label: '실거래 스위치 꺼짐', active: true },
    { code: 'KILL_SWITCH', label: '긴급정지 대기', active: true },
  ],
  guardrails: { executionAuthority: 'NONE', liveTrading: false, promoted: false, gateOverrideAvailable: false },
};

async function mockPaperApis(page: import('@playwright/test').Page) {
  await page.route('**/api/trade-automation/safety-gate**', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ ok: true, ...SAFETY_GATE_VIEW }),
  }));
  await page.route('**/api/trade-automation/status', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ policy: POLICY, maximumBitgetLeverage: MAX_LEVERAGE, dataAsOf: NOW }),
  }));
}

test('모의매매 설정: 코인선물 20,000원 · 3배/5배/10배(7배 캡) 입력과 저장 고지', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(`[pageerror] ${error.message}`));

  await installFullProductFixtures(page);
  await mockPaperApis(page);

  await page.goto('/login');
  await expect(page.getByLabel('아이디')).toBeVisible({ timeout: 120_000 });
  await page.getByLabel('아이디').fill('full-product-e2e');
  await page.getByLabel('비밀번호').fill('Browser-E2E-911!');
  await page.locator('form').getByRole('button', { name: '로그인', exact: true }).click();
  await expect(page.getByTestId('header-settings-link').first()).toBeVisible({ timeout: 60_000 });

  await page.goto('/paper-trading');
  await expect(page.getByTestId('paper-trading-shell')).toBeVisible({ timeout: 120_000 });
  await page.getByTestId('trading-section-settings').click();
  const panel = page.getByTestId('paper-execution-settings');
  await expect(panel).toBeVisible({ timeout: 60_000 });

  // 1) 시장 = 코인선물, 투자금액 = 20,000원
  await panel.getByTestId('paper-execution-market-crypto_futures').click();
  await expect(panel.getByTestId('paper-execution-market-crypto_futures')).toHaveAttribute('data-active', 'true');
  await panel.getByTestId('paper-investment-krw').fill('20000');
  await expect(panel.getByTestId('paper-investment-krw')).toHaveValue('20000');
  await panel.scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${SHOT_DIR}/01-market-20000.png`, fullPage: false });

  const applied = panel.getByTestId('paper-leverage-applied');

  // 2) 레버리지 3배 · 5배 — 요청값 그대로 적용
  for (const [leverage, notional] of [[3, '60,000'], [5, '100,000']] as const) {
    await panel.getByTestId(`paper-leverage-preset-${leverage}`).click();
    await expect(applied).toContainText(`요청 ${leverage}배`);
    await expect(applied).toContainText(`적용 ${leverage}배`);
    await expect(applied).toContainText(`서버 상한 ${MAX_LEVERAGE}배`);
    await expect(applied).not.toContainText('자동 제한');
    await expect(panel).toContainText(`${notional}원`);

    await panel.getByTestId('paper-execution-save').click();
    const confirm = page.getByTestId('save-confirm-dialog');
    await expect(confirm).toBeVisible({ timeout: 15_000 });
    await expect(confirm).toContainText('저장되었습니다.');
    await expect(confirm).toContainText(`코인선물 · 20,000원 · ${leverage}배`);
    await page.screenshot({ path: `${SHOT_DIR}/0${leverage === 3 ? 2 : 3}-saved-${leverage}x.png` });
    await page.getByTestId('save-confirm-ok').click();
    await expect(confirm).toHaveCount(0);
  }

  // 3) 레버리지 10배 — 서버 상한 7배로 자동 제한
  await panel.getByTestId('paper-leverage-preset-10').click();
  await expect(panel.getByTestId('paper-leverage-preset-10')).toContainText('10배 → 7배');
  await expect(applied).toContainText('요청 10배');
  await expect(applied).toContainText('적용 7배');
  await expect(applied).toContainText(`서버 상한 ${MAX_LEVERAGE}배`);
  await expect(applied).toContainText('요청값이 상한을 넘어 자동 제한');
  await expect(panel).toContainText('140,000원');
  await page.screenshot({ path: `${SHOT_DIR}/04-capped-10x-to-7x.png` });

  await panel.getByTestId('paper-execution-save').click();
  const capConfirm = page.getByTestId('save-confirm-dialog');
  await expect(capConfirm).toBeVisible({ timeout: 15_000 });
  await expect(capConfirm).toContainText('코인선물 · 20,000원 · 7배');
  await page.screenshot({ path: `${SHOT_DIR}/05-capped-saved.png` });
  await page.getByTestId('save-confirm-ok').click();
  await expect(capConfirm).toHaveCount(0);

  // 4) 저장값은 로컬 설정(요청값 10배)으로만 남고, 새로고침 후에도 캡핑이 유지된다
  const stored = await page.evaluate(() => window.localStorage.getItem('stock-analyzer.paper-execution-preference.v1'));
  expect(stored).toBeTruthy();
  expect(JSON.parse(stored as string)).toMatchObject({ market: 'crypto_futures', investmentKrw: 20_000, leverage: 10 });

  await page.reload();
  // 새로고침 시 화면 섹션 상태는 초기값(상태)으로 돌아가므로, 최초 진입과 동일하게
  // 셸이 뜬 뒤 설정 탭을 다시 선택해야 한다. (Vite 콜드 컴파일 대비 넉넉히 대기)
  await expect(page.getByTestId('paper-trading-shell')).toBeVisible({ timeout: 120_000 });
  await page.getByTestId('trading-section-settings').click();
  const reloadedPanel = page.getByTestId('paper-execution-settings');
  await expect(reloadedPanel).toBeVisible({ timeout: 60_000 });
  await expect(reloadedPanel.getByTestId('paper-leverage-applied')).toContainText('적용 7배');
  await reloadedPanel.scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${SHOT_DIR}/06-after-reload-capped.png` });

  expect(errors).toEqual([]);
});
