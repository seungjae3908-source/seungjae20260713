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
