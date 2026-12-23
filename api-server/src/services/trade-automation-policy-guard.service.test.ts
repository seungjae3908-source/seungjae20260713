import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_TRADING_POLICY } from './trade-automation.types';
import { normalizeTradingPolicy } from './trade-automation-risk.service';
import { MEMBER_ASSET_CLASS_CAP_KRW, MEMBER_ORDER_LIMIT_MAX_KRW, enforceMemberTradingPolicy, limitFromCapital } from './trade-automation-policy-guard.service';

function normalized(overrides: Record<string, unknown> = {}) {
  return normalizeTradingPolicy({
    ...DEFAULT_TRADING_POLICY,
    ...overrides,
  } as never);
}

test('회원은 총 운영금액 50만원·1만원 단위 상한을 넘지 못하고, 관리자는 1만원 단위로 제한 없이 저장한다', () => {
  const current = normalized({ maxAssetClassKrw: { domestic_stock: 900_000, us_stock: 900_000, crypto_spot: 900_000, crypto_futures: 900_000 } });
  const candidate = normalized({
    totalCapitalKrw: 10_000_000,
    maxAssetClassKrw: { domestic_stock: 5_000_000, us_stock: 5_000_000, crypto_spot: 5_000_000, crypto_futures: 5_000_000 },
  });
  const member = enforceMemberTradingPolicy(candidate, current);
  assert.equal(member.totalCapitalKrw, 500_000);
  for (const key of ['domestic_stock', 'us_stock', 'crypto_spot', 'crypto_futures'] as const) {
    assert.equal(member.maxAssetClassKrw[key], 500_000);
  }
  const admin = enforceMemberTradingPolicy(candidate, current, { admin: true });
  assert.equal(admin.totalCapitalKrw, 10_000_000);
  for (const key of ['domestic_stock', 'us_stock', 'crypto_spot', 'crypto_futures'] as const) {
    assert.equal(admin.maxAssetClassKrw[key], 5_000_000);
  }
  // 1만원 단위 내림 정렬: 회원은 50만원 상한, 관리자는 입력값을 1만원 단위로 내림.
  const odd = normalized({ totalCapitalKrw: 555_555 });
  assert.equal(enforceMemberTradingPolicy(odd, current).totalCapitalKrw, 500_000);
  assert.equal(enforceMemberTradingPolicy(odd, current, { admin: true }).totalCapitalKrw, 550_000);
  const oddAdmin = normalized({ totalCapitalKrw: 1_234_567 });
  assert.equal(enforceMemberTradingPolicy(oddAdmin, current, { admin: true }).totalCapitalKrw, 1_230_000);
});

test('member policy save never relaxes stricter hidden safety limits', () => {
  const current = normalized({
    maxInstrumentKrw: 400_000,
    maxAssetClassKrw: {
      domestic_stock: 450_000,
      us_stock: 450_000,
      crypto_spot: 300_000,
      crypto_futures: 250_000,
    },
    weeklyLossLimitPercent: 4,
    riskPerTradePercent: { bitget: 0.05, upbit: 0.08, kiwoom: 0.1, toss: 0.1 },
    totalDailyLossLimitPercent: 0.5,
    minExpectedValueR: 0.4,
    minStrategySampleSize: 120,
    minProfitFactor: 1.5,
    maxStrategyDrawdownPercent: 8,
    maxEstimatedSlippagePercent: 0.1,
    maxAverageSpreadPercent: 0.08,
    maxCorrelatedExposurePercent: 25,
    maxEconomicsAgeHours: 8,
  });
  const candidate = normalized();
  const enforced = enforceMemberTradingPolicy(candidate, current);

  assert.equal(enforced.maxInstrumentKrw, 400_000);
  // 시장별 투입자본은 총자본·100만원 상한 안에서 올릴 수 있다(설정값이 저장되도록).
  assert.deepEqual(enforced.maxAssetClassKrw, {
    domestic_stock: 500_000, us_stock: 500_000, crypto_spot: 500_000, crypto_futures: 500_000,
  });
  assert.equal(enforced.weeklyLossLimitPercent, 4);
  assert.deepEqual(enforced.riskPerTradePercent, current.riskPerTradePercent);
  assert.equal(enforced.totalDailyLossLimitPercent, 0.5);
  assert.equal(enforced.minExpectedValueR, 0.4);
  assert.equal(enforced.minStrategySampleSize, 120);
  assert.equal(enforced.minProfitFactor, 1.5);
  assert.equal(enforced.maxStrategyDrawdownPercent, 8);
  assert.equal(enforced.maxEstimatedSlippagePercent, 0.1);
  assert.equal(enforced.maxAverageSpreadPercent, 0.08);
  assert.equal(enforced.maxCorrelatedExposurePercent, 25);
  assert.equal(enforced.maxEconomicsAgeHours, 8);
});

test('member policy save may tighten hidden safety limits further', () => {
  const current = normalized({
    maxInstrumentKrw: 400_000,
    weeklyLossLimitPercent: 4,
    minExpectedValueR: 0.4,
    minStrategySampleSize: 120,
    minProfitFactor: 1.5,
    maxEstimatedSlippagePercent: 0.1,
  });
  const candidate = normalized({
    maxInstrumentKrw: 300_000,
    weeklyLossLimitPercent: 3,
    minExpectedValueR: 0.5,
    minStrategySampleSize: 150,
    minProfitFactor: 1.6,
    maxEstimatedSlippagePercent: 0.08,
  });
  const enforced = enforceMemberTradingPolicy(candidate, current);

  assert.equal(enforced.maxInstrumentKrw, 300_000);
  assert.equal(enforced.weeklyLossLimitPercent, 3);
  assert.equal(enforced.minExpectedValueR, 0.5);
  assert.equal(enforced.minStrategySampleSize, 150);
  assert.equal(enforced.minProfitFactor, 1.6);
  assert.equal(enforced.maxEstimatedSlippagePercent, 0.08);
});

test('총자금에서 산정하는 1회·종목당 한도는 자본에 비례하고 절대 상한을 지킨다', () => {
  // 정책 저장 라우트가 이 함수로 한도를 산정한다(대표 결정 2026-12-13).
  assert.equal(limitFromCapital(1_000_000, 0.05, 10_000, MEMBER_ASSET_CLASS_CAP_KRW), 50_000);
  assert.equal(limitFromCapital(1_000_000, 0.10, 10_000, MEMBER_ORDER_LIMIT_MAX_KRW), 100_000);
  assert.equal(limitFromCapital(4_000_000, 0.05, 10_000, MEMBER_ASSET_CLASS_CAP_KRW), 200_000);
  assert.equal(limitFromCapital(4_000_000, 0.10, 10_000, MEMBER_ORDER_LIMIT_MAX_KRW), 400_000);
  // 자본이 커도 절대 상한을 넘지 않고, 작아도 최소 1만원 아래로 내려가지 않는다.
  assert.equal(limitFromCapital(100_000_000, 0.05, 10_000, MEMBER_ASSET_CLASS_CAP_KRW), 1_000_000);
  assert.equal(limitFromCapital(100_000_000, 0.10, 10_000, MEMBER_ORDER_LIMIT_MAX_KRW), 2_000_000);
  assert.equal(limitFromCapital(1_000, 0.10, 10_000, MEMBER_ORDER_LIMIT_MAX_KRW), 10_000);
});
