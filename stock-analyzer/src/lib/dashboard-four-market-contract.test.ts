import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

const page = readFileSync(new URL('../pages/home.tsx', import.meta.url), 'utf8');

/**
 * 라운드50 계약: 대시보드는 4개 시장(국내주식/해외주식/코인 현물/코인 선물)의 자산·손익을
 * 시장별로 구분해 보여주고, 데이터가 없을 때 0(정상)으로 표시하지 않는다.
 */
describe('대시보드 4시장 집계 계약', () => {
  it('4개 시장을 모두 참조한다', () => {
    for (const market of ['KR_STOCK', 'US_STOCK', 'CRYPTO_SPOT', 'CRYPTO_FUTURES']) {
      assert.ok(page.includes(market), `home.tsx 에 ${market} 참조가 있어야 한다`);
    }
  });

  it('시장별 집계 결과를 데이터로 만든다', () => {
    assert.ok(/fourMarket|marketBreakdown|byMarket/u.test(page), '시장별 집계 구조(fourMarket/marketBreakdown/byMarket)가 있어야 한다');
  });

  it('결측을 0 으로 표시하지 않는다', () => {
    assert.equal(/value\s*\?\?\s*0/u.test(page), false);
    assert.equal(/pnl\s*\?\?\s*0/u.test(page), false);
  });
});
