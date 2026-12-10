import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareBitgetOrder } from './trade-exchange-adapters.service';

const credentials = { apiKey: 'k', secretKey: 's', passphrase: 'p' } as never;
const base = { exchange: 'bitget', market: 'USDT-FUTURES', symbol: 'XRPUSDT', side: 'buy',
  orderType: 'market', quantity: 7, marginMode: 'isolated', reduceOnly: false,
  signalReasons: [] } as never;

function body(positionMode?: string | null, plan: Record<string, unknown> = {}) {
  const request = prepareBitgetOrder(credentials, { ...(base as object), ...plan } as never, 'c1', undefined, positionMode);
  return JSON.parse(String(request.body));
}

test('hedge_mode 계정에는 open/close tradeSide 가 붙는다', () => {
  assert.equal(body('hedge_mode').tradeSide, 'open');
  assert.equal(body('hedge_mode', { reduceOnly: true, side: 'sell' }).tradeSide, 'close');
});

test('one_way_mode(또는 미확인) 계정에는 tradeSide 를 보내지 않는다', () => {
  assert.equal(body('one_way_mode').tradeSide, undefined);
  assert.equal(body(null).tradeSide, undefined);
  assert.equal(body(undefined).tradeSide, undefined);
});

test('기존 주문 필드는 그대로 유지된다', () => {
  const b = body('hedge_mode');
  assert.equal(b.symbol, 'XRPUSDT');
  assert.equal(b.productType, 'USDT-FUTURES');
  assert.equal(b.size, '7');
  assert.equal(b.side, 'buy');
  assert.equal(b.reduceOnly, 'NO');
  assert.equal(b.clientOid, 'c1');
});
