// 7차 E2E-PAPER-LEDGER-CONSISTENCY 회귀 테스트.
// 실제 수치로 회계 항등식·부분체결·중복·재시작 복구·시장별 규칙 분리를 검증한다.
// @ts-nocheck
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyPaperTradingAction,
  calculatePaperTradingStatistics,
  createPaperTradingState,
  type PaperContractRules,
  type PaperMarketData,
  type PaperOrderRequest,
  type PaperTradingState,
} from './paper-trading-engine.service.js';
import type { RiskEngineInput } from './trading-risk-engine.service.js';
import { manualCanonicalFixture } from './manual-paper-canonical-contract.fixture.js';
import { manualPaperEvidenceSha256 } from './manual-paper-canonical-contract.service.js';
import { validatePaperReadiness } from './trade-paper-market-contract.service.js';

const NOW = new Date('2026-08-02T02:30:00.000Z');
const NOW_ISO = NOW.toISOString();
const EPS = 1e-8;

const market = (overrides: Partial<PaperMarketData> = {}): PaperMarketData => ({
  symbol: 'BTCUSDT', price: 100, lastPrice: 100, markPrice: 100, bidPrice: 99.9, askPrice: 100.1,
  fundingRate: 0.0001, status: 'live', updatedAt: NOW_ISO, warnings: [], ...overrides,
});
const rules = (overrides: Partial<PaperContractRules> = {}): PaperContractRules => ({
  symbol: 'BTCUSDT', quantityStep: 0.001, quantityPrecision: 3, minimumQuantity: 0.001,
  minimumNotional: 5, maximumLeverage: 10, maintenanceMarginRate: 0.005, status: 'live',
  updatedAt: NOW_ISO, warnings: [], ...overrides,
});
const request = (overrides: Partial<PaperOrderRequest> = {}): PaperOrderRequest => ({
  symbol: 'BTCUSDT', side: 'long', orderType: 'market', leverage: 2, stopLossPrice: 98,
  takeProfitPrice1: 105, takeProfitPrice2: 108, targetClosePercent1: 50, targetClosePercent2: 50,
  strategyName: 'manual', marketRegime: 'trend', ...overrides,
});
const riskInput = (overrides: Partial<RiskEngineInput> = {}): RiskEngineInput => ({
  market: 'crypto-futures', symbol: 'BTCUSDT', side: 'long', accountBalance: 10_000, entryPrice: 100,
  stopLossPrice: 98, targetPrice1: 105, targetPrice2: 108, leverage: 2, riskPercent: 0.5,
  entryFeeRate: 0.0006, exitFeeRate: 0.0006, slippageRate: 0.0005, estimatedFundingRate: 0.0001,
  dataStatus: 'live', contractRulesStatus: 'live', ...overrides,
});

function place(state = createPaperTradingState(10_000, NOW), options: any = {}) {
  const req = request(options.request);
  return applyPaperTradingAction(state, {
    type: 'place_order', eventId: options.eventId ?? 'place-1', request: req,
    market: market(options.market), contractRules: rules(options.rules),
    riskInput: riskInput({ side: req.side, leverage: req.leverage, stopLossPrice: req.stopLossPrice,
      targetPrice1: req.takeProfitPrice1, targetPrice2: req.takeProfitPrice2, ...options.risk }),
  }, options.now ?? NOW);
}
function close(state: PaperTradingState, percentage: 25 | 50 | 75 | 100 = 100, eventId = `close-${percentage}`, at = NOW) {
  const position = state.positions.find((item) => item.status !== 'closed');
  assert.ok(position);
  return applyPaperTradingAction(state, {
    type: 'close_position', eventId, positionId: position.id, percentage,
    market: market({ price: 104, bidPrice: 104, askPrice: 104.1, markPrice: 104, updatedAt: at.toISOString() }),
    at: at.toISOString(),
  }, at);
}
const near = (a: number, b: number, tolerance = 1e-6) => Math.abs(a - b) <= tolerance;
function assertAccountIdentity(state: PaperTradingState) {
  const { account } = state;
  assert.ok(near(account.cashBalance, account.initialBalance + account.realizedPnl), 'cash == initial + realized');
  assert.ok(near(account.equity, account.cashBalance + account.unrealizedPnl), 'equity == cash + unrealized');
  assert.ok(near(account.availableMargin, account.equity - account.usedMargin), 'available == equity - usedMargin');
}
function assertJournalCrossfoot(entry: any) {
  assert.ok(near(entry.netPnl, entry.grossPnl - entry.entryFee - entry.exitFee - entry.slippageCost - entry.fundingCost),
    'netPnl == grossPnl - entryFee - exitFee - slippage - funding');
  assert.ok(near(entry.closedQuantity + entry.remainingQuantity, entry.initialQuantity), 'closed + remaining == initial');
}

test('부분체결: 실제 누적 체결수량·체결금액 기준으로만 계좌·포지션이 반영된다', async () => {
  const state = createPaperTradingState(10_000, NOW);
  // 요청 5, 호가 depth 1 → PARTIALLY_FILLED(1). 커미션은 체결 명목금액에만 부과.
  const f = await manualCanonicalFixture(state, { partialEntry: true });
  assert.equal(f.evidence.position.sample.fill.status, 'PARTIALLY_FILLED');
  assert.equal(f.evidence.position.sample.fill.requestedQuantity, 5);
  assert.equal(f.evidence.position.sample.fill.filledQuantity, 1);
  const opened = applyPaperTradingAction(state, {
    type: 'place_order', eventId: 'partial-entry', request: request({
      symbol: f.canonicalIdentity.symbol, side: 'long', leverage: f.canonicalIdentity.leverage,
      canonicalIdentity: f.canonicalIdentity,
    }),
    market: market({ symbol: f.canonicalIdentity.symbol, updatedAt: NOW_ISO }),
    contractRules: rules({ symbol: f.canonicalIdentity.symbol, updatedAt: NOW_ISO }),
    riskInput: riskInput(),
  }, f.now, f.evidence);
  assert.equal(opened.order.status, 'filled');
  assert.equal(opened.order.quantity, 1, '주문 수량은 요청 5가 아니라 누적 체결 1');
  assert.equal(opened.position.quantity, 1);
  assert.equal(opened.position.remainingQuantity, 1);
  // commission 0.1% × 체결 명목 100 = 0.1 (요청 500 기준 0.5가 아님)
  assert.ok(near(opened.position.entryFee, 0.1, 1e-9), `entryFee=${opened.position.entryFee}`);
  assert.ok(near(opened.state.account.cashBalance, 9_999.9, 1e-9), 'cash는 체결 수량 커미션만 차감');
  assert.ok(near(opened.position.requiredMargin, 100 / f.canonicalIdentity.leverage), '증거금은 체결 명목 기준');
  assertAccountIdentity(opened.state);
});

test('부분체결 포지션도 청산 시 회계 항등식을 유지한다(미체결 수량 비용 0)', async () => {
  const state = createPaperTradingState(10_000, NOW);
  const f = await manualCanonicalFixture(state, { partialEntry: true });
  const opened = applyPaperTradingAction(state, {
    type: 'place_order', eventId: 'partial-entry-exit', request: request({
      symbol: f.canonicalIdentity.symbol, side: 'long', leverage: f.canonicalIdentity.leverage,
      canonicalIdentity: f.canonicalIdentity,
    }),
    market: market({ symbol: f.canonicalIdentity.symbol, updatedAt: NOW_ISO }),
    contractRules: rules({ symbol: f.canonicalIdentity.symbol, updatedAt: NOW_ISO }),
    riskInput: riskInput(),
  }, f.now, f.evidence);
  const settled = applyPaperTradingAction(opened.state, {
    type: 'close_position', eventId: 'partial-entry-close', positionId: opened.position.id, percentage: 100,
    market: market({ symbol: f.canonicalIdentity.symbol,
      bidPrice: f.exitEvidence.settlement.observation.settlementInput.exitQuote.bid, updatedAt: f.exitNow.toISOString() }),
    at: f.exitNow.toISOString(),
  }, f.exitNow, { ...f.exitEvidence, paperStateSha256: manualPaperEvidenceSha256(opened.state) });
  const journal = settled.state.journal[0];
  assert.equal(journal.status, 'closed');
  assert.equal(journal.initialQuantity, 1, '미체결 4는 저널 수량에 포함되지 않는다');
  assert.equal(journal.canonicalPaper.settlement.quantity, 1);
  assert.ok(near(settled.state.account.cashBalance, 10_000 + journal.netPnl, 1e-8));
  assertAccountIdentity(settled.state);
});

test('부분청산은 실제 청산 수량·비례 원가 배분으로 잔고·포지션·저널을 갱신한다', () => {
  const opened = place();
  const original = { quantity: opened.position.quantity, entryFee: opened.position.entryFee };
  const partial = close(opened.state, 50, 'p-half');
  const fill = partial.fills[0];
  assert.ok(near(fill.quantity, original.quantity / 2, 1e-6));
  assert.equal(partial.position.status, 'partially_closed');
  assert.ok(near(partial.position.remainingQuantity, original.quantity - fill.quantity, 1e-6));
  assert.ok(near(partial.position.entryFee, original.entryFee, 1e-12), '진입 수수료는 원 포지션에 1회만 기록');
  assertAccountIdentity(partial.state);
  assertJournalCrossfoot(partial.state.journal[0]);

  const final = close(partial.state, 100, 'p-rest');
  assert.equal(final.position.status, 'closed');
  assert.equal(final.position.remainingQuantity, 0);
  assert.equal(final.state.journal.length, 1, '부분청산은 동일 저널을 갱신한다');
  const exits = final.state.fills.filter((item) => item.positionId === final.position.id && item.fillReason !== 'market');
  assert.ok(near(exits.reduce((sum, item) => sum + item.quantity, 0), final.state.journal[0].closedQuantity, 1e-6));
  assertJournalCrossfoot(final.state.journal[0]);
  assertAccountIdentity(final.state);
});

test('펀딩비는 보유수량×경과구간 적분과 일치하고 부분청산에서 중복 차감되지 않는다', () => {
  const opened = place();
  const position = opened.position;
  const t8 = new Date(NOW.getTime() + 8 * 3_600_000);
  const t16 = new Date(NOW.getTime() + 16 * 3_600_000);
  const first = close(opened.state, 50, 'fund-a', t8);
  const second = close(first.state, 100, 'fund-b', t16);
  const q1 = first.fills[0].quantity;
  const q2 = second.fills[0].quantity;
  const rate = position.fundingRatePerInterval;
  const ref = position.entryReferencePrice;
  const expected = ref * q1 * rate * (8 / position.fundingIntervalHours)
    + ref * q2 * rate * (16 / position.fundingIntervalHours);
  const actual = first.fills[0].fundingCost + second.fills[0].fundingCost;
  assert.ok(near(actual, expected, 1e-6), `funding ${actual} vs ${expected}`);
  assert.ok(second.state.journal[0].fundingCost > 0, 'long은 양의 펀딩비를 지불');
  assertAccountIdentity(second.state);
  assertJournalCrossfoot(second.state.journal[0]);
});

test('동일 이벤트 재전송은 어떤 액션에서도 잔고·포지션·원장을 두 번 반영하지 않는다', () => {
  const opened = place();
  const partial = close(opened.state, 50, 'dup-close');
  const before = JSON.stringify(partial.state);
  const replay = applyPaperTradingAction(partial.state, {
    type: 'close_position', eventId: 'dup-close', positionId: partial.position.id, percentage: 50,
    market: market(), at: NOW_ISO,
  }, NOW);
  assert.equal(replay.duplicateEvent, true);
  assert.equal(replay.fills.length, 0);
  assert.equal(JSON.stringify(replay.state), before);

  const mark = applyPaperTradingAction(partial.state, { type: 'mark_price', eventId: 'dup-mark', symbol: 'BTCUSDT', price: 111, at: NOW_ISO }, NOW);
  const markedAgain = applyPaperTradingAction(mark.state, { type: 'mark_price', eventId: 'dup-mark', symbol: 'BTCUSDT', price: 111, at: NOW_ISO }, NOW);
  assert.equal(markedAgain.duplicateEvent, true);
  assert.equal(markedAgain.state.account.cashBalance, mark.state.account.cashBalance);
  assert.equal(markedAgain.state.account.unrealizedPnl, mark.state.account.unrealizedPnl);
});

test('재시작 복구: 영속 JSON에서 복원한 상태가 동일 후속 결과를 낸다', () => {
  const opened = place(undefined, { eventId: 'restart-place' });
  const partial = close(opened.state, 50, 'restart-close-a');
  const persisted = JSON.parse(JSON.stringify(partial.state)) as PaperTradingState;
  const resumed = applyPaperTradingAction(persisted,
    { type: 'mark_price', eventId: 'restart-mark', symbol: 'BTCUSDT', price: 106, at: NOW_ISO }, NOW);
  const direct = applyPaperTradingAction(partial.state,
    { type: 'mark_price', eventId: 'restart-mark', symbol: 'BTCUSDT', price: 106, at: NOW_ISO }, NOW);
  const resumedFinal = close(resumed.state, 100, 'restart-close-b');
  const directFinal = close(direct.state, 100, 'restart-close-b');
  assert.deepEqual(resumedFinal.state.account, directFinal.state.account);
  assert.deepEqual(resumedFinal.state.positions, directFinal.state.positions);
  assert.deepEqual(resumedFinal.state.fills, directFinal.state.fills);
  assert.deepEqual(resumedFinal.state.journal, directFinal.state.journal);
  assert.deepEqual(resumedFinal.state.processedEventIds, directFinal.state.processedEventIds);
  assertAccountIdentity(resumedFinal.state);
});

test('통계는 저널 비용을 1회만 합산하고 누적 순손익과 일치한다', () => {
  const opened = place(undefined, { eventId: 'stats-place' });
  const t8 = new Date(NOW.getTime() + 8 * 3_600_000);
  const partial = close(opened.state, 25, 'stats-a', t8);
  const final = close(partial.state, 100, 'stats-b', t8);
  const journal = final.state.journal;
  const stats = calculatePaperTradingStatistics(journal);
  assert.equal(stats.totalTrades, 1);
  assert.ok(near(stats.totalFees, journal.reduce((sum, entry) => sum + entry.entryFee + entry.exitFee, 0), 1e-9));
  assert.ok(near(stats.totalFunding, journal.reduce((sum, entry) => sum + entry.fundingCost, 0), 1e-9));
  assert.ok(near(stats.totalSlippage, journal.reduce((sum, entry) => sum + entry.slippageCost, 0), 1e-9));
  assert.ok(near(stats.cumulativeNetPnl, journal.reduce((sum, entry) => sum + entry.netPnl, 0), 1e-9));
  assert.equal(stats.totalTrades, 1, '부분청산은 별도 거래로 중복 집계하지 않는다');
});

test('현물/선물 회계 규칙 분리: 선물만 레버리지·펀딩·증거금 증거를 요구한다', () => {
  const now = 1_800_000_000_000;
  const base = {
    providerProvenance: 'public', observedAtMs: now - 1, costPolicyVersion: 'cost-v1',
    feePercent: 0.001, spreadPercent: 0, slippagePercent: 0, tickSize: 1, liquidity: 10,
    partialFillModel: 'ORDER_BOOK',
  };
  const spot = validatePaperReadiness({
    ...base, market: 'CRYPTO_SPOT', provider: 'upbit', direction: 'BUY', minimumOrderNotional: 1,
  }, now);
  assert.equal(spot.ready, true, JSON.stringify(spot.blockers));
  // 현물은 LONG/SHORT 방향 개념이 없다.
  const spotLong = validatePaperReadiness({ ...base, market: 'CRYPTO_SPOT', provider: 'upbit', direction: 'LONG', minimumOrderNotional: 1 }, now);
  assert.ok(spotLong.blockers.includes('DIRECTION_UNSUPPORTED'));
  // 선물은 펀딩·레버리지·증거금·청산거리 규칙이 별도로 필요하다.
  const futures = {
    ...base, market: 'CRYPTO_FUTURES', provider: 'bitget', direction: 'LONG',
    minimumOrderQuantity: 0.001, quantityStep: 0.001, quantityPrecision: 3, markPrice: 100,
    fundingRate: 0.0001, leverage: 2, marginMode: 'isolated', liquidationDistancePercent: 30,
  };
  assert.equal(validatePaperReadiness(futures, now).ready, true);
  const noFunding = validatePaperReadiness({ ...futures, fundingRate: undefined }, now);
  assert.ok(noFunding.blockers.includes('FUNDING_RATE_INVALID'), '선물 회계는 펀딩 증거 없이 READY가 될 수 없다');
  const spotNoNotional = validatePaperReadiness({ ...base, market: 'CRYPTO_SPOT', provider: 'upbit', direction: 'BUY' }, now);
  assert.ok(spotNoNotional.blockers.includes('MINIMUM_ORDER_NOTIONAL_INVALID'), '현물은 최소 주문금액 규칙을 사용한다');
});
