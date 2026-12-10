import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { formatChartPercent } from './chart-display.ts';

describe('chart-display: formatChartPercent', () => {
  it('양수는 + 부호와 함께 %로 표시', () => {
    assert.equal(formatChartPercent(1.234), '+1.23%');
  });

  it('음수는 - 부호와 함께 %로 표시', () => {
    assert.equal(formatChartPercent(-5.678), '-5.68%');
  });

  it('null/undefined/NaN은 - 반환', () => {
    assert.equal(formatChartPercent(null), '-');
    assert.equal(formatChartPercent(undefined), '-');
    assert.equal(formatChartPercent(NaN), '-');
  });
});
