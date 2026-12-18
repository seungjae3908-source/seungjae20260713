/**
 * 총금액 하나만 입력하면 4시장 투입자본과 자동매매 한도를 추천값으로 채운다.
 *
 * 서버 normalizeTradingPolicy 의 허용 범위를 벗어나지 않게 여기서 먼저 맞춘다.
 * - 총금액: 10,000 ~ 10,000,000,000 원
 * - 시장 투입자본: 각 5,000 ~ 총금액 (4시장 비율 국내 40% · 해외 30% · 코인현물 15% · 코인선물 15%)
 * - 1회 주문한도: 총금액의 10%, 5,000 ~ min(500,000, 총금액)
 * - 일일 손실한도 2% · 종목 최대비중 10% · 연속 손실 3회 · 일일 주문 0(기회 기반)
 * - 코인 선물 배율: 허용 최대가 5배 이상이면 5배(안정), 그보다 낮으면 허용 최대값
 */
export type RecommendedMarketKey = 'domestic_stock' | 'us_stock' | 'crypto_spot' | 'crypto_futures';

export type RecommendedAutoTrade = {
  totalCapitalKrw: number;
  maxOrderKrw: number;
  dailyLossLimitPercent: number;
  maxAssetPercent: number;
  maxConsecutiveLosses: number;
  maxOpenPositions: number;
  maxDailyOrders: number;
  bitgetLeverage: number;
  maxAssetClassKrw: Record<RecommendedMarketKey, number>;
  enabledStrategies: string[];
};

/** 4시장 기본 전략 ID — 서버 자동매매 점검(trade-automation)이 시장별로 쓰는 값과 같다. */
export const RECOMMENDED_STRATEGIES: readonly string[] = [
  'KR_PRESSURE_BREAKOUT_V1',
  'US_STOCKS_IN_PLAY_ORB_RETEST_V1',
  'CRYPTO_SPOT_ORDER_FLOW_ML_LONG_V1',
  'CRYPTO_FUTURES_FLOW_TREND_WAVE_V1',
];

/** 시장별 투입자본 비율 — 합계 100%. */
export const RECOMMENDED_MARKET_RATIO: Record<RecommendedMarketKey, number> = {
  domestic_stock: 0.4,
  us_stock: 0.3,
  crypto_spot: 0.15,
  crypto_futures: 0.15,
};

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const roundThousand = (value: number) => Math.max(1000, Math.round(value / 1000) * 1000);

/** 시장별 투입자본 상한 — 서버 enforceMemberTradingPolicy 의 MEMBER_ASSET_CLASS_CAP_KRW 와 같다. */
export const MARKET_CAPITAL_MAX_KRW = 1_000_000;
export const MARKET_CAPITAL_MIN_KRW = 5_000;

export const RECOMMENDED_MARKET_KEYS: readonly RecommendedMarketKey[] = [
  'domestic_stock',
  'us_stock',
  'crypto_spot',
  'crypto_futures',
];

/**
 * 시장 하나에 '총금액'을 입력하면 그 시장 투입자본을 그대로 쓰고,
 * 나머지 시장 투입자본은 저장값을 유지하며, 총자본은 4시장 합계로 다시 계산한다.
 * (서버는 시장 투입자본을 min(총자본, 100만원) 안에서 저장하므로 총자본을 합계로 두어야
 *  입력한 금액이 잘리지 않는다.)
 * 한도(1회 주문·손실·보유종목·배율)는 그 총자본 기준 추천값으로 자동 설정한다.
 */
export function buildMarketCapitalPlan(input: {
  currentClassLimits?: Record<string, unknown> | null;
  capitalKey: RecommendedMarketKey;
  capitalKrw: number;
  maxLeverage: number;
}): RecommendedAutoTrade {
  const entered = clamp(Math.round(input.capitalKrw), MARKET_CAPITAL_MIN_KRW, MARKET_CAPITAL_MAX_KRW);
  const current = input.currentClassLimits ?? {};
  const kept = (key: RecommendedMarketKey) => {
    const value = Number(current[key]);
    return Number.isFinite(value) && value >= MARKET_CAPITAL_MIN_KRW
      ? clamp(Math.round(value), MARKET_CAPITAL_MIN_KRW, MARKET_CAPITAL_MAX_KRW)
      : MARKET_CAPITAL_MIN_KRW;
  };
  const maxAssetClassKrw: Record<RecommendedMarketKey, number> = {
    domestic_stock: kept('domestic_stock'),
    us_stock: kept('us_stock'),
    crypto_spot: kept('crypto_spot'),
    crypto_futures: kept('crypto_futures'),
  };
  maxAssetClassKrw[input.capitalKey] = entered;
  const sum = RECOMMENDED_MARKET_KEYS.reduce((total, key) => total + maxAssetClassKrw[key], 0);
  const totalCapitalKrw = clamp(sum, 10_000, 10_000_000_000);
  const rec = recommendAutoTradeLimits(totalCapitalKrw, input.maxLeverage);
  return { ...rec, totalCapitalKrw, maxAssetClassKrw };
}

export function recommendAutoTradeLimits(totalCapitalKrw: number, maxLeverage: number): RecommendedAutoTrade {
  const total = clamp(Math.round(Number.isFinite(totalCapitalKrw) ? totalCapitalKrw : 10_000), 10_000, 10_000_000_000);
  const marketMin = Math.min(5_000, total);
  const allocation = (ratio: number) => clamp(roundThousand(total * ratio), marketMin, total);
  const maxAssetClassKrw: Record<RecommendedMarketKey, number> = {
    domestic_stock: allocation(RECOMMENDED_MARKET_RATIO.domestic_stock),
    us_stock: allocation(RECOMMENDED_MARKET_RATIO.us_stock),
    crypto_spot: allocation(RECOMMENDED_MARKET_RATIO.crypto_spot),
    crypto_futures: allocation(RECOMMENDED_MARKET_RATIO.crypto_futures),
  };
  const maxOrderKrw = clamp(
    roundThousand(total * 0.10),
    5_000,
    Math.min(500_000, total),
  );
  const maxOpenPositions = total < 500_000 ? 2 : total < 2_000_000 ? 3 : total < 10_000_000 ? 5 : 10;
  const leverageCap = Number.isFinite(maxLeverage) && maxLeverage > 0 ? Math.floor(maxLeverage) : 1;
  const bitgetLeverage = clamp(Math.min(leverageCap, 5), 1, Math.max(1, leverageCap));
  return {
    totalCapitalKrw: total,
    maxOrderKrw,
    dailyLossLimitPercent: 2,
    maxAssetPercent: 10,
    maxConsecutiveLosses: 3,
    maxOpenPositions,
    maxDailyOrders: 0,
    bitgetLeverage,
    maxAssetClassKrw,
    enabledStrategies: [...RECOMMENDED_STRATEGIES],
  };
}
