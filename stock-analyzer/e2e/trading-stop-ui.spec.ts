import { expect, test } from '@playwright/test';
import { installFullProductFixtures } from './support/full-product-fixtures';

/**
 * 트레이딩 탭 제어 UI + 차트 개인화 E2E.
 *
 * 인증·시장 API는 full-product 픽스처(Supabase 가짜 세션)로 고정하고,
 * 자동매매 라우트만 이 스펙에서 덮어쓴다. 실제 주문/취소는 0건이다.
 */

const POLICY = {
  mode: 'automatic',
  automaticEnabled: true,
  emergencyStopped: false,
  newEntriesStopped: false,
  marketEnabled: { domestic_stock: true, us_stock: false, crypto_spot: true, crypto_futures: false },
  stockBrokerByMarket: { domestic_stock: 'kiwoom', us_stock: 'kiwoom' },
  exchangeEnabled: { bitget: false, upbit: true, kiwoom: true, toss: false },
  enabledAssets: { bitget: [], upbit: ['BTC'], kiwoom: ['005930'], toss: [] },
  enabledStrategies: ['E2E'],
  totalCapitalKrw: 1_000_000,
  maxOrderKrw: 100_000,
  maxInstrumentKrw: 100_000,
  maxAssetClassKrw: { domestic_stock: 300_000, us_stock: 300_000, crypto_spot: 300_000, crypto_futures: 300_000 },
  dailyLossLimitPercent: 3,
  weeklyLossLimitPercent: 10,
  maxAssetPercent: 30,
  maxOpenPositions: 5,
  maxDailyOrders: 0,
  maxConsecutiveLosses: 3,
  bitgetLeverage: 2,
  riskOptimizationEnabled: true,
  pilotStage: 'approval-20',
  riskPerTradePercent: { bitget: 0.1, upbit: 0.2, kiwoom: 0.25, toss: 0.25 },
  totalDailyLossLimitPercent: 1,
  minExpectedValueR: 0.15,
  minStrategySampleSize: 50,
  minProfitFactor: 1.2,
  maxStrategyDrawdownPercent: 15,
  maxEstimatedSlippagePercent: 0.25,
  maxAverageSpreadPercent: 0.15,
  maxCorrelatedExposurePercent: 40,
  maxEconomicsAgeHours: 24,
};

const ACTIVE_POSITION = {
  planId: 'plan-auto-005930',
  exchange: 'kiwoom',
  market: 'KR_STOCK',
  symbol: '005930',
  side: 'buy',
  quantity: 10,
  entryPrice: 70000,
  stopPrice: 68000,
  targetPrices: [75000, 80000],
  leverage: null,
  executionMode: 'automatic',
};

test.setTimeout(120_000);

test('수동 버튼 제거 · 중앙 정지 팝업 · 긴급정지는 자동 포지션만 청산 · 차트 손절/목표선', async ({ page }) => {
  await installFullProductFixtures(page);

  const calls: Array<{ path: string; body: unknown }> = [];
  await page.route('**/api/trade-automation/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const json = (body: unknown) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });

    if (path === '/api/trade-automation/status') {
      return json({
        ok: true, policy: POLICY, connections: [], emergencyStopped: false,
        credentialVault: { encryptionConfigured: true, keyValueExposed: false },
        lastOrder: null, orderSubmitted: false,
      });
    }
    if (path === '/api/trade-automation/active-positions') {
      return json({ ok: true, readOnly: true, count: 1, items: [ACTIVE_POSITION], orderRequests: 0, cancelRequests: 0 });
    }
    if (path === '/api/trade-automation/journal-dashboard') {
      return json({ ok: true, page: 1, pageSize: 10, total: 0, rows: [], trades: [], stats: { netPnlKrw: null }, positions: { blocker: null, items: [] } });
    }
    if (path === '/api/trade-automation/run' || path === '/api/trade-automation/run/pause' || path === '/api/trade-automation/run/emergency-stop') {
      calls.push({ path, body: request.postDataJSON() });
      if (path.endsWith('/emergency-stop')) {
        return json({
          ok: true, emergencyStopped: true,
          entryOrdersCanceled: 2, entryOrderCancelsPending: 0, entryOrderCancelFailures: 0,
          automaticPositionsFound: 1, automaticPositionsClosed: 1,
          automaticPositionCloseFailures: 0, manualPositionsTouched: 0,
        });
      }
      if (path.endsWith('/pause')) {
        return json({ ok: true, paused: true, entryOrdersCanceled: 2, entryOrderCancelsPending: 0, entryOrderCancelFailures: 0 });
      }
      return json({ ok: true, running: true, policy: POLICY });
    }
    return json({ ok: true });
  });

  // 로그인 (가짜 Supabase 세션)
  await page.goto('/login');
  await page.getByLabel('아이디').fill('full-product-e2e');
  await page.getByLabel('비밀번호').fill('Browser-E2E-911!');
  await page.locator('form').getByRole('button', { name: '로그인', exact: true }).click();
  await expect(page.getByRole('navigation', { name: '주요 메뉴' })).toBeVisible({ timeout: 20_000 }).catch(() => {});

  await page.goto('/trading');
  const controls = page.getByTestId('market-run-controls');
  await expect(controls).toBeVisible({ timeout: 20_000 });

  // 1) 시장별 카드 삭제 + 수동 버튼 삭제 + 자동/정지 2버튼만
  await expect(page.getByTestId('market-card-KR_STOCK')).toHaveCount(0);
  await expect(page.getByTestId('market-card-CRYPTO_FUTURES')).toHaveCount(0);
  await expect(page.getByTestId('tdash-manual')).toHaveCount(0);
  await expect(controls.getByText('수동', { exact: true })).toHaveCount(0);
  await expect(page.getByTestId('auto-run-start')).toBeVisible();
  await expect(page.getByTestId('auto-run-stop')).toBeVisible();

  // 2) 차트 상단 개인화 + 손절/목표가 표시
  const positionHeader = page.getByTestId('chart-active-position');
  await expect(positionHeader).toBeVisible({ timeout: 20_000 });
  await expect(positionHeader).toContainText('005930');
  await expect(positionHeader).toContainText('손절');
  await expect(positionHeader).toContainText('목표');

  const chartCanvas = page.locator('.tv-lightweight-charts canvas').first();
  await expect(chartCanvas).toBeVisible({ timeout: 20_000 });
  await page.evaluate(() => document.fonts.ready.then(() => true).catch(() => false));
  await page.screenshot({ path: '/tmp/trading-chart.png', fullPage: false });

  // 3) 정지 클릭 → 화면 정중앙 모달
  await page.getByTestId('auto-run-stop').click();
  const modal = page.getByTestId('stop-choice-modal');
  await expect(modal).toBeVisible();
  const viewport = page.viewportSize();
  const box = await modal.boundingBox();
  expect(viewport).not.toBeNull();
  expect(box).not.toBeNull();
  if (viewport && box) {
    const centerX = box.x + box.width / 2;
    const centerY = box.y + box.height / 2;
    expect(Math.abs(centerX - viewport.width / 2)).toBeLessThanOrEqual(4);
    expect(Math.abs(centerY - viewport.height / 2)).toBeLessThanOrEqual(4);
  }
  await expect(page.getByTestId('stop-choice-pause')).toBeVisible();
  await expect(page.getByTestId('stop-choice-emergency')).toBeVisible();
  await page.screenshot({ path: '/tmp/trading-stop-modal.png' });

  // 4) 긴급정지 → 자동 1건 청산 / 수동 0건 (백엔드 응답 그대로 표시)
  await page.getByTestId('stop-choice-emergency').click();
  await expect(page.getByTestId('market-run-notice')).toContainText('자동 진입 포지션 1건');
  await expect(page.getByTestId('market-run-notice')).toContainText('수동 포지션은 건드리지 않았습니다');
  await expect(page.getByTestId('stop-choice-modal')).toHaveCount(0);
  expect(calls.some((call) => call.path.endsWith('/emergency-stop'))).toBe(true);
  await page.screenshot({ path: '/tmp/trading-after-emergency.png' });
});
