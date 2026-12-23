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
  alignGridQuantity,
  type GridPosition,
  trailingStopLevel,
  protectionOrderPrices,
} from './futures-web-grid-engine';

const NOW = Date.parse('2026-12-18T05:00:00.000Z');

function openLong(overrides: Partial<Parameters<typeof openGridPosition>[0]> = {}): GridPosition {
  const opened = openGridPosition({
    mode: 'paper', symbol: 'BTCUSDT', side: 'long', price: 100, leverage: 5,
    config: DEFAULT_WEB_GRID_CONFIG, nowMs: NOW,
    signalId: 'sig-1', signalAt: new Date(NOW).toISOString(),
    ...overrides,
  });
  assert.ok(opened.position, opened.reason ?? 'position expected');
  return opened.position;
}

test('기본 설정(5배·600 USDT·A안 익절20%/손절8%): 1회 필요증거금 150 USDT와 4칸 분할 증거금', () => {
  assert.equal(DEFAULT_WEB_GRID_CONFIG.leverageMin, 5);
  assert.equal(DEFAULT_WEB_GRID_CONFIG.leverageMax, 5);
  assert.equal(DEFAULT_WEB_GRID_CONFIG.capitalUsdt, 600);
  assert.equal(DEFAULT_WEB_GRID_CONFIG.tpMarginPct, 20);
  assert.equal(DEFAULT_WEB_GRID_CONFIG.slMarginPct, 8);
  assert.equal(DEFAULT_WEB_GRID_CONFIG.maxSlots, 4);
  assert.equal(DEFAULT_WEB_GRID_CONFIG.entryAtrMinPct, 0);
  assert.equal(DEFAULT_WEB_GRID_CONFIG.riskPerTradePct, 2);
  assert.equal(DEFAULT_WEB_GRID_CONFIG.dailyLossLimitPct, 6);
  const margin = requiredMarginForTrade(DEFAULT_WEB_GRID_CONFIG);
  assert.ok(Math.abs(margin - 150) < 1e-6, `margin=${margin}`);
  const slots = slotMargins(DEFAULT_WEB_GRID_CONFIG);
  assert.equal(slots.length, 4);
  assert.ok(Math.abs(slots[0] - margin * 0.5) < 1e-6);
  for (const add of slots.slice(1)) assert.ok(Math.abs(add - margin * 0.1667) < 1e-4);
});

test('1칸 운용(maxSlots=1): 첫 칸에 필요증거금 전액을 배정해 설정금액만큼 운용한다', () => {
  const config = { ...DEFAULT_WEB_GRID_CONFIG, capitalUsdt: 959.41, slMarginPct: 10, riskPerTradePct: 2, maxSlots: 1 };
  const required = requiredMarginForTrade(config);
  assert.ok(Math.abs(required - 191.882) < 1e-3, `required=${required}`);
  const slots = slotMargins(config);
  assert.equal(slots.length, 1);
  assert.ok(Math.abs(slots[0] - required) < 1e-6, `slot0=${slots[0]}`);
  // 설정금액을 2배로 늘리면 1회 증거금도 2배가 된다.
  const doubled = slotMargins({ ...config, capitalUsdt: 1918.82 });
  assert.ok(Math.abs(doubled[0] - required * 2) < 1e-3);
});

test('배율: 기본은 설정 배율(5배), ATR 없으면 null', () => {
  assert.equal(leverageForVolatility(null), null);
  assert.equal(leverageForVolatility(0), null);
  assert.equal(leverageForVolatility(0.3), 5);
  assert.equal(leverageForVolatility(1.2), 5);
  assert.equal(leverageForVolatility(0.75), 5);
  assert.equal(leverageForVolatility(5), 5);
  // 설정 배율이 7배면 ATR 구간과 무관하게 7배를 따른다.
  assert.equal(leverageForVolatility(0.75, { ...DEFAULT_WEB_GRID_CONFIG, leverageMin: 7, leverageMax: 7 }), 7);
});

test('포지션 개설: 가격/레버리지 검증과 가중평균 평단', () => {
  const bad = openGridPosition({
    mode: 'paper', symbol: 'BTCUSDT', side: 'long', price: 0, leverage: 5,
    config: DEFAULT_WEB_GRID_CONFIG, nowMs: NOW, signalId: 'x', signalAt: new Date(NOW).toISOString(),
  });
  assert.equal(bad.position, null);
  assert.equal(bad.reason, 'PRICE_UNAVAILABLE');
  const wrongLev = openGridPosition({
    mode: 'paper', symbol: 'BTCUSDT', side: 'long', price: 100, leverage: 10,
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
  // 손절가(98.4) 0.5% 이내(98.892 이하)는 물타기 금지
  const nearStop = evaluateGridAdd({ position, price: 98, nowMs: NOW + 61 * 60_000, config: DEFAULT_WEB_GRID_CONFIG });
  assert.equal(nearStop.add, false);
  assert.equal(nearStop.reason, 'NEAR_STOP_LOSS');
  const add = evaluateGridAdd({ position, price: 99.2, nowMs: NOW + 61 * 60_000, config: DEFAULT_WEB_GRID_CONFIG });
  assert.equal(add.add, true);
  assert.ok(add.marginUsdt != null && add.quantity != null);
  const updated = applyGridAdd({ position, price: 99.2, marginUsdt: add.marginUsdt!, quantity: add.quantity!, nowMs: NOW + 61 * 60_000 });
  assert.equal(updated.entries.length, 2);
  assert.ok(updated.averageEntryPrice < 100, '평단이 내려가야 한다');
});

test('청산 판정: 롱/숏 방향·익절(+20% 증거금)·손절(-8%)·시간청산(24시간)', () => {
  const long = openLong();
  // A안 5배: +20% 증거금 = 가격 +4%, -8% 증거금 = 가격 -1.6%
  assert.equal(evaluateExit({ position: long, price: 104.1, nowMs: NOW, config: DEFAULT_WEB_GRID_CONFIG }).reason, 'take_profit');
  assert.equal(evaluateExit({ position: long, price: 98.3, nowMs: NOW, config: DEFAULT_WEB_GRID_CONFIG }).reason, 'stop_loss');
  assert.equal(evaluateExit({ position: long, price: 100.05, nowMs: NOW, config: DEFAULT_WEB_GRID_CONFIG }).exit, false);
  assert.equal(evaluateExit({ position: long, price: 100, nowMs: NOW + 1439 * 60_000, config: DEFAULT_WEB_GRID_CONFIG }).exit, false);
  assert.equal(evaluateExit({ position: long, price: 100, nowMs: NOW + 1441 * 60_000, config: DEFAULT_WEB_GRID_CONFIG }).reason, 'time_exit');
  const short = openLong({ side: 'short' });
  assert.ok(positionMarginPnlPercent(short, 99)! > 0, '숏은 하락이 이익');
  assert.equal(evaluateExit({ position: short, price: 95.9, nowMs: NOW, config: DEFAULT_WEB_GRID_CONFIG }).reason, 'take_profit');
  assert.equal(evaluateExit({ position: short, price: 101.7, nowMs: NOW, config: DEFAULT_WEB_GRID_CONFIG }).reason, 'stop_loss');
});

test('실현 손익은 왕복 비용을 빼고 계산한다', () => {
  const position = openLong();
  const pnl = realizedPnlUsdt({ position, exitPrice: 100.25, config: DEFAULT_WEB_GRID_CONFIG });
  assert.ok(pnl != null);
  const gross = position.marginUsdt * 0.125; // 5배 × 가격 +2.5% = 증거금 +12.5%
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
  // paper 24시간 가동: 손실 기반 차단(쿨다운·일손실·급락롱·증거금버퍼)은 ignoreLossGuards 로 건너뛴다. 단 만기·상한은 유지.
  const lossy = {
    ...base,
    btcChange24hPct: -6,
    risk: { ...base.risk, realizedPnlTodayUsdt: -7, cooldownUntil: new Date(NOW + 60_000).toISOString() },
    usedMarginUsdt: 90,
    ignoreLossGuards: true,
  };
  assert.equal(evaluateEntryRisk(lossy).allowed, true, evaluateEntryRisk(lossy).reasons.join(','));
  assert.ok(evaluateEntryRisk({ ...lossy, ignoreLossGuards: false }).reasons.includes('DAILY_LOSS_LIMIT'));
  assert.ok(evaluateEntryRisk({ ...lossy, signalAt: new Date(NOW - 20 * 60_000).toISOString() }).reasons.includes('SIGNAL_EXPIRED'));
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

test('그리드 유형: 상승형=롱, 하락형=숏, 횡보형=양방향 + 방향 불일치 차단', () => {
  const upShort = openGridPosition({
    mode: 'paper', symbol: 'BTCUSDT', side: 'short', price: 100, leverage: 5,
    config: DEFAULT_WEB_GRID_CONFIG, nowMs: NOW, signalId: 's', signalAt: new Date(NOW).toISOString(),
    gridType: 'up',
  });
  assert.equal(upShort.position, null);
  assert.equal(upShort.reason, 'GRID_TYPE_SIDE_MISMATCH');
  const downLong = openGridPosition({
    mode: 'paper', symbol: 'BTCUSDT', side: 'long', price: 100, leverage: 5,
    config: DEFAULT_WEB_GRID_CONFIG, nowMs: NOW, signalId: 's', signalAt: new Date(NOW).toISOString(),
    gridType: 'down',
  });
  assert.equal(downLong.reason, 'GRID_TYPE_SIDE_MISMATCH');
  const up = openLong({ gridType: 'up' });
  assert.equal(up.gridType, 'up');
  const sidewaysShort = openLong({ side: 'short', gridType: 'sideways' });
  assert.equal(sidewaysShort.gridType, 'sideways');
});

test('수량 정렬: 거래소 주문 단위(ETHUSDT 0.01)에 맞춰 내림, 최소 수량 미달은 null', () => {
  const eth = { ...DEFAULT_WEB_GRID_CONFIG, symbol: 'ETHUSDT', quantityStep: 0.01, minQuantity: 0.01 };
  assert.equal(alignGridQuantity(0.08333, eth), 0.08);
  assert.equal(alignGridQuantity(0.009, eth), null);
  const opened = openGridPosition({
    mode: 'live', symbol: 'ETHUSDT', side: 'long', price: 4500, leverage: 5,
    config: eth, nowMs: NOW, signalId: 's', signalAt: new Date(NOW).toISOString(), gridType: 'up',
  });
  assert.ok(opened.position);
  assert.equal(opened.position!.quantity, 0.08);
});

test('24/7 쿨다운: 3연패 뒤 10분 쿨다운, 쿨다운이 끝나면 연패 카운트를 새로 시작한다', () => {
  assert.equal(DEFAULT_WEB_GRID_CONFIG.cooldownMinutes, 10);
  let risk = emptyRiskState(NOW, 100, kstDayKey(NOW));
  for (let i = 0; i < 3; i += 1) {
    risk = registerTradeOutcome({ risk, pnlUsdt: -1, nowMs: NOW + i, config: DEFAULT_WEB_GRID_CONFIG });
  }
  assert.equal(risk.consecutiveLosses, 3);
  const until = Date.parse(risk.cooldownUntil!);
  assert.equal(until, NOW + 2 + 10 * 60_000);
  // 쿨다운이 끝난 뒤 첫 손실은 연패 1로 새로 센다(곧바로 재쿨다운되지 않는다).
  const afterCooldown = registerTradeOutcome({ risk, pnlUsdt: -1, nowMs: until + 1_000, config: DEFAULT_WEB_GRID_CONFIG });
  assert.equal(afterCooldown.consecutiveLosses, 1);
  assert.equal(afterCooldown.cooldownUntil, null);
});


test('트레일링 스톱: 활성 기준 이상 이익이면 고점 대비 되돌림에서 청산하고, 활성화 전에는 기존 고정 익절을 쓴다', () => {
  const config = DEFAULT_WEB_GRID_CONFIG;
  const position = openGridPosition({
    mode: 'paper', symbol: 'BTCUSDT', side: 'long', price: 100, leverage: 5, config, nowMs: NOW,
    signalId: 's-trail', signalAt: new Date(NOW).toISOString(),
  }).position!;
  // 5배 기준 활성 1.2% 증거금 = 가격 +0.24% → 100.24 이상 극단에서 활성.
  const notArmed = trailingStopLevel({ position, favorableExtreme: 100.1, config });
  assert.equal(notArmed.armed, false);
  // 활성 전에는 기존 고정 익절(+20% 증거금 = 가격 +4%)이 동작한다.
  assert.equal(evaluateExit({ position, price: 104.1, nowMs: NOW, config, favorableExtreme: 104.1 }).reason, 'hold');
  assert.equal(evaluateExit({ position, price: 104.1, nowMs: NOW, config, favorableExtreme: 100.1 }).reason, 'take_profit');

  // 극단 100.4 (+2% 증거금) → 활성, 손절선 = max(본전 100.16, 100.4*0.998=100.199) = 100.199
  const armed = trailingStopLevel({ position, favorableExtreme: 100.4, config });
  assert.equal(armed.armed, true);
  assert.ok(armed.stopPrice != null && Math.abs(armed.stopPrice - 100.1992) < 1e-3);
  assert.equal(evaluateExit({ position, price: 100.3, nowMs: NOW, config, favorableExtreme: 100.4 }).reason, 'hold');
  assert.equal(evaluateExit({ position, price: 100.19, nowMs: NOW, config, favorableExtreme: 100.4 }).reason, 'trailing_stop');

  // 105까지 간 뒤 104.9로 밀리면 고정 익절(+20% 증거금)을 넘겨도 즉시 익절하지 않고 추적한다.
  assert.equal(evaluateExit({ position, price: 104.9, nowMs: NOW, config, favorableExtreme: 105 }).reason, 'hold');
  assert.equal(evaluateExit({ position, price: 104.7, nowMs: NOW, config, favorableExtreme: 105 }).reason, 'trailing_stop');
});

test('트레일링 스톱: 숏 포지션은 저점 대비 반등에서 청산하고, 보호주문은 고정 익절을 걸지 않는다', () => {
  const config = DEFAULT_WEB_GRID_CONFIG;
  const position = openGridPosition({
    mode: 'paper', symbol: 'BTCUSDT', side: 'short', price: 100, leverage: 5, config, nowMs: NOW,
    signalId: 's-trail-short', signalAt: new Date(NOW).toISOString(),
  }).position!;
  const armed = trailingStopLevel({ position, favorableExtreme: 99.0, config });
  assert.equal(armed.armed, true);
  assert.ok(armed.stopPrice != null && armed.stopPrice > 99);
  assert.equal(evaluateExit({ position, price: 98.9, nowMs: NOW, config, favorableExtreme: 99.0 }).reason, 'hold');
  assert.equal(evaluateExit({ position, price: 99.3, nowMs: NOW, config, favorableExtreme: 99.0 }).reason, 'trailing_stop');
  assert.deepEqual(protectionOrderPrices(position, config).takeProfitPrice, null);
  assert.ok(protectionOrderPrices(position, config).stopLossPrice != null);
  // 트레일링 비활성 설정이면 기존 고정 익절 주문을 유지한다.
  assert.ok(protectionOrderPrices(position, { ...config, trailArmMarginPct: 0, trailGapMarginPct: 0 }).takeProfitPrice != null);
  // 트레일링 활성 후에는 거래소 손절주문 가격도 추적 손절선으로 올린다(틱 사이 급락 보호).
  const armedPrices = protectionOrderPrices(position, config, 99.0);
  assert.equal(armedPrices.takeProfitPrice, null);
  assert.ok(armedPrices.stopLossPrice != null && Math.abs(armedPrices.stopLossPrice - armed.stopPrice!) < 1e-9);
  // 활성 전(100.1)에는 기존 고정 손절가를 유지한다.
  const beforeArmed = protectionOrderPrices(position, config, 100.1);
  assert.ok(beforeArmed.stopLossPrice != null && beforeArmed.stopLossPrice > 100);
});

test('검증 숏(trailingDisabled): 고정 절대 TP/SL 만 사용하고 추적손절·고점추적은 비활성', () => {
  const config = DEFAULT_WEB_GRID_CONFIG;
  const position = openGridPosition({
    mode: 'paper', symbol: 'BTCUSDT', side: 'short', price: 100, leverage: 5, config, nowMs: NOW,
    signalId: 's-validate-short', signalAt: new Date(NOW).toISOString(),
    takeProfitPrice: 98, stopLossPrice: 102, trailingDisabled: true,
  }).position!;
  assert.equal(position.trailingDisabled, true);
  // 유리한 극단이 트레일링 활성 기준(1.2% 증거금)을 크게 넘어도 추적손절이 켜지지 않는다.
  assert.equal(trailingStopLevel({ position, favorableExtreme: 95, config }).armed, true);
  assert.equal(evaluateExit({ position, price: 97.9, nowMs: NOW, config, favorableExtreme: 95 }).reason, 'take_profit');
  assert.equal(evaluateExit({ position, price: 98.1, nowMs: NOW, config, favorableExtreme: 95 }).reason, 'hold');
  assert.equal(evaluateExit({ position, price: 102.1, nowMs: NOW, config, favorableExtreme: 95 }).reason, 'stop_loss');
  // 보호주문도 고정 익절 가격을 유지한다(트레일링 켜진 설정이어도).
  const prices = protectionOrderPrices(position, config, 95);
  assert.equal(prices.takeProfitPrice, 98);
  assert.equal(prices.stopLossPrice, 102);
});
