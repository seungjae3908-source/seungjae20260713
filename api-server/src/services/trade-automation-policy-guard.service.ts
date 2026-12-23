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
/** 2026-12-19 대표 지시: 총 운영금액 — 회원 50만원 상한, 관리자 1만원 단위 제한 없음. */
export const MEMBER_TOTAL_CAPITAL_CAP_KRW = 500_000;
export const ADMIN_TOTAL_CAPITAL_CAP_KRW = 1_000_000_000_000;
export const CAPITAL_STEP_KRW = 10_000;

/** 1만원 단위로 내림(최소 1만원). 입력 금액이 1만원 단위가 아니면 낮은 쪽으로 맞춘다. */
export function roundCapitalStep(value: number): number {
  if (!Number.isFinite(value)) return CAPITAL_STEP_KRW;
  return Math.max(CAPITAL_STEP_KRW, Math.floor(value / CAPITAL_STEP_KRW) * CAPITAL_STEP_KRW);
}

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
  options: { admin?: boolean } = {},
): TradingPolicy {
  const admin = options.admin === true;
  const candidateClassLimits = candidate.maxAssetClassKrw ?? DEFAULT_TRADING_POLICY.maxAssetClassKrw;
  const currentClassLimits = current.maxAssetClassKrw ?? DEFAULT_TRADING_POLICY.maxAssetClassKrw;
  const requestedTotal = Number.isFinite(candidate.totalCapitalKrw)
    ? candidate.totalCapitalKrw : DEFAULT_TRADING_POLICY.totalCapitalKrw;
  // 회원은 총 운영금액 50만원 상한, 관리자는 1만원 단위로 제한 없음.
  const totalCap = admin ? ADMIN_TOTAL_CAPITAL_CAP_KRW : MEMBER_TOTAL_CAPITAL_CAP_KRW;
  const capitalCap = roundCapitalStep(Math.min(requestedTotal, totalCap));
  const stepClass = (value: number) => Math.min(capitalCap, roundCapitalStep(Number.isFinite(value) ? value : capitalCap));
  return {
    ...candidate,
    emergencyStopped: current.emergencyStopped || candidate.emergencyStopped,
    newEntriesStopped: current.newEntriesStopped === true || candidate.newEntriesStopped === true,
    riskOptimizationEnabled: true,
    pilotStage: current.pilotStage,
    totalCapitalKrw: capitalCap,
    maxOrderKrw: Math.min(candidate.maxOrderKrw ?? capitalCap, capitalCap),
    maxInstrumentKrw: Math.min(noMoreThan(
      candidate.maxInstrumentKrw ?? DEFAULT_TRADING_POLICY.maxInstrumentKrw,
      noMoreThan(current.maxInstrumentKrw, DEFAULT_TRADING_POLICY.maxInstrumentKrw),
    ), capitalCap),
    // 시장별 투입자본은 총자본 상한 안에서 1만원 단위로 저장한다.
    maxAssetClassKrw: {
      domestic_stock: stepClass(candidateClassLimits.domestic_stock),
      us_stock: stepClass(candidateClassLimits.us_stock),
      crypto_spot: stepClass(candidateClassLimits.crypto_spot),
      crypto_futures: stepClass(candidateClassLimits.crypto_futures),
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
