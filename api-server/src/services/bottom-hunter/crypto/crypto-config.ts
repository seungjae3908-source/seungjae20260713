/**
 * Bottom Hunter CRYPTO ULTIMATE — 설정(버전 고정).
 *
 * - 대상: Upbit KRW 현물(SPOT) + Bitget USDT 무기한 선물(FUTURES).
 * - TYPE A(바닥 반전형)와 TYPE B(눌림목 돌파형)는 조건식·점수·신호 ID·성과 평가를 독립 관리한다.
 * - 유동성 임계치는 "최초 기준"으로 버전 등록한다. 과거 데이터 검증 없이 임의로 바꾸지 않는다
 *   (변경 시 CRYPTO_PARAMS_VERSION 을 새 버전으로 올리고 변경 사유를 남긴다).
 * - 모의매매 전용: 주문·취소·정정·이체·출금 권한 없음(executionAuthority=NONE).
 */
export const CRYPTO_SPEC_VERSION = 'CRYPTO-ULTIMATE-1.0';
export const CRYPTO_PARAMS_VERSION = 'CU-P0-2026-12-27';
export const CRYPTO_RISK_VERSION = 'CU-RISK-2026-12-27';
export const CRYPTO_PAPER_VERSION = 'CU-PAPER-2026-12-27';

export type CryptoMarket = 'SPOT' | 'FUTURES';
export const CRYPTO_MARKETS: readonly CryptoMarket[] = ['SPOT', 'FUTURES'];
export type CryptoTimeframe = '1D' | '4H' | '60m' | '15m' | '5m';
export const CRYPTO_TIMEFRAMES: readonly CryptoTimeframe[] = ['1D', '4H', '60m', '15m', '5m'];
export const CRYPTO_TF_MS: Record<CryptoTimeframe, number> = {
  '5m': 300_000, '15m': 900_000, '60m': 3_600_000, '4H': 14_400_000, '1D': 86_400_000,
};
export type CryptoStrategyType = 'TYPE_A' | 'TYPE_B';
export const CRYPTO_STRATEGY_TYPES: readonly CryptoStrategyType[] = ['TYPE_A', 'TYPE_B'];
export const CRYPTO_STRATEGY_LABELS: Record<CryptoStrategyType, string> = {
  TYPE_A: 'TYPE A · 바닥 반전형',
  TYPE_B: 'TYPE B · 눌림목 돌파형',
};
export const CRYPTO_STRATEGY_VERSIONS: Record<CryptoStrategyType, string> = {
  TYPE_A: `CU-TYPEA-v1.0-${CRYPTO_PARAMS_VERSION}`,
  TYPE_B: `CU-TYPEB-v1.0-${CRYPTO_PARAMS_VERSION}`,
};

export type Tri = 'T' | 'F' | 'U';

export interface CryptoLiquidityConfig {
  /** 24h 거래대금(quote) 최소 */
  minTurnover24hQuote: number;
  /** 최근 7일 평균 거래대금(quote) 최소 */
  minAvg7dQuote: number;
  /** 7일 일거래대금 변동계수(표준편차/평균) 상한 */
  maxTurnoverCv: number;
  /** 7일 중 거래대금 0인 날 최대 허용 */
  maxZeroTurnoverDays: number;
  /** 호가 스프레드 상한(bps) */
  maxSpreadBps: number;
  /** 상위 호가 깊이(양측 합산 quote) 최소 */
  minDepthQuote: number;
  /** 슬리피지 평가 기준 주문 크기(quote) */
  orderSizeQuote: number;
  /** 기준 주문 크기 예상 슬리피지 상한(bps) */
  maxEstimatedSlippageBps: number;
  /** 상장 후 최소 경과 일수 */
  minListedDays: number;
  /** 24h 고저 변동폭 상한(이상 가격 격리) */
  maxDailyRangeRatio: number;
  /** 데이터 신선도 상한(초) */
  maxSnapshotAgeSec: number;
}

export interface CryptoMarketConfig {
  market: CryptoMarket;
  label: string;
  venue: 'UPBIT' | 'BITGET';
  quoteCurrency: 'KRW' | 'USDT';
  paperCurrency: 'KRW';
  candleSource: string;
  derivativeRequired: boolean;
  liquidity: CryptoLiquidityConfig;
  /** 수집 대상 상한(유동성 사전 필터 후) */
  maxUniverseSymbols: number;
  /** CVD 계산에 필요한 완전 커버리지 flow 봉 최소 개수 */
  minFlowBars: number;
  /** flow 집계 버킷(분) */
  flowBucketMinutes: number;
  /** 수수료(설정 등록값). 실제 계약 takerFeeRate 로 대체되면 그 값을 사용한다. */
  takerFeeRate: number;
  makerFeeRate: number;
  /** taker directional flow 소스 */
  flowSource: 'UPBIT_TICKS' | 'BITGET_FILLS';
}

export const CRYPTO_MARKET_CONFIG: Record<CryptoMarket, CryptoMarketConfig> = {
  SPOT: {
    market: 'SPOT', label: 'Upbit 현물', venue: 'UPBIT', quoteCurrency: 'KRW', paperCurrency: 'KRW',
    candleSource: 'upbit-public-candles', derivativeRequired: false,
    liquidity: {
      minTurnover24hQuote: 3_000_000_000, minAvg7dQuote: 2_000_000_000,
      maxTurnoverCv: 0.75, maxZeroTurnoverDays: 0,
      maxSpreadBps: 25, minDepthQuote: 30_000_000, orderSizeQuote: 20_000, maxEstimatedSlippageBps: 15,
      minListedDays: 7, maxDailyRangeRatio: 1.5, maxSnapshotAgeSec: 180,
    },
    maxUniverseSymbols: 150, minFlowBars: 12, flowBucketMinutes: 5,
    takerFeeRate: 0.0005, makerFeeRate: 0.0005, flowSource: 'UPBIT_TICKS',
  },
  FUTURES: {
    market: 'FUTURES', label: 'Bitget USDT 무기한 선물', venue: 'BITGET', quoteCurrency: 'USDT', paperCurrency: 'KRW',
    candleSource: 'bitget-public-candles', derivativeRequired: true,
    liquidity: {
      minTurnover24hQuote: 10_000_000, minAvg7dQuote: 8_000_000,
      maxTurnoverCv: 0.85, maxZeroTurnoverDays: 0,
      maxSpreadBps: 8, minDepthQuote: 200_000, orderSizeQuote: 20, maxEstimatedSlippageBps: 10,
      minListedDays: 14, maxDailyRangeRatio: 2.0, maxSnapshotAgeSec: 180,
    },
    maxUniverseSymbols: 2000, minFlowBars: 12, flowBucketMinutes: 5,
    takerFeeRate: 0.0006, makerFeeRate: 0.0002, flowSource: 'BITGET_FILLS',
  },
};

export interface CryptoStrategyParams {
  version: string;
  label: string;
  /** 신호 확정 시간봉(확정봉 기준) */
  signalTimeframe: CryptoTimeframe;
  /** 필수조건 가중치 합 0.8, 추가 확인조건 가중치 합 0.2 (총 1.0) */
  weights: Record<string, number>;
  /** 손절·익절 기준(전략별 분리, 버전 관리) */
  exit: {
    version: string;
    /** 무효화 기준: 직전 스윙 저점 − ATR 배수 */
    invalidationAtrMult: number;
    /** 손절 완충: 진입가 대비 최소 손절 폭(%) */
    minStopPct: number;
    /** 손절 상한: 진입가 대비 최대 손절 폭(%) */
    maxStopPct: number;
    /** 목표 수익: R 배수 */
    targetRMultiple: number;
    /** 최대 보유 시간(시간) */
    maxHoldingHours: number;
    /** 추세 유지 실패: EMA20 15m 아래 연속 종가 봉 수 */
    trendFailureBars: number;
  };
  /** 신호 생성에 필요한 추가 확인조건 최소 통과 개수(필수조건은 전부 T 여야 함) */
  minConfirms: number;
  /** 조건별 임계치 */
  thresholds: Record<string, number>;
}

export const CRYPTO_STRATEGY_PARAMS: Record<CryptoStrategyType, CryptoStrategyParams> = {
  TYPE_A: {
    version: CRYPTO_STRATEGY_VERSIONS.TYPE_A,
    label: CRYPTO_STRATEGY_LABELS.TYPE_A,
    signalTimeframe: '15m',
    weights: {
      A1_DECLINE_DECELERATION: 0.08, A2_LOW_NOT_UPDATED: 0.09, A3_LOW_DEFENDED: 0.06,
      A4_SHORT_RESISTANCE_RECOVERED: 0.06, A5_SHORT_TREND_TURN: 0.06,
      A6_SELL_PRESSURE_DECREASING: 0.07, A7_BUY_VOLUME_INCREASING: 0.07,
      A8_CVD_TURN_UP: 0.07, A9_TURNOVER_REINFLOW: 0.06, A10_VWAP_RECOVERY: 0.06,
      A11_BREAKOUT: 0.09, A12_BREAKOUT_TURNOVER_INCREASE: 0.05, A13_POST_BREAKOUT_HOLD: 0.08,
      'A-C1_H1_STRUCTURE_RECOVERY': 0.05, 'A-C2_H4_DOWNTREND_EASING': 0.05,
      'A-C3_ORDERBOOK_BID_DOMINANCE': 0.05, 'A-C4_HIGHER_LOW': 0.05,
    },
    exit: {
      version: `CU-EXIT-TYPEA-v1.0-${CRYPTO_PARAMS_VERSION}`,
      invalidationAtrMult: 0.5, minStopPct: 0.015, maxStopPct: 0.09,
      targetRMultiple: 2.0, maxHoldingHours: 24, trendFailureBars: 6,
    },
    minConfirms: 2,
    thresholds: {
      flowLookbackBars: 6, sellPressureRatio: 0.8, buyVolumeRatio: 1.2,
      turnoverReinflowRatio: 1.5, breakoutTurnoverRatio: 1.3,
      resistanceWindow: 12, minFlowBars: 12, atrPeriod: 14, vwapWindow: 24,
    },
  },
  TYPE_B: {
    version: CRYPTO_STRATEGY_VERSIONS.TYPE_B,
    label: CRYPTO_STRATEGY_LABELS.TYPE_B,
    signalTimeframe: '15m',
    weights: {
      B1_UPTREND_4H: 0.09, B2_UPTREND_1H: 0.09, B3_SUPPORT_HELD: 0.08,
      B4_NORMAL_PULLBACK: 0.07, B5_PULLBACK_VOLUME_DECLINE: 0.07,
      B6_SELL_PRESSURE_WEAK: 0.07, B7_BUY_FLOW_RECOVERY: 0.07, B8_CVD_TURN_UP: 0.07,
      B9_VWAP_RECLAIM: 0.06, B10_BREAKOUT: 0.07, B11_BREAKOUT_TURNOVER_INCREASE: 0.06,
      'B-C1_H4_ABOVE_EMA20': 0.05, 'B-C2_H1_ABOVE_EMA50': 0.05,
      'B-C3_ORDERBOOK_BID_DOMINANCE': 0.05, 'B-C4_HIGHER_LOW': 0.05,
    },
    exit: {
      version: `CU-EXIT-TYPEB-v1.0-${CRYPTO_PARAMS_VERSION}`,
      invalidationAtrMult: 0.5, minStopPct: 0.015, maxStopPct: 0.08,
      targetRMultiple: 2.5, maxHoldingHours: 36, trendFailureBars: 6,
    },
    minConfirms: 2,
    thresholds: {
      flowLookbackBars: 6, sellPressureRatio: 0.8, buyVolumeRatio: 1.2,
      pullbackVolumeRatio: 0.8, retraceMin: 0.2, retraceMax: 0.618,
      pullbackMinBars: 4, pullbackMaxBars: 24,
      breakoutTurnoverRatio: 1.3, resistanceWindow: 12, minFlowBars: 12,
      atrPeriod: 14, vwapWindow: 24,
    },
  },
};

/** 위험 게이트(신호 생성 전 차단 규칙), 버전 고정 */
export const CRYPTO_RISK_GATE = {
  version: CRYPTO_RISK_VERSION,
  spreadWidenMultiplier: 1.5,
  maxPriceExtensionPct: 0.06,
  maxAtrPct: 0.08,
  fundingExtremeRate: 0.001,
  /** FUTURES: 청산가까지 거리가 ATR 의 몇 배 이상이어야 하는지(모의 포지션 안전) */
  minLiquidationDistanceAtr: 3,
} as const;

export interface CryptoPaperConfig {
  version: string;
  leverage: number;
  maxLeverage: number;
  maintenanceMarginRate: number;
  /** 1회 진입 리스크(계좌 자본 대비 손절 시 손실 비율) */
  riskPerTradePct: number;
  /** 1포지션 명목가 상한(자본 대비) */
  maxPositionNotionalPct: number;
  /** 전략별 동시 보유 상한 */
  maxOpenPositionsPerStrategy: number;
  /** 최대 동시 포지션(시장/전략 합산) */
  maxOpenPositionsPerMarket: number;
  /** 종목-전략 중복 포지션 금지 */
  maxPositionsPerSymbolStrategy: number;
  /** 청산 후 같은 종목·전략 재진입 쿨다운(ms) */
  reentryCooldownMs: number;
  /** 기준 주문 크기(quote) — 유동성 필터의 orderSizeQuote 사용 */
  fundingIntervalHours: number;
  /** 진입 슬리피지 상한(bps) — 초과 시 미체결 */
  maxEntrySlippageBps: number;
  /** 부분체결 허용 최소 체결 비율(미만이면 미체결 처리) */
  minFillRatio: number;
}

export const CRYPTO_PAPER_CONFIG: CryptoPaperConfig = {
  version: CRYPTO_PAPER_VERSION,
  leverage: 3, maxLeverage: 5, maintenanceMarginRate: 0.005,
  riskPerTradePct: 0.01, maxPositionNotionalPct: 0.2,
  maxOpenPositionsPerStrategy: 3, maxOpenPositionsPerMarket: 5,
  maxPositionsPerSymbolStrategy: 1, reentryCooldownMs: 60 * 60 * 1000,
  fundingIntervalHours: 8, maxEntrySlippageBps: 30, minFillRatio: 0.2,
};

/**
 * 검증 구간 분리(TRAIN/VALIDATION/OOS/WALK-FORWARD).
 * 아직 구간이 승인·등록되지 않았으므로 모두 null 이다 → 성과는 "전체(UNSEGMENTED)" 로만 표시하고
 * 독립 검증 주장을 하지 않는다. 같은 OOS 를 반복 사용하지 않는다.
 */
export const CRYPTO_PERIOD_SPLITS: Record<'TRAIN' | 'VALIDATION' | 'OOS', { from: string; to: string } | null> = {
  TRAIN: null, VALIDATION: null, OOS: null,
};

export const CRYPTO_LIQUIDITY_CONFIG_VERSION = `${CRYPTO_PARAMS_VERSION}-LIQ`;
