import assert from 'node:assert/strict';
import test from 'node:test';

import { prepareUpbitOrder } from './trade-exchange-adapters.service';

const credentials = { accessKey: 'test-access-key', secretKey: 'test-secret-key' } as never;

const marketBuyPlan = (over: Record<string, unknown> = {}) => ({
  exchange: 'upbit',
  accountMode: 'live',
  market: 'KRW',
  symbol: 'KRW-BTC',
  side: 'buy',
  orderType: 'market',
  quoteAmount: 6000,
  estimatedKrw: 6000,
  quantity: null,
  limitPrice: null,
  ...over,
}) as never;

function bodyOf(request: { body: string | null }) {
  return JSON.parse(String(request.body)) as Record<string, string>;
}

test('시장가 매수는 승인 금액(quoteAmount) 그대로 KRW 금액으로 나간다', () => {
  const body = bodyOf(prepareUpbitOrder(credentials, marketBuyPlan(), 'client-1'));
  assert.equal(body.ord_type, 'price');
  assert.equal(body.side, 'bid');
  assert.equal(body.price, '6000');
});

test('승인 금액을 넘는 quoteAmount 는 provider 호출 전에 차단한다', () => {
  assert.throws(
    () => prepareUpbitOrder(credentials, marketBuyPlan({ quoteAmount: 169453, estimatedKrw: 6000 }), 'client-2'),
    /UPBIT_MARKET_BUY_AMOUNT_EXCEEDS_APPROVED:169453>6000/u,
  );
});

test('estimatedKrw 가 비어 있으면 승인 금액을 확인할 수 없으므로 차단한다', () => {
  assert.throws(
    () => prepareUpbitOrder(credentials, marketBuyPlan({ estimatedKrw: 0 }), 'client-3'),
    /UPBIT_MARKET_BUY_AMOUNT_EXCEEDS_APPROVED/u,
  );
});

test('시장가 매도는 수량(volume)으로 나가고 금액 가드의 영향을 받지 않는다', () => {
  const body = bodyOf(prepareUpbitOrder(
    credentials,
    marketBuyPlan({ side: 'sell', quantity: 0.00260704, quoteAmount: null, estimatedKrw: 0 }),
    'client-4',
  ));
  assert.equal(body.ord_type, 'market');
  assert.equal(body.side, 'ask');
  assert.equal(body.volume, '0.00260704');
});
