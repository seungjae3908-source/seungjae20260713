import test from 'node:test';
import assert from 'node:assert/strict';
import { bitgetPendingOrderRows } from './trade-execution.service';

test('미체결 주문이 없으면(null) 빈 목록으로 처리한다', () => {
  assert.deepEqual(bitgetPendingOrderRows({ entrustedList: null, endId: null }), []);
});
test('미체결 주문 목록은 그대로 반환한다', () => {
  const rows = bitgetPendingOrderRows({ entrustedList: [{ orderId: '1' }] });
  assert.equal(rows.length, 1);
});
test('형식이 깨진 응답은 여전히 거부한다', () => {
  assert.throws(() => bitgetPendingOrderRows({ entrustedList: 'x' }), /BITGET_INVALID_RESPONSE/u);
  assert.throws(() => bitgetPendingOrderRows(null), /BITGET_INVALID_RESPONSE/u);
});
