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
export const MEMBER_ASSET_CLASS_CAP_KRW = 1_000_000;

/**
 * 1회 주문 한도는 '총자금 입력'에서 자동 산정한다(대표 결정 2026-12-13).
 * - 종목당(maxInstrumentKrw): 총자금의 5%, 최소 1만원
 * - 1회 주문(maxOrderKrw): 총자금의 10%, 최대 200만원
 * 자본을 늘리면 한도도 같이 커지고, 줄이면 같이 줄어든다. 절대 상한은 유지한다.
 */
export const MEMBER_ORDER_LIMIT_MAX_KRW = 2_000_000;
export function limitFromCapital(capitalKrw: number, ratio: number, floorKrw: number, ceilingKrw: number) {
  const capital = Number.isFinite(capitalKrw) && capitalKrw > 0 ? capitalKrw : 0;
  return Math.min(ceilingKrw, Math.max(floorKrw, Math.round((capital * ratio) / 1_000) * 1_000));
}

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
    // 시장별 투입자본은 '총자본과 100만원 상한' 안에서 다시 올릴 수 있다.
    // (한 번 낮추면 영구히 못 올리던 동작은 사용자가 설정한 금액이 저장되지 않는 원인이었다.)
    // 상한을 넘는 값은 여전히 capitalCap 으로 잘린다 — 안전 상한 자체는 그대로다.
    maxAssetClassKrw: {
      domestic_stock: noMoreThan(candidateClassLimits.domestic_stock, capitalCap),
      us_stock: noMoreThan(candidateClassLimits.us_stock, capitalCap),
      crypto_spot: noMoreThan(candidateClassLimits.crypto_spot, capitalCap),
      crypto_futures: noMoreThan(candidateClassLimits.crypto_futures, capitalCap),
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
