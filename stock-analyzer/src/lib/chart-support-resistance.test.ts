import test from 'node:test';
import assert from 'node:assert/strict';
import type { NormalizedChartCandle } from './chart-candle-normalizer.ts';
import { computeSupportResistance } from './chart-support-resistance.ts';

function candle(index: number, close: number, high: number, low: number): NormalizedChartCandle {
  return {
    time: 1_700_000_000 + index * 3600,
    sourceTime: String(1_700_000_000 + index * 3600),
    open: close,
    high,
    low,
    close,
    volume: 1000,
    isClosed: true,
    closeStateSource: 'provider' as const,
  };
}

/** 90~110 사이를 오가는 실제 캔들 모양(스윙 고점 110, 스윙 저점 90 반복). */
function rangeCandles(cycles = 6): NormalizedChartCandle[] {
  const rows: NormalizedChartCandle[] = [];
  let i = 0;
  for (let cycle = 0; cycle < cycles; cycle += 1) {
    for (let step = 0; step < 5; step += 1) {
      const progress = step / 4;
      const close = 90 + progress * 20;
      rows.push(candle(i++, close, close + 0.5, close - 0.5));
    }
    for (let step = 0; step < 5; step += 1) {
      const progress = step / 4;
      const close = 110 - progress * 20;
      rows.push(candle(i++, close, close + 0.5, close - 0.5));
    }
  }
  // 마지막 종가는 중간(100) 부근으로 둔다.
  rows[rows.length - 1] = candle(i, 100, 100.5, 99.5);
  return rows;
}

test('지지/저항은 실제 스윙 고점·저점에서 계산되고 현재가 위/아래로 분리한다', () => {
  const rows = rangeCandles();
  const result = computeSupportResistance(rows);
  assert.ok(result.supports.length > 0, '지지선이 계산되어야 한다');
  assert.ok(result.resistances.length > 0, '저항선이 계산되어야 한다');
  assert.ok(result.supports.length <= 3 && result.resistances.length <= 3);
  for (const level of result.supports) {
    assert.equal(level.kind, 'support');
    assert.ok(level.price < 100, `지지선은 현재가 아래여야 한다 (${level.price})`);
    assert.ok(level.price >= 89 && level.price <= 92, `지지선은 실제 저점(90 부근)에서 나와야 한다 (${level.price})`);
    assert.ok(level.touches >= 1);
  }
  for (const level of result.resistances) {
    assert.equal(level.kind, 'resistance');
    assert.ok(level.price > 100, `저항선은 현재가 위여야 한다 (${level.price})`);
    assert.ok(level.price >= 108 && level.price <= 111, `저항선은 실제 고점(110 부근)에서 나와야 한다 (${level.price})`);
    assert.ok(level.touches >= 1);
  }
});

test('캔들이 너무 적으면 값을 지어내지 않고 빈 목록을 반환한다', () => {
  const result = computeSupportResistance(rangeCandles(1).slice(0, 5));
  assert.deepEqual(result.supports, []);
  assert.deepEqual(result.resistances, []);
});
