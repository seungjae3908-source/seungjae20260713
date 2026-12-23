import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isBitgetAutomaticEntryPlan,
  prepareBitgetPlacePositionTpsl,
  type BitgetCredentials,
} from './trade-exchange-adapters.service';

const credentials = { apiKey: 'k', secretKey: 's', passphrase: 'p' } as BitgetCredentials;
const body = (input: Parameters<typeof prepareBitgetPlacePositionTpsl>[1]) => JSON.parse(
  prepareBitgetPlacePositionTpsl(credentials, input).body ?? '{}');

test('hedged-account position TPSL legs are explicit plan orders', () => {
  const sl = prepareBitgetPlacePositionTpsl(credentials, {
    symbol: 'xrpusdt', holdSide: 'long', planType: 'pos_loss',
    triggerPrice: 0.7727, size: 7, clientOid: 'c1SL',
  });
  assert.equal(sl.method, 'POST');
  assert.equal(sl.path, '/api/v2/mix/order/place-tpsl-order');
  assert.equal(sl.query, '');
  assert.deepEqual(body({ symbol: 'xrpusdt', holdSide: 'long', planType: 'pos_loss',
    triggerPrice: 0.7727, size: 7, clientOid: 'c1SL' }), {
    marginCoin: 'USDT',
    productType: 'USDT-FUTURES',
    symbol: 'XRPUSDT',
    planType: 'pos_loss',
    triggerPrice: '0.7727',
    triggerType: 'mark_price',
    holdSide: 'long',
    size: '7',
    clientOid: 'c1SL',
  });
  assert.equal(body({ symbol: 'XRPUSDT', holdSide: 'short', planType: 'pos_profit',
    triggerPrice: 0.8444, size: 7, clientOid: 'c1TP' }).holdSide, 'short');
});

test('only automatic, non-reducing plans carry the native protection path', () => {
  const base = { reduceOnly: false, signalReasons: [] as string[] };
  assert.equal(isBitgetAutomaticEntryPlan({ ...base, executionMode: 'automatic' } as never), true);
  assert.equal(isBitgetAutomaticEntryPlan({ ...base, executionMode: 'manual' } as never), false);
  assert.equal(isBitgetAutomaticEntryPlan({ reduceOnly: true,
    executionMode: 'automatic', signalReasons: [] as string[] } as never), false);
  assert.equal(isBitgetAutomaticEntryPlan({ reduceOnly: false,
    signalReasons: ['CANONICAL_LIVE_AUTO_HANDOFF'] } as never), true);
});
