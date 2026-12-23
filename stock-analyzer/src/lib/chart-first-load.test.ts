import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { mtfStaggerDelayMs, shouldStartMtfQuery } from './chart-first-load.ts';

describe('chart-first-load', () => {
  it('메인 차트가 아직 로딩 중이면 보조 시간봉을 시작하지 않는다', () => {
    assert.equal(shouldStartMtfQuery({ variant: 'office', symbol: '005930', timeframe: '1H', target: '1m', mainChartSettled: false }), false);
  });

  it('메인 차트 응답이 끝나면(성공/실패 모두) 보조 시간봉을 허용한다', () => {
    assert.equal(shouldStartMtfQuery({ variant: 'office', symbol: '005930', timeframe: '1H', target: '1m', mainChartSettled: true }), true);
  });

  it('현재 보고 있는 시간봉과 트레이딩 탭·빈 심볼은 보조 조회를 하지 않는다', () => {
    assert.equal(shouldStartMtfQuery({ variant: 'office', symbol: '005930', timeframe: '1m', target: '1m', mainChartSettled: true }), false);
    assert.equal(shouldStartMtfQuery({ variant: 'trading', symbol: '005930', timeframe: '1H', target: '1m', mainChartSettled: true }), false);
    assert.equal(shouldStartMtfQuery({ variant: 'office', symbol: '', timeframe: '1H', target: '1m', mainChartSettled: true }), false);
  });

  it('보조 시간봉 간격은 첫 로딩을 막지 않을 만큼 짧고 시간봉마다 다르다', () => {
    assert.equal(mtfStaggerDelayMs('1m'), 150);
    assert.equal(mtfStaggerDelayMs('1D'), 900);
    assert.equal(mtfStaggerDelayMs('unknown'), 0);
  });
});
