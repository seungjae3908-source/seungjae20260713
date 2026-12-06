import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { displayCount } from './display-count.ts';

const page = readFileSync(new URL('../pages/signal-scanner.tsx', import.meta.url), 'utf8');

describe('신호 검색기 0건 결과 카드도 미확인을 0으로 단정하지 않는다', () => {
  it('미확인은 —, 실제 0 은 0 이다', () => {
    assert.equal(displayCount(undefined), '—');
    assert.equal(displayCount(0), '0');
  });

  it('품질제외·필터제외에 ?? 0 폴백이 없다', () => {
    assert.equal(page.includes('insufficientDataCount ?? 0'), false);
    assert.equal(page.includes('filteredByStrategyCount ?? 0'), false);
    assert.ok(page.includes('displayCount(data.execution.insufficientDataCount)'));
    assert.ok(page.includes('displayCount(data.execution.filteredByStrategyCount)'));
  });
});
