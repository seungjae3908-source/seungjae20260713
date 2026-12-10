import test from 'node:test';
import assert from 'node:assert/strict';

import {
  PERFORMANCE_RECONCILIATION_CONTRACT,
  computeMaximumDrawdownPercent,
  formatReconciliationSummary,
  periodReturns,
  reconcileBacktestPerformance,
  recomputePerformance,
} from './performance-reconciliation.ts';

const curve = (values: number[]) => values.map((equity, index) => ({ timestamp: 1_700_000_000_000 + index * 60_000, equity }));

test('equity curve 로 총수익률과 최대낙폭을 독립 재계산한다', () => {
  const points = curve([100, 110, 99, 120]);
  const result = recomputePerformance(points);
  assert.equal(result.sampleCount, 3);
  assert.ok(Math.abs(result.totalReturnPercent - 20) < 1e-9, `총수익률 ${result.totalReturnPercent}`);
  // 고점 110 → 저점 99 = 10%
  assert.ok(Math.abs(result.maximumDrawdownPercent - 10) < 1e-9, `MDD ${result.maximumDrawdownPercent}`);
  assert.ok(result.sharpeRatio != null && Number.isFinite(result.sharpeRatio));
  assert.ok(result.sortinoRatio != null && Number.isFinite(result.sortinoRatio));
});

test('표본이 부족하면 지표를 0 으로 속이지 않고 null 을 돌려준다', () => {
  const single = recomputePerformance(curve([100]));
  assert.equal(single.sampleCount, 0);
  assert.equal(single.sharpeRatio, null);
  assert.equal(single.sortinoRatio, null);
  assert.equal(single.totalReturnPercent, null);
});

test('기간 수익률은 정렬된 equity 에서만 계산한다(입력 순서 무관)', () => {
  const shuffled = [
    { timestamp: 1_700_000_000_120_000, equity: 120 },
    { timestamp: 1_700_000_000_000_000, equity: 100 },
    { timestamp: 1_700_000_000_060_000, equity: 110 },
  ];
  const returns = periodReturns(shuffled);
  assert.equal(returns.length, 2);
  assert.ok(Math.abs(returns[0] - 0.1) < 1e-9);
});

test('낙폭 곡선이 단조 증가여도 최대낙폭은 0 이다', () => {
  assert.equal(computeMaximumDrawdownPercent(curve([100, 101, 102])), 0);
});

test('서버 값과 재계산 값이 같으면 ok, 다르면 불일치로 보고한다', () => {
  const points = curve([100, 110, 99, 120]);
  const recomputed = recomputePerformance(points);
  const good = reconcileBacktestPerformance({
    totalReturnPercent: recomputed.totalReturnPercent,
    maximumDrawdownPercent: recomputed.maximumDrawdownPercent,
    sharpeRatio: recomputed.sharpeRatio,
    sortinoRatio: recomputed.sortinoRatio,
    calmarRatio: recomputed.calmarRatio,
    equityCurve: points,
  });
  assert.equal(good.contract, PERFORMANCE_RECONCILIATION_CONTRACT);
  assert.equal(good.ok, true, formatReconciliationSummary(good));
  assert.equal(good.mismatches.length, 0);

  const bad = reconcileBacktestPerformance({
    totalReturnPercent: 20,
    maximumDrawdownPercent: 55, // 서버 계산 오류를 흉내낸다
    equityCurve: points,
  });
  assert.equal(bad.ok, false);
  assert.ok(bad.mismatches.some((entry) => entry.key === 'maximumDrawdownPercent'));
  assert.match(formatReconciliationSummary(bad), /불일치/);
});

test('재계산 표본이 없으면 "검증됨"으로 치지 않는다(검증 불가를 명시)', () => {
  const report = reconcileBacktestPerformance({
    sharpeRatio: 1.2,
    equityCurve: curve([100]), // 표본 부족 → 재계산 불가
  });
  assert.equal(report.ok, false);
  assert.equal(report.checked, 0, '대조 자체가 불가능하면 검증 건수는 0 이다');
});

test('equity curve 가 없으면 대조 불가를 명시한다', () => {
  const report = reconcileBacktestPerformance({ totalReturnPercent: 10, equityCurve: [] });
  assert.equal(report.checked, 0);
  assert.equal(report.ok, false);
  assert.match(formatReconciliationSummary(report), /대조할 수 없습니다/);
});
