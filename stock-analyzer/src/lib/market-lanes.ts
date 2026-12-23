/**
 * 4시장 정의 — 화면·검색·자동매매 정책의 시장 이름을 한 곳에서 묶는다.
 *
 * 시장을 추가할 때 이 파일만 고치면 탭·검색 필터·정책 키가 같이 움직인다.
 */
import type { AnalysisMarket } from './analysis-selection.tsx';
import { PIXEL } from './pixel-floor.ts';
import type { UnifiedAssetFilter, UnifiedMarketFilter } from './unified-asset-search.ts';

export type MarketLaneId = 'KR' | 'US' | 'SPOT' | 'FUTURES';
export type MarketPolicyKey = 'domestic_stock' | 'us_stock' | 'crypto_spot' | 'crypto_futures';

export type MarketLane = {
  id: MarketLaneId;
  label: string;
  /** 차트 API 시장 */
  market: AnalysisMarket;
  /** 통합 검색 시장 필터 */
  searchMarket: UnifiedMarketFilter;
  /** 통합 검색 자산 필터 */
  assetFilter: UnifiedAssetFilter;
  defaultSymbol: string;
  defaultName: string;
  /** 자동매매 정책의 시장 키 */
  policyKey: MarketPolicyKey;
  accent: string;
};

export const MARKET_LANES: readonly MarketLane[] = Object.freeze([
  {
    id: 'KR',
    label: '국내주식',
    market: 'KR',
    searchMarket: 'KR',
    assetFilter: 'stock',
    defaultSymbol: '005930',
    defaultName: '삼성전자',
    policyKey: 'domestic_stock',
    accent: PIXEL.blue,
  },
  {
    id: 'US',
    label: '미국주식',
    market: 'US',
    searchMarket: 'US',
    assetFilter: 'stock',
    defaultSymbol: 'AAPL',
    defaultName: 'Apple',
    policyKey: 'us_stock',
    accent: PIXEL.purple,
  },
  {
    id: 'SPOT',
    label: '코인현물',
    market: 'UPBIT',
    searchMarket: 'spot',
    assetFilter: 'coin',
    defaultSymbol: 'BTC',
    defaultName: '비트코인',
    policyKey: 'crypto_spot',
    accent: PIXEL.green,
  },
  {
    id: 'FUTURES',
    label: '코인선물',
    market: 'BITGET',
    searchMarket: 'futures',
    assetFilter: 'coin',
    defaultSymbol: 'BTCUSDT',
    defaultName: 'BTCUSDT',
    policyKey: 'crypto_futures',
    accent: PIXEL.gold,
  },
]);

/**
 * 거래 기록의 시장 표기(USDT-FUTURES / KRW / KR / US / CRYPTO_SPOT ...)를
 * 4시장 정책 키로 정규화한다. 서버(trade-journal-dashboard)와 같은 규칙이다.
 */
export function laneKeyOfTradingMarket(value: string | null | undefined): MarketPolicyKey | null {
  const raw = String(value ?? '').trim().toUpperCase();
  if (!raw) return null;
  if (raw.includes('FUTURE') || raw.includes('BITGET') || raw.endsWith('USDT')) return 'crypto_futures';
  if (raw === 'KRW' || raw.includes('UPBIT') || raw.includes('SPOT')) return 'crypto_spot';
  if (raw === 'KR' || raw === 'KRX' || raw.includes('DOMESTIC') || raw.includes('KOSPI') || raw.includes('KOSDAQ')) return 'domestic_stock';
  if (raw === 'US' || raw.includes('NASDAQ') || raw.includes('NYSE') || raw.includes('US_STOCK')) return 'us_stock';
  return null;
}

export function marketLaneById(id: MarketLaneId): MarketLane {
  return MARKET_LANES.find((lane) => lane.id === id) ?? MARKET_LANES[0];
}

export function marketLaneForChartMarket(market: AnalysisMarket): MarketLane {
  return MARKET_LANES.find((lane) => lane.market === market) ?? MARKET_LANES[0];
}
