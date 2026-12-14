import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { chartPricePrecision, formatChartPercent } from './chart-display.ts';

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

describe('chart-display: chartPricePrecision', () => {
  it('원화는 정수 눈금(소수 0자리)', () => {
    assert.equal(chartPricePrecision('KR', 176_100), 0);
    assert.equal(chartPricePrecision('KR', null), 0);
  });

  it('미국 달러는 2자리, 1달러 미만은 4자리', () => {
    assert.equal(chartPricePrecision('US', 176.1), 2);
    assert.equal(chartPricePrecision('US', 0.9085), 4);
  });

  it('코인은 가격 크기에 따라 2~8자리', () => {
    assert.equal(chartPricePrecision('UPBIT', 46_826.8), 2);
    assert.equal(chartPricePrecision('BITGET', 12.3456), 4);
    assert.equal(chartPricePrecision('UPBIT', 0.5485), 4);
    assert.equal(chartPricePrecision('UPBIT', 0.036549), 6);
    assert.equal(chartPricePrecision('UPBIT', 0.00000123), 8);
  });
});
