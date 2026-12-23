import test from 'node:test';
import assert from 'node:assert/strict';
import { cryptoLiveArmDecision, normalizeCryptoLiveArm } from './crypto-live-arm.service';
import type { TradingPlanInput } from './trade-automation.types';

const now = new Date('2026-12-09T09:40:00.000Z');
const arm = (over: Record<string, unknown> = {}) => ({
  armedAt: '2026-12-09T09:39:00.000Z',
  expiresAt: '2026-12-09T21:39:00.000Z',
  markets: ['CRYPTO_SPOT', 'CRYPTO_FUTURES'],
  maximumOrderKrw: 20_000,
  armedBy: 'owner',
  ...over,
});
const plan = (over: Record<string, unknown> = {}) => ({
  exchange: 'bitget', accountMode: 'live', market: 'USDT-FUTURES', symbol: 'XRPUSDT',
  side: 'long', orderType: 'market', quantity: 7, estimatedKrw: 7_500,
  leverage: 3, marginMode: 'isolated', reduceOnly: false, ...over,
} as unknown as TradingPlanInput);

test('owner-armed crypto futures entry is allowed within the cap', () => {
  assert.deepEqual(cryptoLiveArmDecision(plan(), arm(), now), { allowed: true, blockCode: null });
  assert.deepEqual(cryptoLiveArmDecision(plan({ exchange: 'upbit', market: 'KRW', symbol: 'KRW-BTC',
    side: 'buy', leverage: null, marginMode: null, quantity: 0.0001 }), arm(), now),
  { allowed: true, blockCode: null });
});

test('an expired or missing arm never authorises live entries', () => {
  assert.equal(cryptoLiveArmDecision(plan(), null, now).blockCode, 'CRYPTO_LIVE_ARM_NOT_ACTIVE');
  assert.equal(cryptoLiveArmDecision(plan(), arm({ expiresAt: '2026-12-09T09:39:30.000Z' }), now).blockCode,
    'CRYPTO_LIVE_ARM_EXPIRED');
  assert.equal(cryptoLiveArmDecision(plan(), arm({ armedAt: '2026-12-08T00:00:00.000Z' }), now).blockCode,
    'CRYPTO_LIVE_ARM_NOT_ACTIVE');
});

test('stock lanes, paper accounts and exits are never armed', () => {
  assert.equal(cryptoLiveArmDecision(plan({ exchange: 'kiwoom', market: 'KR' }), arm(), now).blockCode,
    'CRYPTO_LIVE_ARM_MARKET_NOT_ALLOWED');
  assert.equal(cryptoLiveArmDecision(plan({ accountMode: 'paper' }), arm(), now).blockCode,
    'CRYPTO_LIVE_ARM_LIVE_ONLY');
  assert.equal(cryptoLiveArmDecision(plan({ reduceOnly: true, side: 'short' }), arm(), now).blockCode,
    'CRYPTO_LIVE_ARM_ENTRY_ONLY');
  assert.equal(cryptoLiveArmDecision(plan(), arm({ markets: ['CRYPTO_SPOT'] }), now).blockCode,
    'CRYPTO_LIVE_ARM_MARKET_NOT_ALLOWED');
});

test('caps and futures shape are enforced', () => {
  assert.equal(cryptoLiveArmDecision(plan({ estimatedKrw: 20_001 }), arm(), now).blockCode,
    'CRYPTO_LIVE_ARM_AMOUNT_EXCEEDS_CAP');
  assert.equal(cryptoLiveArmDecision(plan({ marginMode: 'cross' }), arm(), now).blockCode,
    'CRYPTO_LIVE_ARM_ISOLATED_MARGIN_REQUIRED');
  assert.equal(cryptoLiveArmDecision(plan({ leverage: 11 }), arm(), now).blockCode,
    'CRYPTO_LIVE_ARM_LEVERAGE_INVALID');
  assert.equal(cryptoLiveArmDecision(plan({ leverage: 2.5 }), arm(), now).blockCode,
    'CRYPTO_LIVE_ARM_LEVERAGE_INVALID');
  assert.equal(cryptoLiveArmDecision(plan({ exchange: 'upbit', market: 'KRW', leverage: 3 }), arm(), now)
    .blockCode, 'CRYPTO_LIVE_ARM_SPOT_LEVERAGE_NOT_APPLICABLE');
});

test('a forged record above the hard cap never normalises', () => {
  assert.equal(normalizeCryptoLiveArm(arm({ maximumOrderKrw: 20_001 }), now), null);
  assert.equal(normalizeCryptoLiveArm(arm({ markets: ['KR_STOCK'] }), now), null);
  assert.equal(normalizeCryptoLiveArm(arm({ expiresAt: '2026-12-20T00:00:00.000Z' }), now), null);
  assert.equal(normalizeCryptoLiveArm(arm({ armedBy: '' }), now), null);
  assert.equal(normalizeCryptoLiveArm(arm({ armedAt: '2026-12-09T10:00:00.000Z' }), now), null);
});
