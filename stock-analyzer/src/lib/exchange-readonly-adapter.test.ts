import test from 'node:test';
import assert from 'node:assert/strict';

import {
  EXCHANGE_READONLY_CONTRACT,
  FORBIDDEN_TRADING_METHODS,
  assertReadOnlyAdapter,
  wrapReadOnly,
} from './exchange-readonly-adapter.ts';

/** ccxt 전체 클라이언트를 흉내낸 것(주문/출금 권한 포함) — 반드시 거부되어야 한다. */
function fakeFullClient() {
  return {
    id: 'bitget',
    createOrder: async () => ({ id: 'order-1' }),
    cancelOrder: async () => ({}),
    withdraw: async () => ({ id: 'wd-1' }),
    transfer: async () => ({ id: 'tr-1' }),
    setLeverage: async () => ({}),
    fetchMarkets: async () => [{ symbol: 'BTC/USDT' }],
    fetchTicker: async () => ({ last: 100, timestamp: 1 }),
    fetchOHLCV: async () => [[1, 100, 101, 99, 100.5, 10]],
  };
}

function fakeReadOnlyClient() {
  return {
    id: 'bitget',
    fetchMarkets: async () => [{ symbol: 'BTC/USDT' }, { symbol: 'ETH/USDT' }],
    fetchTicker: async () => ({ last: 100.5, timestamp: 1_700_000_000_000 }),
    fetchOHLCV: async () => [
      [1_700_000_000_000, 100, 101, 99, 100.5, 10],
      [1_700_000_060_000, 100.5, 102, 100, 101.5, 12],
      ['bad', null, null, null, null, null], // 잘못된 행은 버려야 한다
    ],
  };
}

test('주문/출금 권한이 있는 ccxt 클라이언트는 어댑터로 거부된다', () => {
  const check = assertReadOnlyAdapter(fakeFullClient());
  assert.equal(check.ok, false);
  if (check.ok) return;
  assert.equal(check.reason, 'TRADING_METHODS_EXPOSED');
  assert.ok(check.offending.includes('createOrder'));
  assert.ok(check.offending.includes('withdraw'));
  assert.ok(check.offending.includes('transfer'));
});

test('읽기 전용 클라이언트는 통과하고, 래핑 결과에는 거래 메서드가 존재하지 않는다', () => {
  const adapter = wrapReadOnly('bitget', fakeReadOnlyClient());
  const check = assertReadOnlyAdapter(adapter);
  assert.equal(check.ok, true, `거부 사유: ${check.ok ? '' : check.reason}`);
  assert.equal(adapter.exchangeId, 'bitget');
  for (const name of FORBIDDEN_TRADING_METHODS) {
    assert.equal((adapter as unknown as Record<string, unknown>)[name], undefined, `${name} 이 노출되면 안 된다`);
  }
  assert.equal(Object.isFrozen(adapter), true, '어댑터는 동결되어 메서드 추가로 우회할 수 없다');
});

test('어댑터는 OHLCV 를 정규화하고 잘못된 행을 제거한다', async () => {
  const adapter = wrapReadOnly('bitget', fakeReadOnlyClient());
  const candles = await adapter.fetchOHLCV('BTC/USDT', '1m', undefined, 3);
  assert.equal(candles.length, 2);
  assert.deepEqual(candles[0], { timestamp: 1_700_000_000_000, open: 100, high: 101, low: 99, close: 100.5, volume: 10 });
});

test('어댑터는 ticker/markets 를 안전한 형태로 돌려준다', async () => {
  const adapter = wrapReadOnly('bitget', fakeReadOnlyClient());
  const ticker = await adapter.fetchTicker('BTC/USDT');
  assert.deepEqual(ticker, { symbol: 'BTC/USDT', last: 100.5, timestamp: 1_700_000_000_000 });
  assert.deepEqual(await adapter.fetchMarkets(), ['BTC/USDT', 'ETH/USDT']);
});

test('조회 메서드가 없으면 껍데기 함수를 만들지 않고 검사에서 거부된다(조용한 통과 금지)', () => {
  const adapter = wrapReadOnly('bitget', {});
  const check = assertReadOnlyAdapter(adapter);
  assert.equal(check.ok, false);
  if (!check.ok) assert.match(check.reason, /READONLY_METHODS_MISSING/u);
  assert.equal((adapter as unknown as Record<string, unknown>).fetchOHLCV, undefined, '없는 기능을 껍데기로 감추면 안 된다');
});

test('계약 문자열이 고정되어 있다', () => {
  assert.equal(EXCHANGE_READONLY_CONTRACT, 'app-exchange-readonly-adapter/v1');
});
