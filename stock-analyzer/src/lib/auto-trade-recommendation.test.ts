import test from 'node:test';
import assert from 'node:assert/strict';
import {
  RECOMMENDED_STRATEGIES,
  recommendAutoTradeLimits,
} from './auto-trade-recommendation.ts';

test('총금액 100만원 → 4시장 투입자본과 한도 추천값', () => {
  const rec = recommendAutoTradeLimits(1_000_000, 10);
  assert.equal(rec.totalCapitalKrw, 1_000_000);
  assert.deepEqual(rec.maxAssetClassKrw, {
    domestic_stock: 400_000,
    us_stock: 300_000,
    crypto_spot: 150_000,
    crypto_futures: 150_000,
  });
  assert.equal(rec.maxOrderKrw, 100_000);
  assert.equal(rec.dailyLossLimitPercent, 2);
  assert.equal(rec.maxAssetPercent, 10);
  assert.equal(rec.maxConsecutiveLosses, 3);
  assert.equal(rec.maxOpenPositions, 3);
  assert.equal(rec.maxDailyOrders, 0);
  assert.equal(rec.bitgetLeverage, 5);
  assert.deepEqual(rec.enabledStrategies, [...RECOMMENDED_STRATEGIES]);
});

test('작은 총금액도 시장별 최소 5,000원·주문한도 하한을 지킨다', () => {
  const rec = recommendAutoTradeLimits(10_000, 10);
  assert.equal(rec.totalCapitalKrw, 10_000);
  for (const value of Object.values(rec.maxAssetClassKrw)) {
    assert.equal(value, 5_000);
    assert.ok(value <= rec.totalCapitalKrw);
  }
  assert.equal(rec.maxOrderKrw, 5_000);
  assert.equal(rec.maxOpenPositions, 2);
});

test('큰 총금액은 1회 주문한도 상한(50만원)과 동시보유 확대를 따른다', () => {
  const rec = recommendAutoTradeLimits(20_000_000, 10);
  assert.equal(rec.maxOrderKrw, 500_000);
  assert.equal(rec.maxOpenPositions, 10);
  assert.equal(rec.maxAssetClassKrw.domestic_stock, 8_000_000);
  assert.equal(rec.maxAssetClassKrw.crypto_futures, 3_000_000);
});

test('레버리지 추천은 허용 최대값을 넘지 않는다', () => {
  assert.equal(recommendAutoTradeLimits(1_000_000, 3).bitgetLeverage, 3);
  assert.equal(recommendAutoTradeLimits(1_000_000, 50).bitgetLeverage, 5);
  assert.equal(recommendAutoTradeLimits(1_000_000, 1).bitgetLeverage, 1);
});
