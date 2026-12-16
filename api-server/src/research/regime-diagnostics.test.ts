import test from 'node:test';
import assert from 'node:assert/strict';
import { computeRegimeDiagnostics, negativeRegimes, regimeOf, MIN_REGIME_SAMPLE } from './regime-diagnostics';

const row = (trendScore: number, atrPct: number, netPct: number) => ({ x: [trendScore, 1, atrPct, 1, 9, 2, 50, 0.7, 0.7], netPct });

test('국면 분류: 고변동성이 먼저, 그 다음 추세, 나머지는 횡보', () => {
  assert.equal(regimeOf([0.8, 1, 3.1]), 'HIGH_VOL');
  assert.equal(regimeOf([-0.6, 1, 0.8]), 'TREND');
  assert.equal(regimeOf([0.1, 1, 0.5]), 'RANGE');
});

test('국면별 거래 수·승률·평균·PF를 계산하고 빈 국면은 null로 둔다', () => {
  const diags = computeRegimeDiagnostics([row(0.8, 1, 1), row(0.8, 1, -0.5), row(0.1, 0.5, 0.2)]);
  const trend = diags.find((d) => d.regime === 'TREND')!;
  assert.equal(trend.trades, 2);
  assert.equal(trend.winRate, 0.5);
  assert.equal(trend.avgNetPct, 0.25);
  assert.equal(trend.profitFactor, 2);
  const highVol = diags.find((d) => d.regime === 'HIGH_VOL')!;
  assert.equal(highVol.trades, 0);
  assert.equal(highVol.avgNetPct, null);
});

test('표본이 30건 미만이면 음수 국면이어도 차단하지 않는다', () => {
  const rows = Array.from({ length: MIN_REGIME_SAMPLE - 1 }, () => row(0.1, 0.5, -0.3));
  assert.equal(negativeRegimes(computeRegimeDiagnostics(rows)).length, 0);
});

test('표본 30건 이상에서 평균 음수·PF<1인 국면을 차단 대상으로 표시한다', () => {
  const rows = Array.from({ length: MIN_REGIME_SAMPLE }, () => row(0.1, 0.5, -0.3));
  const neg = negativeRegimes(computeRegimeDiagnostics(rows));
  assert.equal(neg.length, 1);
  assert.equal(neg[0].regime, 'RANGE');
});
