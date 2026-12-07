import { describe, it, expect } from 'vitest';
import { formatChartPercent } from './chart-display';

describe('chart-display: formatChartPercent', () => {
  it('양수는 + 부호와 함께 %로 표시', () => {
    expect(formatChartPercent(1.234)).toBe('+1.23%');
  });

  it('음수는 - 부호와 함께 %로 표시', () => {
    expect(formatChartPercent(-5.678)).toBe('-5.68%');
  });

  it('null/undefined/NaN은 - 반환', () => {
    expect(formatChartPercent(null)).toBe('-');
    expect(formatChartPercent(undefined)).toBe('-');
    expect(formatChartPercent(NaN)).toBe('-');
  });
});
