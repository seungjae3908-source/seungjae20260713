import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { displayCountUnit } from './display-count.ts';

const page = readFileSync(new URL('../pages/auto-trading.tsx', import.meta.url), 'utf8');

describe('자동매매 주문 수는 로딩/실패를 0건으로 표시하지 않는다', () => {
  it('시장 활동 값이 없으면 미확인으로 표시한다', () => {
    assert.equal(displayCountUnit(undefined), '미확인');
    assert.equal(displayCountUnit(null), '미확인');
  });

  it('page 가 marketActivity 에 ?? 0 폴백을 다시 넣지 않는다', () => {
    const offenders = [
      'marketActivity?.pendingOrders ?? 0',
      'marketActivity?.recoveryRequiredOrders ?? 0',
      'marketActivity?.todayOrders ?? 0',
      'marketActivity?.todayFilledOrders ?? 0',
    ].filter((needle) => page.includes(needle));
    assert.deepEqual(offenders, [], `0건 폴백이 다시 들어갔다: ${offenders.join(', ')}`);
  });

  it('page 가 displayCountUnit 을 통해 주문 수를 표시한다', () => {
    // 페이지는 Vite 별칭(@/lib)을 쓰므로 별칭·상대경로 모두 허용한다.
    assert.ok(
      /from '(?:@\/lib\/display-count|\.\/display-count)(?:\.ts)?'/u.test(page),
      'display-count import 가 필요하다',
    );
    assert.ok(page.includes('displayCountUnit(marketActivity?.pendingOrders)'));
    assert.ok(page.includes('displayCountUnit(marketActivity?.todayFilledOrders)'));
  });
});
