import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_WEB_GRID_CONFIG,
  applyGridAdd,
  emptyRiskState,
  estimateLiquidationPrice,
  evaluateEntryRisk,
  evaluateExit,
  evaluateGridAdd,
  exitPrices,
  kstDayKey,
  leverageForVolatility,
  openGridPosition,
  positionMarginPnlPercent,
  realizedPnlUsdt,
  registerTradeOutcome,
  requiredMarginForTrade,
  rollRiskDay,
  slotMargins,
  weightedAverageEntry,
  type GridPosition,
} from './futures-web-grid-engine';

const NOW = Date.parse('2026-12-18T05:00:00.000Z');

function openLong(overrides: Partial<Parameters<typeof openGridPosition>[0]> = {}): GridPosition {
  const opened = openGridPosition({
    mode: 'paper', symbol: 'BTCUSDT', side: 'long', price: 100, leverage: 10,
    config: DEFAULT_WEB_GRID_CONFIG, nowMs: NOW,
    signalId: 'sig-1', signalAt: new Date(NOW).toISOString(),
    ...overrides,
  });
  assert.ok(opened.position, opened.reason ?? 'position expected');
  return opened.position;
}

test('기본 설정(10배 최적·안전): 1회 필요증거금 16.67 USDT와 4칸 분할 증거금', () => {
  assert.equal(DEFAULT_WEB_GRID_CONFIG.leverageMin, 10);
  assert.equal(DEFAULT_WEB_GRID_CONFIG.leverageMax, 10);
  assert.equal(DEFAULT_WEB_GRID_CONFIG.tpMarginPct, 40);
  assert.equal(DEFAULT_WEB_GRID_CONFIG.slMarginPct, 12);
  assert.equal(DEFAULT_WEB_GRID_CONFIG.maxSlots, 4);
  assert.equal(DEFAULT_WEB_GRID_CONFIG.entryAtrMinPct, 0.5);
  assert.equal(DEFAULT_WEB_GRID_CONFIG.riskPerTradePct, 2);
  assert.equal(DEFAULT_WEB_GRID_CONFIG.dailyLossLimitPct, 6);
  const margin = requiredMarginForTrade(DEFAULT_WEB_GRID_CONFIG);
  assert.ok(Math.abs(margin - 16.66666667) < 1e-6, `margin=${margin}`);
  const slots = slotMargins(DEFAULT_WEB_GRID_CONFIG);
  assert.equal(slots.length, 4);
  assert.ok(Math.abs(slots[0] - margin * 0.5) < 1e-6);
  for (const add of slots.slice(1)) assert.ok(Math.abs(add - margin * 0.1667) < 1e-4);
});

test('배율: 기본은 10배 고정, ATR 없으면 null', () => {
  assert.equal(leverageForVolatility(null), null);
  assert.equal(leverageForVolatility(0), null);
  assert.equal(leverageForVolatility(0.3), 10);
  assert.equal(leverageForVolatility(1.2), 10);
  assert.equal(leverageForVolatility(0.75), 10);
  assert.equal(leverageForVolatility(5), 10);
});

test('포지션 개설: 가격/레버리지 검증과 가중평균 평단', () => {
  const bad = openGridPosition({
    mode: 'paper', symbol: 'BTCUSDT', side: 'long', price: 0, leverage: 10,
    config: DEFAULT_WEB_GRID_CONFIG, nowMs: NOW, signalId: 'x', signalAt: new Date(NOW).toISOString(),
  });
  assert.equal(bad.position, null);
  assert.equal(bad.reason, 'PRICE_UNAVAILABLE');
  const wrongLev = openGridPosition({
    mode: 'paper', symbol: 'BTCUSDT', side: 'long', price: 100, leverage: 5,
    config: DEFAULT_WEB_GRID_CONFIG, nowMs: NOW, signalId: 'x', signalAt: new Date(NOW).toISOString(),
  });
  assert.equal(wrongLev.reason, 'LEVERAGE_OUT_OF_RANGE');
  assert.ok(Math.abs((weightedAverageEntry([{ price: 100, quantity: 2 }, { price: 90, quantity: 1 }]) ?? 0) - 96.66666667) < 1e-6);
});

test('거미줄 추가 칸: 60분 경과 + 역방향 + 평단보다 유리할 때만', () => {
  const position = openLong();
  const early = evaluateGridAdd({ position, price: 99, nowMs: NOW + 59 * 60_000, config: DEFAULT_WEB_GRID_CONFIG });
  assert.equal(early.add, false);
  assert.equal(early.reason, 'INTERVAL_NOT_ELAPSED');
  const notAdverse = evaluateGridAdd({ position, price: 101, nowMs: NOW + 61 * 60_000, config: DEFAULT_WEB_GRID_CONFIG });
  assert.equal(notAdverse.add, false);
  assert.equal(notAdverse.reason, 'NOT_ADVERSE');
  const add = evaluateGridAdd({ position, price: 98, nowMs: NOW + 61 * 60_000, config: DEFAULT_WEB_GRID_CONFIG });
  assert.equal(add.add, true);
  assert.ok(add.marginUsdt != null && add.quantity != null);
  const updated = applyGridAdd({ position, price: 98, marginUsdt: add.marginUsdt!, quantity: add.quantity!, nowMs: NOW + 61 * 60_000 });
  assert.equal(updated.entries.length, 2);
  assert.ok(updated.averageEntryPrice < 100, '평단이 내려가야 한다');
});

test('청산 판정: 롱/숏 방향·익절(+40% 증거금)·손절(-12%)·시간청산(24시간)', () => {
  const long = openLong();
  // 10배에서 +40% 증거금 = 가격 +4%, -12% 증거금 = 가격 -1.2%
  assert.equal(evaluateExit({ position: long, price: 104.1, nowMs: NOW, config: DEFAULT_WEB_GRID_CONFIG }).reason, 'take_profit');
  assert.equal(evaluateExit({ position: long, price: 98.7, nowMs: NOW, config: DEFAULT_WEB_GRID_CONFIG }).reason, 'stop_loss');
  assert.equal(evaluateExit({ position: long, price: 100.05, nowMs: NOW, config: DEFAULT_WEB_GRID_CONFIG }).exit, false);
  assert.equal(evaluateExit({ position: long, price: 100, nowMs: NOW + 1439 * 60_000, config: DEFAULT_WEB_GRID_CONFIG }).exit, false);
  assert.equal(evaluateExit({ position: long, price: 100, nowMs: NOW + 1441 * 60_000, config: DEFAULT_WEB_GRID_CONFIG }).reason, 'time_exit');
  const short = openLong({ side: 'short' });
  assert.ok(positionMarginPnlPercent(short, 99)! > 0, '숏은 하락이 이익');
  assert.equal(evaluateExit({ position: short, price: 95.9, nowMs: NOW, config: DEFAULT_WEB_GRID_CONFIG }).reason, 'take_profit');
  assert.equal(evaluateExit({ position: short, price: 101.3, nowMs: NOW, config: DEFAULT_WEB_GRID_CONFIG }).reason, 'stop_loss');
});

test('실현 손익은 왕복 비용을 빼고 계산한다', () => {
  const position = openLong();
  const pnl = realizedPnlUsdt({ position, exitPrice: 100.25, config: DEFAULT_WEB_GRID_CONFIG });
  assert.ok(pnl != null);
  const gross = position.marginUsdt * 0.25; // 10배 × 가격 +2.5% = 증거금 +25%
  assert.ok(pnl! < gross && pnl! > 0, `pnl=${pnl} gross=${gross}`);
});

test('청산가 추정: 롱은 평단 아래, 숏은 평단 위', () => {
  const long = openLong();
  const short = openLong({ side: 'short' });
  const longLiq = estimateLiquidationPrice(long, DEFAULT_WEB_GRID_CONFIG)!;
  const shortLiq = estimateLiquidationPrice(short, DEFAULT_WEB_GRID_CONFIG)!;
  assert.ok(longLiq < 100 && shortLiq > 100);
  const prices = exitPrices(long, DEFAULT_WEB_GRID_CONFIG);
  assert.ok(prices.takeProfitPrice! > 100 && prices.stopLossPrice! < 100);
});

test('진입 리스크 게이트: 정상 통과와 차단 사유', () => {
  const base = {
    config: DEFAULT_WEB_GRID_CONFIG,
    risk: emptyRiskState(NOW, 100, kstDayKey(NOW)),
    nowMs: NOW,
    side: 'long' as const,
    equityUsdt: 100,
    usedMarginUsdt: 0,
    openPositions: 0,
    newMarginUsdt: 16.67,
    signalAt: new Date(NOW).toISOString(),
    btcChange24hPct: 0,
  };
  assert.equal(evaluateEntryRisk(base).allowed, true);
  assert.ok(evaluateEntryRisk({ ...base, signalAt: new Date(NOW - 20 * 60_000).toISOString() }).reasons.includes('SIGNAL_EXPIRED'));
  assert.ok(evaluateEntryRisk({ ...base, openPositions: 2 }).reasons.includes('MAX_POSITIONS'));
  assert.ok(evaluateEntryRisk({ ...base, btcChange24hPct: -6 }).reasons.includes('CRASH_LONG_BLOCK'));
  assert.equal(evaluateEntryRisk({ ...base, side: 'short', btcChange24hPct: -6 }).allowed, true);
  assert.ok(evaluateEntryRisk({ ...base, risk: { ...base.risk, realizedPnlTodayUsdt: -7 } }).reasons.includes('DAILY_LOSS_LIMIT'));
  assert.ok(evaluateEntryRisk({ ...base, risk: { ...base.risk, cooldownUntil: new Date(NOW + 60_000).toISOString() } }).reasons.includes('COOLDOWN_ACTIVE'));
});

test('리스크 상태: 3연패 쿨다운과 날짜 롤오버', () => {
  let risk = emptyRiskState(NOW, 100, kstDayKey(NOW));
  for (let i = 0; i < 3; i += 1) risk = registerTradeOutcome({ risk, pnlUsdt: -1, nowMs: NOW + i, config: DEFAULT_WEB_GRID_CONFIG });
  assert.equal(risk.consecutiveLosses, 3);
  assert.ok(risk.cooldownUntil != null);
  const win = registerTradeOutcome({ risk, pnlUsdt: 2, nowMs: NOW + 10, config: DEFAULT_WEB_GRID_CONFIG });
  assert.equal(win.consecutiveLosses, 0);
  const nextDay = rollRiskDay(win, NOW + 24 * 60 * 60_000, 101);
  assert.equal(nextDay.realizedPnlTodayUsdt, 0);
  assert.equal(nextDay.dayStartEquityUsdt, 101);
});
