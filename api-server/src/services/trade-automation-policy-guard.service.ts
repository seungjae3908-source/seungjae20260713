import { DEFAULT_TRADING_POLICY, type TradingPolicy } from './trade-automation.types';

function noMoreThan(value: number, ceiling: number) {
  return Math.min(value, ceiling);
}

function noLessThan(value: number, floor: number) {
  return Math.max(value, floor);
}

/**
 * 회원이 올릴 수 있는 시장별 투입자본 상한(2026-12 요청).
 * 이전에는 '현재값'이 상한이라 한 번 낮추면 다시 올릴 수 없었다.
 * 이제는 총자본(1회 입력)까지, 최대 100만원까지 올릴 수 있다.
 */
const MEMBER_ASSET_CLASS_CAP_KRW = 1_000_000;

/**
 * Member-facing settings may make a policy stricter, but they cannot weaken the
 * baseline safety contract or advance the measured live-trading pilot stage.
 * Emergency/new-entry stops are sticky and require the dedicated confirmed resume route.
 */
export function enforceMemberTradingPolicy(
  candidate: TradingPolicy,
  current: TradingPolicy,
): TradingPolicy {
  const candidateClassLimits = candidate.maxAssetClassKrw ?? DEFAULT_TRADING_POLICY.maxAssetClassKrw;
  const currentClassLimits = current.maxAssetClassKrw ?? DEFAULT_TRADING_POLICY.maxAssetClassKrw;
  const capitalCap = Math.min(
    Number.isFinite(candidate.totalCapitalKrw) ? candidate.totalCapitalKrw : DEFAULT_TRADING_POLICY.totalCapitalKrw,
    MEMBER_ASSET_CLASS_CAP_KRW,
  );
  return {
    ...candidate,
    emergencyStopped: current.emergencyStopped || candidate.emergencyStopped,
    newEntriesStopped: current.newEntriesStopped === true || candidate.newEntriesStopped === true,
    riskOptimizationEnabled: true,
    pilotStage: current.pilotStage,
    maxInstrumentKrw: noMoreThan(
      candidate.maxInstrumentKrw ?? DEFAULT_TRADING_POLICY.maxInstrumentKrw,
      noMoreThan(current.maxInstrumentKrw, DEFAULT_TRADING_POLICY.maxInstrumentKrw),
    ),
    // 저장은 기존(현재) 한도를 절대 완화할 수 없다: 후보값·현재값·자본상한 중 최솟값.
    maxAssetClassKrw: {
      domestic_stock: noMoreThan(noMoreThan(candidateClassLimits.domestic_stock, currentClassLimits.domestic_stock), capitalCap),
      us_stock: noMoreThan(noMoreThan(candidateClassLimits.us_stock, currentClassLimits.us_stock), capitalCap),
      crypto_spot: noMoreThan(noMoreThan(candidateClassLimits.crypto_spot, currentClassLimits.crypto_spot), capitalCap),
      crypto_futures: noMoreThan(noMoreThan(candidateClassLimits.crypto_futures, currentClassLimits.crypto_futures), capitalCap),
    },
    weeklyLossLimitPercent: noMoreThan(
      candidate.weeklyLossLimitPercent ?? DEFAULT_TRADING_POLICY.weeklyLossLimitPercent,
      noMoreThan(current.weeklyLossLimitPercent, DEFAULT_TRADING_POLICY.weeklyLossLimitPercent),
    ),
    riskPerTradePercent: {
      bitget: noMoreThan(
        candidate.riskPerTradePercent.bitget,
        noMoreThan(current.riskPerTradePercent.bitget, DEFAULT_TRADING_POLICY.riskPerTradePercent.bitget),
      ),
      upbit: noMoreThan(
        candidate.riskPerTradePercent.upbit,
        noMoreThan(current.riskPerTradePercent.upbit, DEFAULT_TRADING_POLICY.riskPerTradePercent.upbit),
      ),
      kiwoom: noMoreThan(
        candidate.riskPerTradePercent.kiwoom,
        noMoreThan(current.riskPerTradePercent.kiwoom, DEFAULT_TRADING_POLICY.riskPerTradePercent.kiwoom),
      ),
      toss: noMoreThan(
        candidate.riskPerTradePercent.toss,
        noMoreThan(current.riskPerTradePercent.toss, DEFAULT_TRADING_POLICY.riskPerTradePercent.toss),
      ),
    },
    totalDailyLossLimitPercent: noMoreThan(
      candidate.totalDailyLossLimitPercent,
      noMoreThan(current.totalDailyLossLimitPercent, DEFAULT_TRADING_POLICY.totalDailyLossLimitPercent),
    ),
    minExpectedValueR: noLessThan(
      candidate.minExpectedValueR,
      noLessThan(current.minExpectedValueR, DEFAULT_TRADING_POLICY.minExpectedValueR),
    ),
    minStrategySampleSize: Math.round(noLessThan(
      candidate.minStrategySampleSize,
      noLessThan(current.minStrategySampleSize, DEFAULT_TRADING_POLICY.minStrategySampleSize),
    )),
    minProfitFactor: noLessThan(
      candidate.minProfitFactor,
      noLessThan(current.minProfitFactor, DEFAULT_TRADING_POLICY.minProfitFactor),
    ),
    maxStrategyDrawdownPercent: noMoreThan(
      candidate.maxStrategyDrawdownPercent,
      noMoreThan(current.maxStrategyDrawdownPercent, DEFAULT_TRADING_POLICY.maxStrategyDrawdownPercent),
    ),
    maxEstimatedSlippagePercent: noMoreThan(
      candidate.maxEstimatedSlippagePercent,
      noMoreThan(current.maxEstimatedSlippagePercent, DEFAULT_TRADING_POLICY.maxEstimatedSlippagePercent),
    ),
    maxAverageSpreadPercent: noMoreThan(
      candidate.maxAverageSpreadPercent,
      noMoreThan(current.maxAverageSpreadPercent, DEFAULT_TRADING_POLICY.maxAverageSpreadPercent),
    ),
    maxCorrelatedExposurePercent: noMoreThan(
      candidate.maxCorrelatedExposurePercent,
      noMoreThan(current.maxCorrelatedExposurePercent, DEFAULT_TRADING_POLICY.maxCorrelatedExposurePercent),
    ),
    maxEconomicsAgeHours: noMoreThan(
      candidate.maxEconomicsAgeHours,
      noMoreThan(current.maxEconomicsAgeHours, DEFAULT_TRADING_POLICY.maxEconomicsAgeHours),
    ),
  };
}

export function resumeMemberTradingPolicy(current: TradingPolicy): TradingPolicy {
  return {
    ...current,
    mode: 'approval',
    automaticEnabled: false,
    emergencyStopped: false,
    newEntriesStopped: false,
    exchangeEnabled: { bitget: false, upbit: false, kiwoom: false, toss: false },
  };
}
