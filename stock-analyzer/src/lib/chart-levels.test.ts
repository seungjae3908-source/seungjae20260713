import { describe, it, expect } from 'vitest';
import { computePriceLevels } from './chart-levels';

describe('computePriceLevels', () => {
  it('should return null if no candles are provided', () => {
    expect(computePriceLevels([], { latest: { atr14: 1 } } as any)).toBeNull();
  });

  it('should calculate support and resistance correctly', () => {
    const candles = [
      { isClosed: true, low: 100, high: 110, close: 105 },
      { isClosed: true, low: 90, high: 120, close: 105 },
      { isClosed: false, low: 95, high: 115, close: 105 },
    ] as any[];
    const indicators = { latest: { atr14: 2 } } as any;
    const res = computePriceLevels(candles, indicators);
    expect(res?.support).toBe(100);
    expect(res?.resistance).toBe(110);
  });
});
