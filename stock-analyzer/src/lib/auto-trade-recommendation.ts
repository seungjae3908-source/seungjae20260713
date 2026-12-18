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
