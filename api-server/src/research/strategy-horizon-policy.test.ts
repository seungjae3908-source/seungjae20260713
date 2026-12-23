import test from 'node:test';
import assert from 'node:assert/strict';
import { describeStrategyHorizon, formatStrategyHorizonLine, horizonLabelFor, horizonModeForTimeframe } from './strategy-horizon-policy';

test('시간봉 → 전략 모드와 보유 지평 라벨', () => {
  assert.equal(horizonModeForTimeframe('5m'), 'scalping');
  assert.equal(horizonModeForTimeframe('15m'), 'scalping');
  assert.equal(horizonModeForTimeframe('60m'), 'swing');
  assert.equal(horizonModeForTimeframe('4H'), 'swing');
  assert.equal(horizonModeForTimeframe('1D'), 'position');
  assert.equal(horizonLabelFor('5m'), '최대 2시간(5분봉 24봉)');
  assert.equal(horizonLabelFor('15m'), '최대 4시간(15분봉 16봉)');
  assert.equal(horizonLabelFor('60m'), '최대 6시간(60분봉 6봉)');
  assert.equal(horizonLabelFor('4H'), '최대 24시간(4시간봉 6봉)');
  assert.equal(horizonLabelFor('1D'), '최대 5거래일(120시간)');
});

test('검증 규칙이 있으면 실측 승률·목표 도달 확률을 붙인다', () => {
  const futuresShort = describeStrategyHorizon({ lane: 'FUTURES', timeframe: '4H', edgeRule: 'FUTURES_4H_BEAR_TREND_SHORT' });
  assert.equal(futuresShort.modeLabel, '스윙');
  assert.equal(futuresShort.horizonHours, 24);
  assert.equal(futuresShort.stats?.verified, true);
  assert.equal(futuresShort.stats?.sampleN, 5169);
  assert.equal(futuresShort.stats?.netPct, 0.19);
  assert.match(futuresShort.stats?.exitRule ?? '', /50% 익절/);
  const line = formatStrategyHorizonLine(futuresShort);
  assert.match(line, /스윙 · 최대 24시간/);
  assert.match(line, /승률 48%/);
  assert.match(line, /1차 목표\(1\.5R\) 도달 25%/);

  const us1d = describeStrategyHorizon({ lane: 'US', timeframe: '1D', edgeRule: 'US_1D_OVERSOLD_BOUNCE' });
  assert.equal(us1d.modeLabel, '포지션');
  assert.equal(us1d.horizonHours, 120);
  assert.equal(us1d.stats?.winRatePct, 62.5);
  assert.equal(us1d.stats?.netPct, 1.53);
  assert.match(us1d.stats?.exitRule ?? '', /전량 익절/);
});

test('검증 규칙이 없는 레인(KR·SPOT)은 확률을 지어내지 않는다', () => {
  const kr = describeStrategyHorizon({ lane: 'KR', timeframe: '5m' });
  assert.equal(kr.stats, null);
  assert.match(kr.note, /관찰 전용/);
  assert.match(formatStrategyHorizonLine(kr), /확률 미확인/);

  const spot = describeStrategyHorizon({ lane: 'SPOT', timeframe: '4H' });
  assert.equal(spot.stats, null);
  assert.match(spot.note, /관찰 전용/);
});

test('단타 그림자 표본은 미검증으로 표시한다', () => {
  const scalping = describeStrategyHorizon({ lane: 'FUTURES', timeframe: '5m', mode: 'scalping' });
  assert.equal(scalping.modeLabel, '단타');
  assert.equal(scalping.horizonHours, 2);
  assert.equal(scalping.stats?.verified, false);
  assert.match(formatStrategyHorizonLine(scalping), /승률 44%/);
  const usScalping = describeStrategyHorizon({ lane: 'US', timeframe: '5m' });
  assert.equal(usScalping.stats, null);
});
