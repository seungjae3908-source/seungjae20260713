import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { displayCount, displayCountUnit, portfolioReturnRate } from './display-count.ts';

describe('0 과 미확인 구분', () => {
  it('알 수 없으면 0 이 아니라 — 를 보여준다', () => {
    assert.equal(displayCount(null), '—');
    assert.equal(displayCount(undefined), '—');
    assert.equal(displayCount(Number.NaN), '—');
  });

  it('실제 0 은 0 으로 보여준다', () => {
    assert.equal(displayCount(0), '0');
    assert.equal(displayCount(7), '7');
  });

  it('원가가 0/미확인이면 수익률은 null(표시 —) 이다', () => {
    assert.equal(portfolioReturnRate(0, 1000), null);
    assert.equal(portfolioReturnRate(null, 1000), null);
    assert.equal(portfolioReturnRate(1000, null), null);
    assert.equal(portfolioReturnRate(-5, 100), null);
  });

  it('원가가 있으면 기존 계산식을 유지한다', () => {
    assert.equal(portfolioReturnRate(1000, 1100), 10);
    assert.equal(portfolioReturnRate(1000, 900), -10);
  });
});

describe('주문 수 표시 — 로딩/실패를 0건으로 표시하지 않는다', () => {
  it('알 수 없으면 0건이 아니라 미확인 이다', () => {
    assert.equal(displayCountUnit(null), '미확인');
    assert.equal(displayCountUnit(undefined), '미확인');
    assert.equal(displayCountUnit(Number.NaN), '미확인');
  });

  it('실제 0 은 0건 으로 표시한다', () => {
    assert.equal(displayCountUnit(0), '0건');
    assert.equal(displayCountUnit(3), '3건');
    assert.equal(displayCountUnit(2, '개'), '2개');
  });
});
