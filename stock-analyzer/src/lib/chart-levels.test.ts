import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { computePriceLevels } from './chart-levels.ts';

describe('computePriceLevels', () => {
  it('should return null if no candles are provided', () => {
    assert.equal(computePriceLevels([], { latest: { atr14: 1 } } as any), null);
  });

  it('should calculate support and resistance correctly', () => {
    const candles = [
      { isClosed: true, low: 100, high: 110, close: 105 },
      { isClosed: true, low: 90, high: 120, close: 105 },
      { isClosed: false, low: 95, high: 115, close: 105 },
    ] as any[];
    const indicators = { latest: { atr14: 2 } } as any;
    const res = computePriceLevels(candles, indicators);
    assert.equal(res?.support, 100);
    assert.equal(res?.resistance, 110);
  });
});

describe('computePriceLevels target reference', () => {
  it('uses the real second resistance instead of forcing an 1.8x risk target', () => {
    const candles = Array.from({ length: 30 }, () => ({
      isClosed: true,
      low: 95,
      high: 100.5,
      close: 100,
    }));
    const res = computePriceLevels(candles as any, { latest: { atr14: 1 } } as any);
    assert.ok(res);
    assert.equal(res.support, 95);
    assert.equal(res.resistance, 100.5);
    assert.equal(res.resistance2, 101.5);
    assert.equal(res.targetReference, 101.5);
    // 이전 구현은 close + risk*1.8 = 109 로 강제로 올려 손익비를 1.8로 고정했다.
    assert.ok(res.targetReference < 100 + (100 - res.support) * 1.8);
  });
});
