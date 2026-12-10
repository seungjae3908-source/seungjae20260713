import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

const page = readFileSync(new URL('../pages/home.tsx', import.meta.url), 'utf8');

/**
 * 홈(대시보드)은 전용 테스트가 없었다(35차 감사). 데이터 미수신을 0/정상으로
 * 표시하지 않는다는 계약만 정적으로 고정한다.
 */
describe('대시보드 홈 표시 계약', () => {
  it('가격 미수신을 0 이나 정상가로 표시하지 않는다', () => {
    assert.ok(page.includes("'가격 미확인'"));
    assert.equal(/btcPrice \?\? 0/.test(page), false);
    assert.equal(/price \?\? 0/.test(page), false);
  });

  it('로딩과 실패를 구분한다', () => {
    assert.ok(page.includes("'확인 중'"));
    assert.ok(page.includes("'확인 필요'"));
    assert.ok(page.includes("'등락 미확인'"));
  });

  it('시장 데이터 오류를 정상 상태로 단정하지 않는다', () => {
    assert.ok(page.includes('market.isError'));
    assert.ok(page.includes("dataState === 'provider_error'"));
    assert.ok(page.includes('marketEvidenceAvailable'));
  });
});
