import test from 'node:test';
import assert from 'node:assert/strict';
import { bitgetAppliedLeverage } from './trade-execution.service';

test('실제 적용 레버리지를 포지션 응답에서 읽는다', () => {
  assert.equal(bitgetAppliedLeverage({ data: [{ symbol: 'XRPUSDT', leverage: '5' }] }), 5);
  assert.equal(bitgetAppliedLeverage({ data: { leverage: '3' } }), 3);
});
test('레버리지를 확인할 수 없으면 null(차단 판단은 호출부가 fail-closed 로)', () => {
  assert.equal(bitgetAppliedLeverage({ data: [] }), null);
  assert.equal(bitgetAppliedLeverage(null), null);
});
