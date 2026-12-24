/**
 * PIXEL FLOOR — 트레이딩 탭 본문.
 *
 * 위에서부터: 4시장 선택 → 차트 → 매매내역 대시보드(작동/정지 스위치 포함).
 *
 * 정직 규칙:
 * - 차트는 서버가 준 완료/진행 봉을 그대로 그린다(임시 캔들 생성 없음).
 * - 자동매매 설정은 /api/trade-automation/status 의 실제 정책을 읽고 저장한다.
 * - 서버 상태를 못 읽으면 0 이나 '정상'이 아니라 '확인 불가'로 쓴다.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useQueries, useQuery, type QueryClient } from '@tanstack/react-query';
import type { TradeAutomationStatus } from '@/components/trade-automation-settings';
import { AUTO_RUN_STATE_LABELS, resolveAutoRun } from '@/components/auto-trading-run-control';
import { MacdChart, ObvChart, OiChart, PriceChart, RsiChart, StudyChart, type ChartOverlay, type OiHistoryPoint, type PriceLineSpec, type PriceMarkerSpec } from '@/components/charts';
import { TradingDashboard } from '@/components/pixel/trading-dashboard';
import { PixelButton, PixelChip, PixelPanel, PixelTabs } from '@/components/pixel/ui';
import { authorizedFetch } from '@/lib/auth-fetch';
import { useCryptoLiveQuote, type CryptoLiveMarket } from '@/lib/crypto-live-quote';
import {
  chartDataStatus,
  chartDataStatusLabel,
  chartPricePrecision,
  formatAssetLabel,
  formatChartPercent,
  formatChartPrice,
  latestCandleSourceTimeMs,
  type ChartDataStatus,
} from '@/lib/chart-display';
import { summarizeChartForBoard, type ChartBoardSignal, type ChartBoardSummary } from '@/lib/chart-summary';
import { aggregateTimeframeVerdict, applyChartVerdictCalibration, higherTimeframeVerdict, type ChartCalibrationPayload, type TimeframeKey, type TimeframeRow } from '@/lib/timeframe-verdict';
import {
  DATA_STATUS_TEXT,
  SIGNAL_TEXT,
  analysisAllowed,
  appendFeedLines,
  chartDiffLines,
  contextLine,
  dataStatusLine,
  minuteSnapshotLine,
  type AgentFeedDraft,
  type AgentFeedLine,
} from '@/lib/agent-console-feed';
import { explanationRefreshBucket, explanationSignature, fetchAgentExplanation } from '@/lib/agent-console-ai';
import { bollingerSeries, computeChartIndicators, computeVwapSeries } from '@/lib/chart-indicator-engine';
import { adx as adxPro, atrSeries, cciSeries, donchian, ichimoku, mfiSeries, stochastic, superTrend, williamsR, type ProCandle } from '@/lib/chart-pro-indicators';
import { computeSupportResistance } from '@/lib/chart-support-resistance';
import { buildExpertReads, type ExpertRead } from '@/lib/chart-expert-read';
import {
  directionBiasLabel,
  directionSignalLabel,
  directionSignalTone,
  directionTrendNote,
  directionTrendTone,
  type TradeDirection,
} from '@/lib/chart-direction';
import { buildComprehensiveOpinion } from '@/lib/chart-comprehensive-opinion';
import {
  collectRecentMarketEvidence,
  extractFinancialEvidence,
  extractFuturesFlow,
  extractFuturesPosition,
  extractKrFlow,
  extractSpotOrderbook,
  extractSpotTrading,
  type EvidenceBundle,
  type FinancialEvidence,
  type FlowEvidence,
} from '@/lib/market-evidence';
import { marketSessionState, type MarketSession } from '@/lib/market-session';
import {
  deriveUnifiedSearchOutcome,
  fetchUnifiedAssetSuggestions,
  type UnifiedAssetSuggestion,
} from '@/lib/unified-asset-search';
import { useAuth } from '@/lib/auth';
import { PIXEL, PIXEL_MONO, PIXEL_SANS, clockText, wonText, type FloorLine } from '@/lib/pixel-floor';
import { readStoredSelection, type AnalysisMarket, type AnalysisSelection } from '@/lib/analysis-selection';
import {
  MARKET_LANES,
  laneKeyOfTradingMarket,
  marketLaneForChartMarket,
  type MarketLane,
  type MarketLaneId,
  type MarketPolicyKey,
} from '@/lib/market-lanes';
import { MarketRunControls } from './market-run-controls';
import {
  fetchUnifiedChartData,
  normalizeUnifiedSymbol,
  type UnifiedChartTimeframe,
} from '@/lib/unified-chart-data';
import { chartMarketTimeZone } from '@/lib/chart-candle-normalizer';
import { mtfStaggerDelayMs, shouldStartMtfQuery } from '@/lib/chart-first-load';

type LaneId = MarketLaneId;
type MarketKey = MarketPolicyKey;
type Exchange = 'bitget' | 'upbit' | 'kiwoom' | 'toss';

/**
 * 다중 시간봉 조회를 한꺼번에 쏘지 않는다.
 * 6개 시간봉이 동시에 공급자에 몰리면 4H 처럼 페이지가 많은 봉이 2초 예산을 넘겨
 * 빈 차트(provider: none)가 됐다. 게다가 메인 차트보다 먼저 쏘면 첫 화면이 늦어진다.
 * 메인 차트 응답이 끝난 뒤에만 보조 시간봉을 짧은 간격으로 시작한다.
 */
/** 거미줄 엔진·수동 주문 체결 1행(차트 마커·수동 패널 공용). */
type GridTradeRow = {
  id: string;
  at: string;
  mode: 'paper' | 'live' | 'manual';
  symbol: string;
  side: 'long' | 'short';
  action: 'open' | 'add' | 'close';
  price: number;
  quantity: number;
  marginUsdt?: number;
  leverage: number;
  slot?: number;
  reason: string | null;
  pnlUsdt: number | null;
};

function staggerDelay(timeframe: string): Promise<void> {
  const delay = mtfStaggerDelayMs(timeframe);
  return delay > 0 ? new Promise((resolve) => { window.setTimeout(resolve, delay); }) : Promise.resolve();
}

// 보조 시간봉 요청을 한 번에 하나씩 순서대로 보낸다.
// 실측(12/15): 6개 시간봉이 60초마다 동시에 출발하면 키움 페이지 요청이 겹쳐
// 15m 같은 시간봉이 2.2초 예산을 넘겨 Yahoo 로 떨어졌다. 키움(정규장+시간외)과
// Yahoo(정규장만)는 봉 집합이 달라 지표·신호가 새로고침마다 뒤집힌다.
// 메인 차트는 이 큐와 무관하게 즉시 갱신되고, 보조 격자는 하나씩 채워진다.
let mtfFetchQueue: Promise<unknown> = Promise.resolve();
function serializeMtfFetch<T>(task: () => Promise<T>): Promise<T> {
  const run = mtfFetchQueue.then(task, task);
  mtfFetchQueue = run.then(() => undefined, () => undefined);
  return run;
}
// 일봉·월봉은 30초 주기 장기 봉이라 분·시간봉 큐 뒤에 줄 서면 늦게 표시된다(실측 20초).
// 장기 봉 전용 큐로 분리해 최대 2개 요청만 동시에 나가게 한다(공급자 부하 최소).
let mtfLongFetchQueue: Promise<unknown> = Promise.resolve();
function serializeLongMtfFetch<T>(task: () => Promise<T>): Promise<T> {
  const run = mtfLongFetchQueue.then(task, task);
  mtfLongFetchQueue = run.then(() => undefined, () => undefined);
  return run;
}

type Lane = MarketLane & { symbol: string; name: string };

const LANES: readonly Lane[] = MARKET_LANES.map((lane) => ({
  ...lane,
  symbol: lane.defaultSymbol,
  name: lane.defaultName,
}));

/** 차트 시간봉 길이(초) — 실시간 가격을 지금 만들어지는 마지막 봉에만 반영하는 판단에 쓴다. */
const CHART_TF_SECONDS: Record<string, number> = {
  '1m': 60, '3m': 180, '5m': 300, '15m': 900, '30m': 1_800,
  '1H': 3_600, '4H': 14_400, '1D': 86_400, '1W': 604_800, '1M': 2_592_000,
};

/** 시장별 기본 종목(삼성전자·Apple·비트코인·BTCUSDT). */
function defaultSymbols(): Record<LaneId, { symbol: string; name: string }> {
  return {
    KR: { symbol: laneById('KR').symbol, name: laneById('KR').name },
    US: { symbol: laneById('US').symbol, name: laneById('US').name },
    SPOT: { symbol: laneById('SPOT').symbol, name: laneById('SPOT').name },
    FUTURES: { symbol: laneById('FUTURES').symbol, name: laneById('FUTURES').name },
  };
}

/**
 * 분석은 '완료된 봉'까지만 쓴다.
 * 진행 중인 마지막 봉은 값이 계속 바뀌어 지표가 다시 그려지므로(repaint) 판정이 흔들린다.
 */
function closedCandleList<T extends { isClosed: boolean }>(list: T[]): T[] {
  const closed = list.filter((candle) => candle.isClosed);
  return closed.length >= 2 ? closed : list;
}

/** 시장·종목·시간봉 선택을 브라우저에 남겨 새로고침·탭 이동에도 같은 종목을 유지한다. */
const FLOOR_SELECTION_KEY = 'pixel-floor-selection-v1';

type FloorSelection = {
  laneId: LaneId;
  timeframe: UnifiedChartTimeframe;
  symbols: Record<LaneId, { symbol: string; name: string }>;
};

function loadFloorSelection(): FloorSelection | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(FLOOR_SELECTION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as {
      laneId?: unknown;
      timeframe?: unknown;
      symbols?: Partial<Record<LaneId, { symbol?: unknown; name?: unknown }>>;
    } | null;
    const symbols = defaultSymbols();
    const stored = parsed?.symbols ?? {};
    (Object.keys(symbols) as LaneId[]).forEach((id) => {
      const entry = stored[id];
      let symbol = typeof entry?.symbol === 'string' ? entry.symbol.trim() : '';
      if (!symbol) return;
      if (id === 'FUTURES') {
        // 잘못 저장된 'USDT'만 남은 심볼은 차트가 영구히 비므로 기본 심볼로 복구한다.
        const compact = symbol.toUpperCase().replace(/[^A-Z0-9]/g, '');
        symbol = compact === 'USDT' || compact === 'USDC' || !compact ? symbols[id].symbol : compact;
        // 선물 칸에는 USDT 마진 심볼만 둔다(다른 시장 심볼이 섞여 저장된 경우 기본값 복구).
        if (!/^[A-Z0-9]{2,}USDT$/.test(symbol)) symbol = symbols[id].symbol;
      } else if (id === 'KR') {
        // 국내주식 칸에는 6자리 종목코드만 둔다(코인 심볼이 섞여 저장돼 코인 차트가 뜨던 문제 방지).
        const compact = symbol.toUpperCase().replace(/[^A-Z0-9]/g, '');
        symbol = /^\d{6}$/.test(compact) ? compact : symbols[id].symbol;
      } else if (id === 'SPOT') {
        const compact = symbol.toUpperCase().replace(/^KRW-/, '').replace(/[^A-Z0-9]/g, '');
        symbol = compact && !/USDT$/.test(compact) ? compact : symbols[id].symbol;
      } else if (id === 'US') {
        const compact = symbol.toUpperCase().replace(/[^A-Z.]/g, '');
        symbol = /^[A-Z]{1,5}(\.[A-Z]{1,2})?$/.test(compact) ? compact : symbols[id].symbol;
      }
      const name = typeof entry?.name === 'string' && entry.name.trim() ? entry.name.trim() : symbols[id].name;
      symbols[id] = { symbol, name };
    });
    const laneId: LaneId = parsed?.laneId === 'US' || parsed?.laneId === 'SPOT' || parsed?.laneId === 'FUTURES' ? parsed.laneId : 'KR';
    const timeframe = (CHART_TIMEFRAMES as readonly string[]).includes(String(parsed?.timeframe))
      ? parsed?.timeframe as UnifiedChartTimeframe
      : '1H';
    return { laneId, timeframe, symbols };
  } catch {
    return null;
  }
}

/**
 * 연구실 추천 팝업의 [차트 가기]는 /trading?symbol=...&market=... 로 들어온다.
 * URL 이 있으면 저장된 마지막 선택보다 우선한다(대표가 방금 누른 종목이 열려야 한다).
 */
function loadSelectionFromUrl(): { laneId: LaneId; symbol: string; timeframe?: UnifiedChartTimeframe } | null {
  if (typeof window === 'undefined') return null;
  try {
    const params = new URLSearchParams(window.location.search);
    const symbol = (params.get('symbol') ?? '').trim();
    if (!symbol) return null;
    const market = (params.get('market') ?? '').trim().toLowerCase();
    const laneId: LaneId = market === 'us' || market === 'us_stock' ? 'US'
      : market === 'spot' || market === 'crypto_spot' || market === 'upbit' ? 'SPOT'
        : market === 'futures' || market === 'crypto_futures' || market === 'bitget' ? 'FUTURES'
          : 'KR';
    const rawTimeframe = (params.get('timeframe') ?? '').trim();
    const timeframe = (CHART_TIMEFRAMES as readonly string[]).includes(rawTimeframe)
      ? rawTimeframe as UnifiedChartTimeframe
      : undefined;
    if (laneId === 'FUTURES') {
      const compact = symbol.toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (compact === 'USDT' || compact === 'USDC') {
        return { laneId, symbol: laneById(laneId).symbol, timeframe };
      }
    }
    return { laneId, symbol, timeframe };
  } catch {
    return null;
  }
}

function saveFloorSelection(next: FloorSelection): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(FLOOR_SELECTION_KEY, JSON.stringify(next));
  } catch {
    /* 저장 실패는 무시한다 — 화면은 계속 동작해야 한다. */
  }
}

const POLICY_MARKETS: readonly { key: MarketKey; label: string }[] = [
  { key: 'domestic_stock', label: '국내주식' },
  { key: 'us_stock', label: '미국주식' },
  { key: 'crypto_spot', label: '코인현물' },
  { key: 'crypto_futures', label: '코인선물' },
];

const CHART_TIMEFRAMES: readonly UnifiedChartTimeframe[] = ['1m', '5m', '15m', '30m', '1H', '4H', '1D', '1M'];

// 전체차트 헤더 한 줄에 [닫기/종목] [시간봉] [보조지표]를 나란히 놓는다(차트설정은 팝업).
const CHART_CONTROL_GROUP_STYLE = {
  display: 'flex',
  flexWrap: 'nowrap' as const,
  alignItems: 'center',
  gap: 4,
  flexShrink: 0,
} as const;
const CHART_CONTROL_BUTTON_STYLE = {
  minHeight: 24,
  flexShrink: 0,
  padding: '0 8px',
  textAlign: 'center' as const,
  fontFamily: PIXEL_SANS,
  fontSize: 11,
  cursor: 'pointer' as const,
  overflow: 'hidden' as const,
  whiteSpace: 'nowrap' as const,
};

const TIMEFRAME_LABELS: Record<UnifiedChartTimeframe, string> = {
  '1m': '1분',
  '3m': '3분',
  '5m': '5분',
  '15m': '15분',
  '30m': '30분',
  '1H': '1시간',
  '4H': '4시간',
  '1D': '일봉',
  '1W': '주봉',
  '1M': '월봉',
};

function timeframeTitleLabel(timeframe: UnifiedChartTimeframe): string {
  const label = TIMEFRAME_LABELS[timeframe];
  return label.endsWith('봉') ? label : `${label}봉`;
}

const STATUS_TONE: Record<ChartDataStatus, 'ok' | 'warn' | 'error' | 'idle'> = {
  ok: 'ok',
  delayed: 'warn',
  stale: 'warn',
  insufficient: 'idle',
  unavailable: 'error',
  loading: 'idle',
};

const EMPTY_MARKETS: Record<MarketKey, boolean> = {
  domestic_stock: false,
  us_stock: false,
  crypto_spot: false,
  crypto_futures: false,
};

const SIGNAL_LABEL: Record<ChartBoardSignal, string> = { WATCH: '관찰', HOLD: '유지', EXIT: '이탈' };
const SIGNAL_TONE: Record<ChartBoardSignal, 'ok' | 'warn' | 'idle'> = { WATCH: 'idle', HOLD: 'ok', EXIT: 'warn' };
function exchangesForMarkets(
  marketEnabled: Record<MarketKey, boolean>,
  broker: { domestic_stock: 'kiwoom' | 'toss'; us_stock: 'kiwoom' },
): Record<Exchange, boolean> {
  return {
    bitget: marketEnabled.crypto_futures,
    upbit: marketEnabled.crypto_spot,
    kiwoom: (marketEnabled.domestic_stock && broker.domestic_stock === 'kiwoom')
      || (marketEnabled.us_stock && broker.us_stock === 'kiwoom'),
    toss: marketEnabled.domestic_stock && broker.domestic_stock === 'toss',
  };
}

function laneById(id: LaneId): Lane {
  return LANES.find((lane) => lane.id === id) ?? LANES[0];
}

function volumeText(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—';
  if (value >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(2)}B`;
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}K`;
  return value.toLocaleString('ko-KR', { maximumFractionDigits: 2 });
}

/** 지표 값 표시 — 모르는 값은 0 이 아니라 '—' 로 쓴다. 소수점은 잘라 정수로 보여준다. */
function signedText(value: number | null | undefined, digits = 2): string {
  if (value == null || !Number.isFinite(value)) return '—';
  const abs = Math.abs(value);
  let text: string;
  if (abs >= 1) {
    text = String(Math.round(abs));
  } else if (abs >= 0.01) {
    text = abs.toFixed(digits).replace(/0+$/u, '').replace(/\.$/u, '');
  } else if (abs === 0) {
    text = '0';
  } else {
    // 0.01 미만의 작은 코인 값은 0으로 뭉개지지 않게 유효숫자만 남긴다.
    text = String(Number(abs.toPrecision(2)));
  }
  return value > 0 ? `+${text}` : value < 0 ? `-${text}` : '0';
}

/** 보조지표 소수점 정리 — RSI·고시간봉 점수는 정수, 거래량 배수는 소수 1자리. */
function roundedIndicator(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—';
  return String(Math.round(value));
}

function scoreText(value: number): string {
  const fixed = Math.abs(value).toFixed(1).replace(/\.0$/u, '');
  return `${value >= 0 ? '+' : '-'}${fixed}`;
}

function ratioText(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—';
  return `${Number(value.toFixed(1))}배`;
}

/**
 * 시세 나이 표시 — 화면이 '최신'이라고 우기지 않게 실제 나이를 적는다.
 * 코인(24시간 거래)은 초 단위까지, 주식은 장 마감 뒤 오래된 값이 흔하므로 분 단위로 적는다.
 * 5초 이내면 아무것도 쓰지 않는다(정상 실시간).
 */
export function quoteAgeLabel(stampMs: number | null, intradayAlways: boolean, marketClosed = false): string | null {
  if (stampMs == null || !Number.isFinite(stampMs)) return null;
  const ageSec = Math.max(0, Math.floor((Date.now() - stampMs) / 1000));
  if (ageSec < 5) return null;
  // '지연'은 고장으로 읽힌다. 시세가 실제로 언제 기준인지 나이만 정직하게 적는다.
  if (ageSec < 60) return intradayAlways ? `시세 ${ageSec}초 전` : null;
  const ageMin = Math.floor(ageSec / 60);
  const ageHours = Math.floor(ageMin / 60);
  // 주식은 장 마감(주말 포함) 뒤 값이 오래된 게 정상이다. 장 마감 중이면 종가 기준으로 적는다.
  if (!intradayAlways && (marketClosed || ageHours >= 6)) {
    const ageDays = Math.floor(ageHours / 24);
    if (ageHours < 1) return '장 마감 · 종가';
    return ageDays >= 1 ? `장 마감 · 종가 (${ageDays}일 전)` : `장 마감 · 종가 (${ageHours}시간 전)`;
  }
  if (ageMin < 60) return intradayAlways || ageMin >= 5 ? `시세 ${ageMin}분 전` : null;
  return `시세 ${ageHours}시간 전`;
}

/**
 * 분석실 '내 보유종목' — 계좌에 연결된 실제 보유(읽기 전용)만 보여준다.
 * 값이 없으면 만들지 않고 그 칸을 비운다(평단가 미확인은 미확인으로 표시).
 */
type FloorHolding = {
  id?: string;
  provider?: string;
  market: string;
  symbol: string;
  displayName?: string;
  quantity: number | null;
  averageEntryPrice: number | null;
  ownership?: string;
  /** 포지션 방향(계좌 실보유 기준). 없으면 분석 모드 방향을 쓴다. */
  side?: string | null;
  /** 실제 적용 레버리지(양수). 미확인은 null — 0이나 1로 지어내지 않는다. */
  leverage?: number | null;
  marginMode?: string | null;
};

type HoldingSide = 'long' | 'short';

/** 보유의 실제 포지션 방향. 계좌 side가 있으면 최우선, 없으면 분석 모드 방향(선물만)을 쓴다. */
function holdingSideOf(holding: FloorHolding | null | undefined, fallback: HoldingSide): HoldingSide {
  const raw = String(holding?.side ?? '').trim().toLowerCase();
  if (raw === 'short' || raw === 'sell' || raw === 'sell_short' || raw === 'short_position') return 'short';
  if (raw === 'long' || raw === 'buy' || raw === 'buy_long' || raw === 'long_position') return 'long';
  return fallback;
}

/** 보유 레버리지(양수만 인정). 값이 없으면 null을 돌려주고 적용하지 않는다. */
function holdingLeverageOf(holding: FloorHolding | null | undefined): number | null {
  const raw = holding?.leverage as unknown;
  const value = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
  return Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * 평단 대비 등락률 — 숏은 가격 하락이 이익, 롱은 가격 상승이 이익.
 * 레버리지가 확인되면(>1) 등락률에 곱해 표시하고, 미확인은 원금 기준(×1)으로 계산한다.
 */
function holdingReturnPercent(args: {
  side: HoldingSide;
  averageEntryPrice: number | null | undefined;
  price: number | null | undefined;
  leverage: number | null;
}): { rawPercent: number | null; leveragedPercent: number | null; leverageApplied: boolean } {
  const avg = args.averageEntryPrice;
  const price = args.price;
  if (avg == null || !Number.isFinite(avg) || avg <= 0 || price == null || !Number.isFinite(price) || price <= 0) {
    return { rawPercent: null, leveragedPercent: null, leverageApplied: false };
  }
  const rawPercent = args.side === 'short'
    ? ((avg - price) / avg) * 100
    : ((price - avg) / avg) * 100;
  const leverageApplied = args.leverage != null && args.leverage > 1;
  return {
    rawPercent,
    leveragedPercent: rawPercent * (leverageApplied ? args.leverage! : 1),
    leverageApplied,
  };
}
const FLOOR_HOLDING_PROVIDERS = ['upbit', 'bitget', 'kiwoom', 'toss'] as const;
type SymbolRowLike = { market: string; symbol: string };
function holdingLaneId(row: SymbolRowLike): LaneId {
  // 거래 기록의 시장 표기(USDT-FUTURES / KRW / CRYPTO_FUTURES ...)를 4시장으로 정규화한다.
  // (기존처럼 문자열만 비교하면 USDT-FUTURES 가 KR 로 떨어져 분석실 차트가 잘못된 시장으로 열린다.)
  const key = laneKeyOfTradingMarket(row.market);
  if (key === 'crypto_futures') return 'FUTURES';
  if (key === 'crypto_spot') return 'SPOT';
  if (key === 'us_stock') return 'US';
  if (key === 'domestic_stock') return 'KR';
  const market = row.market.toUpperCase();
  if (market === 'UPBIT' || market === 'CRYPTO_SPOT' || market === 'SPOT') return 'SPOT';
  if (market === 'BITGET' || market === 'CRYPTO_FUTURES' || market === 'FUTURES') return 'FUTURES';
  if (market === 'US' || market === 'US_STOCK') return 'US';
  return 'KR';
}
// 컴포넌트 안의 symbolKey 는 아래에서 선언되므로 여기서는 모듈 함수를 따로 쓴다(TDZ 방지).
function holdingSymbolKey(value: string): string {
  return value.trim().toUpperCase().replace(/^KRW-/, '').replace(/[^A-Z0-9]/g, '');
}
function holdingLaneSymbol(row: SymbolRowLike): string {
  const raw = row.symbol.trim().toUpperCase();
  const lane = holdingLaneId(row);
  if (lane === 'SPOT') return raw.includes('-') ? raw : `KRW-${raw}`;
  if (lane === 'FUTURES') {
    const compact = raw.replace(/[-_/]/g, '');
    return /(USDT|USDC)$/u.test(compact) ? compact : `${compact}USDT`;
  }
  return raw;
}

/**
 * 탭을 열기 전에 저장된 선택(4시장 각 1종목×현재 시간봉)의 차트를 미리 받아 둔다.
 * 연구실에 머무는 동안 백그라운드로 받아, 트레이딩·분석실을 누르면 바로 차트가 뜬다.
 * 실패는 조용히 무시한다(화면에서 다시 요청).
 */
export function prefetchFloorCharts(queryClient: QueryClient): void {
  if (typeof window === 'undefined') return;
  const restored = loadFloorSelection();
  const symbols = restored?.symbols ?? defaultSymbols();
  const timeframe = restored?.timeframe ?? '1H';
  // 대표 지시(2026-12-21): 보는 시장의 차트만 미리 받는다. 4시장을 한꺼번에 받으면
  // 서버가 바쁠 때 선택한 시장(국내주식) 차트가 늦어지고 코인 차트가 먼저 뜬다.
  const laneId: LaneId = restored?.laneId ?? 'KR';
  const lane = laneById(laneId);
  const symbol = symbols[laneId]?.symbol;
  if (!symbol) return;
  void queryClient.prefetchQuery({
    queryKey: ['unified-chart-data', lane.market, symbol, timeframe],
    queryFn: ({ signal }) => fetchUnifiedChartData({ market: lane.market, symbol, timeframe, signal }),
    staleTime: 5_000,
  });
}

/** 트레이딩 탭 차트 아래 한 줄 요약 — 계산된 추세·신호·RSI만으로 문장을 만든다(값이 바뀌면 문장도 바뀐다). */
function tradingBriefLine(timeframeLabel: string, summary: ChartBoardSummary): string {
  const trendWord = summary.trend === '상승' ? '상승' : summary.trend === '하락' ? '하락' : '횡보';
  let tail: string;
  if (summary.trend === '상승') {
    tail = summary.signal === 'HOLD' ? '추세 유지' : summary.signal === 'WATCH' ? '추세 유지 · 확인 대기' : '추세 흔들림 주의';
  } else if (summary.trend === '하락') {
    tail = summary.signal === 'EXIT' ? '추세 지속 · 주의' : summary.signal === 'HOLD' ? '반등 시도' : '반등 확인 필요';
  } else {
    tail = summary.signal === 'WATCH' ? '방향성 없음 · 관망' : summary.signal === 'HOLD' ? '박스권 유지' : '약세 전환 주의';
  }
  const rsi = summary.rsi14 == null ? '' : ` · RSI ${Math.round(summary.rsi14)}`;
  return `${timeframeLabel} 기준 단기 ${trendWord} ${tail}${rsi}`;
}

export function TradingConsole({
  variant = 'trading',
  onOpenAutoTrading,
  middleSlot,
  baseConsoleLines: _baseConsoleLines,
}: {
  variant?: 'trading' | 'office';
  onOpenAutoTrading: () => void;
  /** 사무실 탭에서 차트와 차트 분석 사이에 들어가는 블록(평면도). */
  middleSlot?: ReactNode;
  /** 연구소 탭 서버 상태 줄(리서치·자동매매·리스크·주문). */
  baseConsoleLines?: FloorLine[];
}) {
  // URL(?symbol=&market=) > 마지막으로 보던 선택 > 기본값 순으로 되살린다.
  const [urlSelection] = useState<{ laneId: LaneId; symbol: string; timeframe?: UnifiedChartTimeframe } | null>(() => loadSelectionFromUrl());
  const [restoredSelection] = useState<FloorSelection | null>(() => loadFloorSelection());
  const initialSelection = ((): FloorSelection => {
    const base: FloorSelection = restoredSelection ?? { laneId: 'KR', timeframe: '1H' as UnifiedChartTimeframe, symbols: defaultSymbols() };
    if (!urlSelection) return base;
    return {
      ...base,
      laneId: urlSelection.laneId,
      symbols: { ...base.symbols, [urlSelection.laneId]: { symbol: urlSelection.symbol, name: urlSelection.symbol } },
    };
  })();
  const auth = useAuth();
  /** 코인선물 탭은 관리자에게만 보인다(일반 회원은 국내주식·미국주식·코인현물 3칸으로 꽉 채운다). */
  const visibleLanes = useMemo(
    () => LANES.filter((item) => auth.isAdmin || item.id !== 'FUTURES'),
    [auth.isAdmin],
  );
  const [laneId, setLaneId] = useState<LaneId>(initialSelection.laneId);
  useEffect(() => {
    if (!auth.loading && !auth.isAdmin && laneId === 'FUTURES') setLaneId('KR');
  }, [auth.loading, auth.isAdmin, laneId]);
  const [timeframe, setTimeframe] = useState<UnifiedChartTimeframe>(() => urlSelection?.timeframe ?? restoredSelection?.timeframe ?? '1H');
  // 코인 선물 전용 롱/숏 분석 모드. 다른 시장에서는 항상 롱(기본) 관점으로 본다.
  const [direction, setDirection] = useState<TradeDirection>('long');
  const [symbols, setSymbols] = useState<Record<LaneId, { symbol: string; name: string }>>(initialSelection.symbols);
  const [symbolInput, setSymbolInput] = useState(() => initialSelection.symbols[initialSelection.laneId].symbol);
  const [symbolError, setSymbolError] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchText, setSearchText] = useState('');
  const lane = laneById(laneId);
  const market = lane.market;
  const currentSymbol = symbols[laneId];
  const directionEditable = laneId === 'FUTURES';
  const effectiveDirection: TradeDirection = directionEditable ? direction : 'long';

  // 전체 차트 — 예전 화면으로 이동하지 않고, 이 팝업 안에서 차트만 크게 띄운다.
  const [chartExpanded, setChartExpanded] = useState(false);
  // 차트설정(종목검색·시간봉·보조지표) 팝업 열기/닫기. 차트 영역을 차지하지 않는다.
  const [chartSettingsOpen, setChartSettingsOpen] = useState(false);
  // 팝업의 [분석] 버튼 — 정밀분석 실행 결과 한 줄과 강제 AI 해설 갱신 트리거.
  const [analysisNote, setAnalysisNote] = useState<string | null>(null);
  const [analysisBusy, setAnalysisBusy] = useState(false);
  const [analysisNonce, setAnalysisNonce] = useState(0);
  const forcedAnalysisNonceRef = useRef(0);
  const [viewportHeight, setViewportHeight] = useState(0);
  // 한 화면에 보여줄 봉 수. 0이면 불러온 전체 기간을 맞춤 표시한다.

  useEffect(() => {
    if (!chartExpanded) return;
    const sync = () => setViewportHeight(window.innerHeight);
    sync();
    window.addEventListener('resize', sync);
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setChartExpanded(false);
    };
    window.addEventListener('keydown', onKey);
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      window.removeEventListener('resize', sync);
      window.removeEventListener('keydown', onKey);
      document.body.style.overflow = previousOverflow;
    };
  }, [chartExpanded]);

  // 차트설정 팝업 — ESC·배경 클릭으로 닫고, 열려 있는 동안 배경 스크롤을 잠근다.
  useEffect(() => {
    if (!chartSettingsOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { setChartSettingsOpen(false); setSearchOpen(false); }
    };
    window.addEventListener('keydown', onKey);
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      window.removeEventListener('keydown', onKey);
      document.body.style.overflow = previousOverflow;
    };
  }, [chartSettingsOpen]);

  // 선택이 바뀔 때마다 브라우저에 남긴다 — 시장별 종목이 서로 섞이지 않게.
  useEffect(() => {
    saveFloorSelection({ laneId, timeframe, symbols });
  }, [laneId, timeframe, symbols]);

  useEffect(() => {
    setSymbolInput(symbols[laneId].symbol);
    setSymbolError('');
    setSearchOpen(false);
  }, [laneId, symbols]);

  // 입력이 멈춘 뒤에만 서버 검색을 보낸다(타이핑마다 요청하지 않음).
  useEffect(() => {
    if (!searchOpen) return;
    const next = symbolInput.trim();
    const timer = window.setTimeout(() => setSearchText(next), 250);
    return () => window.clearTimeout(timer);
  }, [symbolInput, searchOpen]);

  const chartQuery = useQuery({
    queryKey: ['unified-chart-data', market, currentSymbol.symbol, timeframe],
    queryFn: ({ signal }) => fetchUnifiedChartData({ market, symbol: currentSymbol.symbol, timeframe, signal }),
    enabled: Boolean(currentSymbol.symbol),
    staleTime: 3_000,
    // 갱신 주기: 분·시간봉 4초, 일봉 30초. 서버 쪽 캔들 캐시(코인 8초 TTL + 90초 SWR,
    // 주식 디스크 캐시 2분)를 그대로 쓰므로 공급자 호출은 늘지 않는다.
    // 화면의 '갱신' 표시는 실제 응답 시각(dataUpdatedAt)을 그대로 쓴다(최신인 척하지 않는다).
    refetchInterval: timeframe === '1D' || timeframe === '1W' || timeframe === '1M' ? 60_000 : 8_000,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
    // 서버 재기동·일시적 연결 끊김·느린 모바일 회선에서도 차트가 사라지지 않게
    // 자동으로 몇 번 더 시도한다(오류 문구를 띄우기 전에 스스로 회복).
    retry: 3,
    retryDelay: (attempt: number) => Math.min(1200 * (attempt + 1), 4000),
  });

  // 차트 학습 보정 — 같은 학습 원장에서 산정한 차트 판정 가중/필터(코인선물 차트에만 적용).
  const chartCalibrationQuery = useQuery({
    queryKey: ['floor-chart-learning-calibration'],
    queryFn: async ({ signal }): Promise<ChartCalibrationPayload> => {
      const response = await authorizedFetch('/api/grid-auto-trade/learning?limit=1', { cache: 'no-store', signal });
      if (!response.ok) return null;
      const data = (await response.json()) as { chartCalibration?: ChartCalibrationPayload } | null;
      return data?.chartCalibration ?? null;
    },
    enabled: market === 'BITGET',
    staleTime: 5 * 60_000,
    refetchInterval: 5 * 60_000,
    refetchIntervalInBackground: false,
    retry: 1,
  });
  const chartCalibration = market === 'BITGET' ? chartCalibrationQuery.data ?? null : null;

  const searchQuery = useQuery({
    queryKey: ['floor-market-search', lane.id, searchText],
    queryFn: ({ signal }) => fetchUnifiedAssetSuggestions({
      q: searchText,
      asset: lane.assetFilter,
      market: lane.searchMarket,
      limit: 20,
      signal,
    }),
    enabled: searchOpen && searchText.length > 0,
    staleTime: 30_000,
    retry: 1,
  });
  const searchResults = searchQuery.data?.results ?? [];
  const searchOutcome = searchQuery.data ? deriveUnifiedSearchOutcome(searchQuery.data) : null;
  const searchStale = searchQuery.data?.stale === true || searchQuery.data?.partial === true;
  const searchEmptyText = `'${searchText}' 와 일치하는 종목이 없습니다.`;

  const statusQuery = useQuery({
    queryKey: ['floor-trade-automation-status'],
    queryFn: async ({ signal }) => {
      const response = await authorizedFetch('/api/trade-automation/status', { cache: 'no-store', signal });
      if (!response.ok) throw new Error('자동매매 상태를 확인할 수 없습니다.');
      const payload = await response.json() as (TradeAutomationStatus & { ok?: boolean; status?: string; error?: string });
      // 서버가 계산 마감 초과(STATUS_DEADLINE_EXCEEDED) 등 껍데기 응답을 돌려주면
      // '작동중' 버튼이 잠깐 '작동'으로 바뀌었다가 되돌아오던 원인이 된다.
      // 직전 정상 상태가 있으면 그대로 유지하고(에러로 처리 → react-query가 이전 데이터 보존), 없을 때만 실패로 알린다.
      if (payload.ok === false || payload.status === 'UNAVAILABLE' || !payload.policy || !payload.autoRun) {
        throw new Error(payload.error ?? 'AUTOMATION_STATUS_UNAVAILABLE');
      }
      return payload as TradeAutomationStatus;
    },
    staleTime: 5_000,
    refetchInterval: 30_000,
    refetchOnWindowFocus: true,
    retry: 1,
    // 일시적 실패에도 마지막 정상 상태를 지운다면 버튼이 '작동'으로 보인다 — 화면에는 유지한다.
    gcTime: 10 * 60_000,
  });

  /**
   * 차트 개인화: 로그인 회원이 자동매매로 "현재 진입(보유) 중"인 종목과
   * 손절가/목표가. 읽기 전용 API만 호출하며, 실패하면 아무 선도 그리지 않는다.
   */
  const activePositionsQuery = useQuery({
    queryKey: ['floor-active-positions'],
    queryFn: async ({ signal }) => {
      const response = await authorizedFetch('/api/trade-automation/active-positions', { cache: 'no-store', signal });
      if (!response.ok) throw new Error('자동 보유 포지션을 확인할 수 없습니다.');
      return await response.json() as {
        items?: Array<{
          planId: string; exchange: string; market: string; symbol: string; side: string;
          quantity: number; entryPrice: number | null; averageEntryPrice?: number | null;
          stopPrice: number | null; openedAt?: string | null;
          targetPrices: number[]; leverage: number | null;
        }>;
      };
    },
    staleTime: 5_000,
    refetchInterval: 30_000,
    refetchOnWindowFocus: true,
    retry: 1,
  });

  /**
   * 거미줄 엔진 상태(거래소 실제 계좌·포지션 포함) — 차트 보유 칩·평단선·자동 전환에 쓴다.
   * 자식 패널(FuturesGridPositions)과 같은 queryKey 로 캐시를 공유한다.
   */
  const gridStatusQuery = useQuery({
    queryKey: ['futures-web-grid', 'status'],
    queryFn: fetchGridStatus,
    staleTime: 3_000,
    refetchInterval: 12_000,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
    retry: false,
  });

  // 트레이딩 탭 전용: 자동매매에 등록된 종목(승인 대기 계획 + 자동 보유)만 보여준다.
  const approvalQueueQuery = useQuery({
    queryKey: ['floor-approval-queue'],
    enabled: variant !== 'office',
    staleTime: 30_000,
    refetchInterval: 60_000,
    refetchOnWindowFocus: true,
    retry: 1,
    queryFn: async () => {
      const response = await authorizedFetch('/api/trade-automation/approval-queue', { cache: 'no-store' });
      if (!response.ok) return { items: [] as Array<{ market?: string; symbol?: string; state?: string }> };
      const body = await response.json() as { items?: Array<{ market?: string; symbol?: string; state?: string }> };
      return { items: Array.isArray(body.items) ? body.items : [] };
    },
  });
  const tradingRuleSymbols = useMemo(() => {
    const map = new Map<string, { market: string; symbol: string }>();
    for (const item of activePositionsQuery.data?.items ?? []) {
      if (!item.symbol || !item.market) continue;
      map.set(`${holdingLaneId({ market: item.market, symbol: item.symbol })}:${holdingSymbolKey(holdingLaneSymbol({ market: item.market, symbol: item.symbol }))}`, { market: item.market, symbol: item.symbol });
    }
    for (const item of approvalQueueQuery.data?.items ?? []) {
      if (!item.symbol || !item.market) continue;
      const state = String(item.state ?? '').toUpperCase();
      if (['EXPIRED', 'INVALIDATED', 'CANCELED', 'CANCELLED', 'REJECTED', 'COMPLETED'].includes(state)) continue;
      map.set(`${holdingLaneId({ market: item.market, symbol: item.symbol })}:${holdingSymbolKey(holdingLaneSymbol({ market: item.market, symbol: item.symbol }))}`, { market: item.market, symbol: item.symbol });
    }
    return [...map.values()];
  }, [activePositionsQuery.data, approvalQueueQuery.data]);
  void tradingRuleSymbols;

  // 분석실 전용: 계좌에 연결된 내 보유종목 전체(평단가 포함, 읽기 전용).
  // 공급자 4곳을 각각 따로 읽는다 — 느린 공급자(비트겟·키움 등)를 기다리느라 빠른 곳
  // 보유까지 늦게 뜨지 않도록, 응답이 오는 공급자부터 바로 칩이 나타난다.
  // 실패한 곳은 조용히 건너뛰고 다른 곳 보유는 그대로 표시한다.
  const holdingsProviderQueries = useQueries({
    queries: FLOOR_HOLDING_PROVIDERS.map((provider) => ({
      queryKey: ['floor-live-holdings', provider] as const,
      enabled: variant === 'office',
      // 물타기 등으로 평단·수량이 바뀌면 30초 안에 종합분석·차트 평단선에 반영한다.
      staleTime: 20_000,
      refetchInterval: 30_000,
      refetchOnWindowFocus: true,
      retry: 1,
      queryFn: async (): Promise<FloorHolding[]> => {
        for (let attempt = 0; attempt < 3; attempt += 1) {
          try {
            const response = await authorizedFetch(
              `/api/trade-automation/holdings?accountMode=live&origin=automatic&provider=${provider}`,
              { cache: 'no-store' },
              // 한 번 시도가 오래 걸리면(공급자 정체) 10초에 끊고 바로 다시 시도한다.
              // 25초를 기다린 뒤 재시도하면 칩 표시가 30초 가까이 늦어진다(실측).
              { timeoutMs: 10_000 },
            );
            if (!response.ok) throw new Error('HOLDINGS_UNAVAILABLE');
            const body = await response.json() as { items?: FloorHolding[] };
            return Array.isArray(body.items) ? body.items : [];
          } catch (error) {
            if (attempt === 2) throw error;
            await new Promise((resolve) => window.setTimeout(resolve, 600 * (attempt + 1)));
          }
        }
        return [];
      },
    })),
  });
  const floorHoldings = variant === 'office'
    ? holdingsProviderQueries.flatMap((result) => result.data ?? [])
    : [];
  const currentHolding = floorHoldings.find((row) => holdingLaneId(row) === laneId
    && holdingSymbolKey(holdingLaneSymbol(row)) === holdingSymbolKey(currentSymbol.symbol)) ?? null;

  // 분석실 전용: 종합분석에 붙일 공시·뉴스(최신 3일)·재무·수급 자료.
  // 주식(KR/US)만 공시·뉴스·재무 제공처가 있고, 코인선물은 공개 롱/숏 수급만 있다.
  const stockTicker = (market === 'KR' || market === 'US')
    ? currentSymbol.symbol.replace(/^KRW-/, '').trim().toUpperCase()
    : '';
  const stockEvidenceEnabled = variant === 'office' && stockTicker.length > 0;
  // 코인은 공시 제공처가 없어 뉴스 검색 + 공개 소셜 피드(Bluesky)로 관련 소식을 받는다.
  const coinEvidenceEnabled = variant === 'office' && (market === 'UPBIT' || market === 'BITGET');
  const stockNewsQuery = useQuery({
    queryKey: ['floor-stock-news', market, stockTicker],
    enabled: stockEvidenceEnabled,
    staleTime: 60_000,
    refetchInterval: 90_000,
    refetchOnWindowFocus: true,
    retry: 1,
    queryFn: async (): Promise<unknown> => {
      const response = await authorizedFetch(`/api/stocks/${encodeURIComponent(stockTicker)}/news`, { cache: 'no-store' });
      if (!response.ok) throw new Error('STOCK_NEWS_UNAVAILABLE');
      return await response.json();
    },
  });
  const stockDisclosuresQuery = useQuery({
    queryKey: ['floor-stock-disclosures', market, stockTicker],
    enabled: stockEvidenceEnabled,
    staleTime: 120_000,
    refetchInterval: 120_000,
    refetchOnWindowFocus: true,
    retry: 1,
    queryFn: async (): Promise<unknown> => {
      const response = await authorizedFetch(`/api/stocks/${encodeURIComponent(stockTicker)}/disclosures`, { cache: 'no-store' });
      if (!response.ok) throw new Error('STOCK_DISCLOSURES_UNAVAILABLE');
      return await response.json();
    },
  });
  const stockFinancialsQuery = useQuery({
    queryKey: ['floor-stock-financials', market, stockTicker],
    enabled: stockEvidenceEnabled,
    staleTime: 10 * 60_000,
    refetchInterval: 10 * 60_000,
    refetchOnWindowFocus: false,
    retry: 1,
    queryFn: async (): Promise<unknown> => {
      const response = await authorizedFetch(`/api/stocks/${encodeURIComponent(stockTicker)}/financials`, { cache: 'no-store' });
      if (!response.ok) throw new Error('STOCK_FINANCIALS_UNAVAILABLE');
      return await response.json();
    },
  });
  const krFlowQuery = useQuery({
    queryKey: ['floor-kr-flow', stockTicker],
    enabled: variant === 'office' && market === 'KR' && stockTicker.length > 0,
    staleTime: 5 * 60_000,
    refetchInterval: 5 * 60_000,
    refetchOnWindowFocus: false,
    retry: 0,
    queryFn: async (): Promise<unknown> => {
      const response = await authorizedFetch(`/api/stocks/${encodeURIComponent(stockTicker)}/market-flow`, { cache: 'no-store' });
      if (!response.ok) throw new Error('KR_FLOW_UNAVAILABLE');
      return await response.json();
    },
  });
  const futuresFlowQuery = useQuery({
    queryKey: ['floor-futures-flow', currentSymbol.symbol],
    enabled: variant === 'office' && market === 'BITGET' && currentSymbol.symbol.length > 0,
    staleTime: 60_000,
    refetchInterval: 60_000,
    refetchOnWindowFocus: true,
    retry: 1,
    queryFn: async (): Promise<unknown> => {
      const response = await authorizedFetch(`/api/crypto/futures/${encodeURIComponent(currentSymbol.symbol)}/flow`, { cache: 'no-store' });
      if (!response.ok) throw new Error('FUTURES_FLOW_UNAVAILABLE');
      return await response.json();
    },
  });
  // 코인선물: OI·펀딩비·베이시스(스냅샷) — 롱·숏 비중(/flow)과 함께 선물 수급으로 보여준다.
  const futuresSnapshotQuery = useQuery({
    queryKey: ['floor-futures-snapshot', currentSymbol.symbol],
    enabled: variant === 'office' && market === 'BITGET' && currentSymbol.symbol.length > 0,
    staleTime: 30_000,
    refetchInterval: 60_000,
    refetchOnWindowFocus: true,
    retry: 1,
    queryFn: async (): Promise<unknown> => {
      const response = await authorizedFetch(`/api/crypto/futures/${encodeURIComponent(currentSymbol.symbol)}/snapshot`, { cache: 'no-store' });
      if (!response.ok) throw new Error('FUTURES_SNAPSHOT_UNAVAILABLE');
      return await response.json();
    },
  });
  // 코인선물: OI 추이 그래프용 이력(2분 간격, 서버가 3일 보관).
  const oiHistoryQuery = useQuery({
    queryKey: ['floor-futures-oi-history', currentSymbol.symbol],
    enabled: market === 'BITGET' && currentSymbol.symbol.length > 0,
    staleTime: 60_000,
    refetchInterval: 120_000,
    refetchOnWindowFocus: true,
    retry: 1,
    queryFn: async (): Promise<{ data?: { points?: OiHistoryPoint[] } } | null> => {
      const response = await authorizedFetch(`/api/crypto/futures/${encodeURIComponent(currentSymbol.symbol)}/oi-history?hours=72`, { cache: 'no-store' });
      if (!response.ok) return null;
      return await response.json() as { data?: { points?: OiHistoryPoint[] } };
    },
  });
  const oiHistoryPoints = useMemo<OiHistoryPoint[]>(() => {
    if (market !== 'BITGET') return [];
    const points = oiHistoryQuery.data?.data?.points;
    return Array.isArray(points) ? points : [];
  }, [market, oiHistoryQuery.data]);
  // 코인현물: 24h 거래대금(티커) + 호가 잔량 비중(오더북) — 현물에 맞는 수급 근거.
  const spotFlowQuery = useQuery({
    queryKey: ['floor-spot-flow', currentSymbol.symbol],
    enabled: variant === 'office' && market === 'UPBIT' && currentSymbol.symbol.length > 0,
    staleTime: 30_000,
    refetchInterval: 60_000,
    refetchOnWindowFocus: true,
    retry: 1,
    queryFn: async (): Promise<{ tickers: unknown; orderbook: unknown }> => {
      const symbol = currentSymbol.symbol.trim().toUpperCase();
      const spotMarket = symbol.startsWith('KRW-') ? symbol : `KRW-${symbol}`;
      const [tickersResponse, orderbookResponse] = await Promise.all([
        authorizedFetch(`/api/crypto/spot/tickers?markets=${encodeURIComponent(spotMarket)}`, { cache: 'no-store' }),
        authorizedFetch(`/api/crypto/spot/orderbook?symbol=${encodeURIComponent(symbol.replace(/^KRW-/, ''))}`, { cache: 'no-store' }),
      ]);
      const tickers = tickersResponse.ok ? await tickersResponse.json() : null;
      const orderbook = orderbookResponse.ok ? await orderbookResponse.json() : null;
      if (!tickers && !orderbook) throw new Error('SPOT_FLOW_UNAVAILABLE');
      return { tickers, orderbook };
    },
  });
  const cryptoNewsQuery = useQuery({
    queryKey: ['floor-crypto-news', market, currentSymbol.symbol],
    enabled: coinEvidenceEnabled && currentSymbol.symbol.length > 0,
    staleTime: 60_000,
    refetchInterval: 90_000,
    refetchOnWindowFocus: true,
    retry: 1,
    queryFn: async (): Promise<unknown> => {
      const response = await authorizedFetch(`/api/crypto/${encodeURIComponent(currentSymbol.symbol)}/news`, { cache: 'no-store' });
      if (!response.ok) throw new Error('CRYPTO_NEWS_UNAVAILABLE');
      return await response.json();
    },
  });
  const recentEvidence = useMemo<EvidenceBundle>(() => {
    if (market === 'UPBIT' || market === 'BITGET') {
      const payload = cryptoNewsQuery.data as { items?: unknown } | undefined;
      return collectRecentMarketEvidence({
        news: payload?.items,
        nowMs: Date.now(),
        maxPerKind: 6,
      });
    }
    const newsPayload = stockNewsQuery.data as { items?: unknown; news?: unknown } | undefined;
    const disclosurePayload = stockDisclosuresQuery.data as { items?: unknown; disclosures?: unknown } | undefined;
    return collectRecentMarketEvidence({
      news: newsPayload?.items ?? newsPayload?.news,
      disclosures: disclosurePayload?.items ?? disclosurePayload?.disclosures,
      nowMs: Date.now(),
      market: market === 'US' ? 'US' : 'KR',
    });
  }, [stockNewsQuery.data, stockDisclosuresQuery.data, cryptoNewsQuery.data, market]);
  const financialEvidence = useMemo<FinancialEvidence | null>(
    () => (stockEvidenceEnabled ? extractFinancialEvidence(stockFinancialsQuery.data, Date.now()) : null),
    [stockEvidenceEnabled, stockFinancialsQuery.data],
  );
  const flowEvidence = useMemo<FlowEvidence[] | null>(() => {
    let flows: Array<FlowEvidence | null> = [];
    if (market === 'BITGET') {
      flows = [extractFuturesPosition(futuresSnapshotQuery.data), extractFuturesFlow(futuresFlowQuery.data)];
    } else if (market === 'UPBIT') {
      flows = [
        extractSpotTrading(spotFlowQuery.data?.tickers),
        extractSpotOrderbook(spotFlowQuery.data?.orderbook),
      ];
    } else if (market === 'KR') {
      flows = [extractKrFlow(krFlowQuery.data)];
    }
    const present = flows.filter((flow): flow is FlowEvidence => flow != null);
    return present.length ? present : null;
  }, [market, futuresSnapshotQuery.data, futuresFlowQuery.data, spotFlowQuery.data, krFlowQuery.data]);

  /**
   * 실시간 현재가 — 봉 마감과 무관하게 3초마다 새로 받는다(4시장 모두).
   * 차트(봉)는 확정봉 기준이라 늦을 수 있어, '지금 얼마인지'는 시세 API로 따로 보여준다.
   * 값이 오래됐으면(장 마감·공급자 지연) 나이를 그대로 적는다(최신인 척하지 않는다).
   */
  const quoteQuery = useQuery({
    queryKey: ['floor-live-quote', market, currentSymbol.symbol],
    enabled: Boolean(currentSymbol.symbol),
    staleTime: 5_000,
    // 서버 부하를 줄이려 갱신 주기를 8초로 둔다(시세 1종목, 서버 캐시와 함께).
    refetchInterval: 8_000,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
    retry: 1,
    queryFn: async ({ signal }): Promise<{ price: number | null; changePercent: number | null; updatedAt: string | null; ageLabel: string | null } | null> => {
      const symbol = currentSymbol.symbol.trim().toUpperCase();
      if (!symbol) return null;
      // 시장마다 시세 공급자가 다르다: 주식=/api/quotes, 코인현물=업비트, 코인선물=비트겟.
      if (market === 'UPBIT') {
        const upbitMarket = symbol.startsWith('KRW-') ? symbol : `KRW-${symbol}`;
        const response = await authorizedFetch(`/api/crypto/spot/tickers?markets=${encodeURIComponent(upbitMarket)}`, { cache: 'no-store', signal });
        if (!response.ok) return null;
        const body = await response.json() as { tickers?: Array<Record<string, unknown>> };
        const row = (body.tickers ?? []).find((item) => String(item.market ?? '').toUpperCase() === upbitMarket.toUpperCase()) ?? null;
        if (!row) return null;
        const price = typeof row.price === 'number' ? row.price : null;
        const changePercent = typeof row.changePercent === 'number' ? row.changePercent : null;
        const stamp = typeof row.timestamp === 'number' ? row.timestamp : null;
        return { price, changePercent, updatedAt: stamp ? new Date(stamp).toISOString() : null, ageLabel: quoteAgeLabel(stamp, true) };
      }
      if (market === 'BITGET') {
        const response = await authorizedFetch(`/api/crypto/futures/tickers?symbol=${encodeURIComponent(symbol)}`, { cache: 'no-store', signal });
        if (!response.ok) return null;
        const body = await response.json() as { tickers?: Array<Record<string, unknown>> };
        // 응답에 다른 심볼이 섞여 오면(비트겟 과거 오류: FIGHTUSDT → BTCUSDT) 현재 종목만 쓴다.
        const row = (body.tickers ?? []).find((item) => String(item.symbol ?? '').toUpperCase() === symbol) ?? null;
        if (!row) return null;
        const price = typeof row.price === 'number' ? row.price : null;
        const changePercent = typeof row.changePercent === 'number'
          ? row.changePercent
          : (typeof row.changePercent24h === 'number' ? row.changePercent24h : null);
        const stamp = typeof row.timestamp === 'number' ? row.timestamp : null;
        return { price, changePercent, updatedAt: stamp ? new Date(stamp).toISOString() : null, ageLabel: quoteAgeLabel(stamp, true) };
      }
      const ticker = symbol.replace(/^KRW-/, '').trim();
      if (!ticker) return null;
      const response = await authorizedFetch(`/api/quotes?tickers=${encodeURIComponent(ticker)}`, { cache: 'no-store', signal });
      if (!response.ok) return null;
      const body = await response.json() as { quotes?: Array<Record<string, unknown>> };
      const row = (body.quotes ?? [])[0];
      if (!row) return null;
      const price = typeof row.price === 'number' ? row.price : null;
      const changePercent = typeof row.changePercent === 'number' ? row.changePercent : null;
      const updatedAt = typeof row.updatedAt === 'string' ? row.updatedAt : null;
      const stamp = updatedAt ? new Date(updatedAt).getTime() : null;
      return { price, changePercent, updatedAt, ageLabel: quoteAgeLabel(Number.isFinite(stamp) ? stamp : null, false, marketSessionState(market).open === false) };
    },
  });
  // 코인현물·선물은 거래소 공개 웹소켓 시세를 함께 받는다 — 가격은 0.25초 단위로 갱신되고,
  // 웹소켓 값이 없으면(주식·연결 전·끊김) 기존 REST 시세를 그대로 쓴다.
  const liveMarket: CryptoLiveMarket | null = market === 'UPBIT' ? 'UPBIT' : market === 'BITGET' ? 'BITGET' : null;
  const liveStream = useCryptoLiveQuote(liveMarket, currentSymbol.symbol);
  const restQuote = quoteQuery.data ?? null;
  const liveQuote = liveStream
    ? {
      price: liveStream.price,
      changePercent: liveStream.changePercent ?? restQuote?.changePercent ?? null,
      updatedAt: new Date(liveStream.at).toISOString(),
      ageLabel: '실시간',
    }
    : restQuote;

  const status = statusQuery.data ?? null;
  const policy = status?.policy ?? null;
  const autoRun = resolveAutoRun(status);
  const runState = autoRun?.state ?? null;
  const running = autoRun?.running === true;
  // 4시장은 각자 작동/종료한다. 이 탭의 상태만 본다(다른 시장 상태를 섞지 않는다).
  const laneRunning = autoRun?.markets?.[lane.policyKey]?.enabled === true
    && status?.policy?.automaticEnabled === true
    && !(status?.policy?.emergencyStopped || status?.policy?.newEntriesStopped);

  // 차트 상단 개인화: 현재 로그인 회원의 자동 진입 포지션(거래소 실보유 포함)을 사용한다.
  const activePositions = activePositionsQuery.data?.items ?? [];
  const symbolKey = (value: string) => value.trim().toUpperCase().replace(/^KRW-/, '').replace(/[^A-Z0-9]/g, '');
  const gridStatus = gridStatusQuery.data ?? null;
  // 대시보드 상단 '미실현 손익' 칸 — 거미줄 엔진 실거래 요약값(없으면 null → '—', 0으로 지어내지 않는다).
  const gridUnrealizedUsdt = gridStatus?.modes?.live?.summary?.unrealizedPnlUsdt ?? null;
  const gridFxRate = gridStatus?.config?.fxRate ?? null;
  const gridUnrealizedPnl = {
    usdt: gridUnrealizedUsdt,
    krw: gridUnrealizedUsdt != null && gridFxRate != null && Number.isFinite(gridFxRate) && gridFxRate > 0
      ? gridUnrealizedUsdt * gridFxRate : null,
  };
  /**
   * 차트 보유 목록 = 거래소 실제 보유(거미줄 엔진이 연 자동 포지션, 실평단·실레버리지) + 자동매매 계획 보유.
   * 보유 칩 순서는 진입 시각(openedAt) 오름차순으로 정렬한다.
   */
  const chartActivePositions = useMemo(() => {
    const rows: Array<{
      planId: string; market: string; symbol: string; side: string; quantity: number | null;
      entryPrice: number | null; averageEntryPrice: number | null; stopPrice: number | null;
      targetPrices: number[]; leverage: number | null; openedAt: string | null;
    }> = [];
    const gridLocal = gridStatus?.modes?.live?.positions ?? [];
    const localBySymbol = new Map(gridLocal.map((row) => [row.symbol.toUpperCase(), row]));
    // 거미줄 로컬 포지션에는 손절·목표가가 저장되지 않으므로, 자동매매 계획(active-positions)의
    // 손절·목표가를 같은 종목에 합쳐 TP/SP 선이 실제로 그려지게 한다.
    const planBySymbol = new Map(
      activePositions
        .filter((item) => holdingLaneId({ market: item.market, symbol: item.symbol }) === 'FUTURES')
        .map((item) => [symbolKey(item.symbol), item]),
    );
    const exchange = gridStatus?.liveExchange;
    if (exchange && exchange.ok) {
      for (const row of exchange.positions) {
        const sym = row.symbol.toUpperCase();
        const local = localBySymbol.get(sym);
        // 엔진이 기록한 자동 보유만 표시한다(수동·외부 포지션 제외).
        if (!local) continue;
        const plan = planBySymbol.get(symbolKey(sym));
        const planTargets = plan?.targetPrices ?? [];
        rows.push({
          planId: `grid:${sym}:${row.side}`, market: 'USDT-FUTURES', symbol: sym, side: row.side,
          quantity: row.quantity, entryPrice: row.averageEntryPrice, averageEntryPrice: row.averageEntryPrice,
          stopPrice: local.stopLossPrice ?? plan?.stopPrice ?? null,
          targetPrices: local.takeProfitPrice != null ? [local.takeProfitPrice] : planTargets,
          leverage: row.leverage, openedAt: row.openedAt ?? local.openedAt ?? null,
        });
      }
    } else {
      for (const local of gridLocal) {
        const sym = local.symbol.toUpperCase();
        const plan = planBySymbol.get(symbolKey(sym));
        rows.push({
          planId: `grid:${local.id}`, market: 'USDT-FUTURES', symbol: sym, side: local.side,
          quantity: local.quantity, entryPrice: local.averageEntryPrice, averageEntryPrice: local.averageEntryPrice,
          stopPrice: local.stopLossPrice ?? plan?.stopPrice ?? null,
          targetPrices: local.takeProfitPrice != null ? [local.takeProfitPrice] : (plan?.targetPrices ?? []),
          leverage: local.leverage, openedAt: local.openedAt ?? null,
        });
      }
    }
    for (const item of activePositions) {
      const laneOfItem = holdingLaneId({ market: item.market, symbol: item.symbol });
      const dup = rows.some((row) => holdingSymbolKey(row.symbol) === holdingSymbolKey(item.symbol)
        && holdingLaneId({ market: row.market, symbol: row.symbol }) === laneOfItem);
      if (dup) continue;
      rows.push({
        planId: item.planId, market: item.market, symbol: item.symbol, side: item.side,
        quantity: item.quantity, entryPrice: item.entryPrice,
        averageEntryPrice: item.averageEntryPrice ?? item.entryPrice,
        stopPrice: item.stopPrice, targetPrices: item.targetPrices ?? [],
        leverage: item.leverage, openedAt: item.openedAt ?? null,
      });
    }
    return rows;
  }, [activePositions, gridStatus]);
  const chartPosition = useMemo(() => {
    const wanted = symbolKey(currentSymbol.symbol);
    if (!wanted) return null;
    return chartActivePositions.find((item) => symbolKey(item.symbol) === wanted)
      ?? chartActivePositions.find((item) => {
        const held = symbolKey(item.symbol);
        return held.length >= 3 && wanted.length >= 3 && (held.startsWith(wanted) || wanted.startsWith(held));
      })
      ?? null;
  }, [chartActivePositions, currentSymbol.symbol]);
  /**
   * 트레이딩 탭 차트 위 보유종목 칩 목록 — 진입 시각(openedAt) 오름차순으로 순서대로 표시한다.
   * (거미줄 엔진 실보유 + 자동매매 계획 보유, 해당 시장만.)
   */
  const chartHeldRows = useMemo(() => {
    const rows = laneId === 'FUTURES'
      ? chartActivePositions
      : activePositions
        .filter((item) => holdingLaneId({ market: item.market, symbol: item.symbol }) === laneId)
        .map((item) => ({
          planId: item.planId, symbol: item.symbol, side: item.side,
          stopPrice: item.stopPrice ?? null, targetPrices: item.targetPrices ?? [],
          openedAt: item.openedAt ?? null,
        }));
    return [...rows].sort((a, b) => (Date.parse(a.openedAt ?? '') || Number.MAX_SAFE_INTEGER) - (Date.parse(b.openedAt ?? '') || Number.MAX_SAFE_INTEGER));
  }, [laneId, chartActivePositions, activePositions]);

  /**
   * 차트 평단 표시용 보유.
   * 사무실 탭은 계좌 보유(floorHoldings), 트레이딩 탭은 활성 자동 포지션(active-positions)을 쓴다.
   * 트레이딩 탭에서 평단선이 안 보이던 문제를 여기서 연결한다.
   */
  const holdingForChart: FloorHolding | null = currentHolding ?? (chartPosition ? {
    id: chartPosition.planId,
    market: chartPosition.market,
    symbol: chartPosition.symbol,
    quantity: chartPosition.quantity,
    averageEntryPrice: chartPosition.averageEntryPrice ?? chartPosition.entryPrice,
    side: chartPosition.side,
    leverage: chartPosition.leverage,
  } : null);


  /** 거미줄 엔진이 보유 중인 종목(대시보드 카드에서 전달) — 차트 자동 전환 후보에 합친다. */
  const [gridHeldSymbols, setGridHeldSymbols] = useState<string[]>([]);

  /** 차트 자동 전환 중복 방지용 마지막 자동 포커스 키. */
  const autoFocusRef = useRef<string | null>(null);

  /** 대시보드·보유 카드에서 종목을 누르면 위 차트를 그 종목으로 바로 전환한다. */
  const focusFuturesSymbol = useCallback((rawSymbol: string) => {
    const next = rawSymbol.trim().toUpperCase();
    if (!next) return;
    autoFocusRef.current = `FUTURES:${symbolKey(next)}`;
    setSymbols((prev) => ({ ...prev, FUTURES: { symbol: next, name: next } }));
    setSymbolInput(next);
  }, []);

  // 대표 지시(2026-12-19): 자동 전환 제거 — 새로고침해도 마지막으로 보던 종목·시장·시간봉이 그대로 열린다.
  // (보유 카드·목록에서 종목을 직접 누르면 focusFuturesSymbol 로 전환된다.)
  void gridHeldSymbols;

  const chartPriceLines = useMemo<PriceLineSpec[]>(() => {
    if (!chartPosition) return [];
    const lines: PriceLineSpec[] = [];
    if (typeof chartPosition.stopPrice === 'number' && chartPosition.stopPrice > 0) {
      lines.push({ price: chartPosition.stopPrice, color: '#ef4444', title: '손절', style: 'dashed' });
    }
    chartPosition.targetPrices.slice(0, 3).forEach((price, index) => {
      if (!(typeof price === 'number' && price > 0)) return;
      lines.push({
        price,
        color: '#3b82f6',
        title: chartPosition.targetPrices.length > 1 ? `목표${index + 1}` : '목표',
        style: 'dashed',
      });
    });
    return lines;
  }, [chartPosition]);

  const [draftMarkets, setDraftMarkets] = useState<Record<MarketKey, boolean>>(EMPTY_MARKETS);
  const [draftLoss, setDraftLoss] = useState('');
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [runBusy, setRunBusy] = useState(false);
  const [confirmSave, setConfirmSave] = useState(false);
  const [notice, setNotice] = useState('');

  // 정책이 도착하면 초안을 동기화한다. 사용자가 고친 뒤에는 서버 재조회가 초안을 덮지 않는다.
  const dirtyRef = useRef(false);
  dirtyRef.current = dirty;
  useEffect(() => {
    if (!policy || dirtyRef.current) return;
    setDraftMarkets({
      domestic_stock: policy.marketEnabled?.domestic_stock === true,
      us_stock: policy.marketEnabled?.us_stock === true,
      crypto_spot: policy.marketEnabled?.crypto_spot === true,
      crypto_futures: policy.marketEnabled?.crypto_futures === true,
    });
    setDraftLoss(typeof policy.dailyLossLimitPercent === 'number' ? String(policy.dailyLossLimitPercent) : '');
  }, [policy]);

  const candles = useMemo(
    () => chartQuery.data?.normalization.candles ?? [],
    [chartQuery.data],
  );

  // 실시간 가격은 '지금 만들어지고 있는 마지막 봉'에만 반영한다(닫힌 봉 숫자를 바꾸지 않는다).
  const liveChartPrice = useMemo(() => {
    if (!liveStream || (market !== 'UPBIT' && market !== 'BITGET')) return null;
    const last = candles[candles.length - 1];
    if (!last || last.time == null) return null;
    const barSeconds = CHART_TF_SECONDS[timeframe] ?? 0;
    if (!barSeconds) return null;
    const lastSec = typeof last.time === 'number' ? last.time : Math.floor(new Date(last.time).getTime() / 1000);
    if (!Number.isFinite(lastSec)) return null;
    const nowSec = Date.now() / 1000;
    if (nowSec < lastSec || nowSec >= lastSec + barSeconds) return null;
    return liveStream.price;
  }, [liveStream, candles, timeframe, market]);

  // 코인선물: 거미줄 엔진·수동 주문 체결을 차트 마커로 표시한다(정지 후 재시작 시 서버가 리셋).
  const gridTradesQuery = useQuery({
    queryKey: ['floor-grid-trades', currentSymbol.symbol],
    enabled: laneId === 'FUTURES',
    staleTime: 5_000,
    refetchInterval: 15_000,
    refetchOnWindowFocus: true,
    retry: 1,
    queryFn: async () => {
      const response = await authorizedFetch('/api/grid-auto-trade/trades?limit=100', { cache: 'no-store' });
      if (!response.ok) throw new Error('거미줄 체결을 불러오지 못했습니다.');
      return await response.json() as {
        ok?: boolean;
        symbol?: string;
        sessionResetAt?: string | null;
        trades?: { paper?: GridTradeRow[]; live?: GridTradeRow[]; manual?: GridTradeRow[] };
        manualPositions?: Array<{ id: string; mode: 'paper' | 'live'; symbol: string; side: 'long' | 'short'; entryPrice: number; quantity: number }>;
      };
    },
  });
  // 실거래 자동매매 체결(진입/청산) 마커 — 자동매매가 실제로 낸 주문만 서버가 돌려준다.
  const autoLiveTradesQuery = useQuery({
    queryKey: ['auto-live-chart-trades'],
    enabled: laneId === 'FUTURES',
    staleTime: 5_000,
    refetchInterval: 20_000,
    refetchOnWindowFocus: true,
    retry: 1,
    queryFn: async () => {
      const response = await authorizedFetch('/api/trade-automation/chart-trades?limit=100', { cache: 'no-store' });
      if (!response.ok) throw new Error('자동매매 체결을 불러오지 못했습니다.');
      return await response.json() as {
        ok?: boolean;
        trades?: Array<{
          id: string; at: string; symbol: string; action: 'entry' | 'exit';
          side: 'long' | 'short' | null; price: number; quantity: number; leverage: number | null;
        }>;
      };
    },
  });
  // 대표 지시(2026-12-19): 새로고침해도 마지막으로 보던 차트(종목·시장·시간봉)가 열리게 한다.
  // 예전에는 엔진의 최근 체결 종목(XRP 등)으로 차트를 덮어써서 사용자가 보던 종목이 사라졌다.

  const chartMarkers = useMemo<PriceMarkerSpec[]>(() => {
    // 분석실에는 자동매매가 산 마커를 표시하지 않는다(대표 지시 2026-12-19). 트레이딩 탭 전용.
    if (variant !== 'trading') return [];
    if (laneId !== 'FUTURES' || candles.length === 0) return [];
    const wanted = currentSymbol.symbol.toUpperCase().replace(/[^A-Z0-9]/g, '');
    // 모의 체결(paper)은 실거래 차트에 섞지 않는다(대표 지시 2026-12-19). 모의매매 기록은 모의 영역에서만 본다.
    const rows = [
      ...(gridTradesQuery.data?.trades?.live ?? []),
      ...(gridTradesQuery.data?.trades?.manual ?? []),
    ]
      .filter((row) => String(row.symbol ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '') === wanted)
      .slice()
      .sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
      .slice(-80);
    if (rows.length === 0) return [];
    const times = candles.map((candle) => Number(candle.time));
    const firstTime = times[0]!;
    const lastTime = times[times.length - 1]!;
    const alignToCandle = (seconds: number): number | null => {
      if (!Number.isFinite(seconds)) return null;
      if (seconds < firstTime) return null;
      if (seconds >= lastTime) return lastTime;
      let lo = 0;
      let hi = times.length - 1;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (times[mid]! <= seconds) lo = mid; else hi = mid - 1;
      }
      return times[lo]!;
    };
    const markers: PriceMarkerSpec[] = [];
    for (const row of rows) {
      const bucket = alignToCandle(Math.floor(Date.parse(row.at) / 1_000));
      if (bucket == null) continue;
      const label = row.mode === 'manual' ? '수동 ' : '';
      if (row.action === 'close') {
        const pnl = row.pnlUsdt;
        const win = pnl == null ? null : pnl >= 0;
        markers.push({
          time: bucket,
          position: row.side === 'long' ? 'aboveBar' : 'belowBar',
          color: win === null ? '#64748b' : win ? '#16a34a' : '#dc2626',
          shape: 'circle',
          text: `${label}청산`,
        });
      } else if (row.action === 'open') {
        markers.push({
          time: bucket,
          position: row.side === 'long' ? 'belowBar' : 'aboveBar',
          color: row.side === 'long' ? '#16a34a' : '#dc2626',
          shape: row.side === 'long' ? 'arrowUp' : 'arrowDown',
          text: `${label}${row.side === 'long' ? '매수' : '매도'}`,
        });
      } else {
        markers.push({
          time: bucket,
          position: row.side === 'long' ? 'belowBar' : 'aboveBar',
          color: '#f59e0b',
          shape: 'circle',
          text: `${label}추가`,
        });
      }
    }
    // 실거래 자동매매 체결 마커: 매수/매도만 표시하고 금액·평단은 적지 않는다(대표 지시 2026-12-19).
    const fmtMarkerPrice = (price: number): string => {
      if (!Number.isFinite(price)) return '';
      const digits = price >= 1000 ? 2 : price >= 1 ? 4 : 6;
      return price.toLocaleString('en-US', { maximumFractionDigits: digits });
    };
    const autoRows = (autoLiveTradesQuery.data?.trades ?? [])
      .filter((row) => String(row.symbol ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '') === wanted)
      .slice()
      .sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
      .slice(-80);
    for (const row of autoRows) {
      const bucket = alignToCandle(Math.floor(Date.parse(row.at) / 1_000));
      if (bucket == null) continue;
      if (row.action === 'exit') {
        markers.push({
          time: bucket,
          position: 'aboveBar',
          color: '#64748b',
          shape: 'circle',
          text: '청산',
        });
      } else {
        const long = row.side !== 'short';
        markers.push({
          time: bucket,
          position: long ? 'belowBar' : 'aboveBar',
          color: long ? '#16a34a' : '#dc2626',
          shape: long ? 'arrowUp' : 'arrowDown',
          text: long ? '매수' : '매도',
        });
      }
    }
    // 중복 마커 제거: 같은 봉에서 그리드 체결과 자동매매 체결이 겹치면
    // 평단·레버리지가 담긴 자동매매 마커만 남긴다.
    const autoStart = markers.findIndex((m) => (m.text ?? '').startsWith('자동'));
    const deduped = autoStart > 0
      ? markers.slice(0, autoStart).filter((g) => !markers.slice(autoStart).some((a) => {
        if (a.time !== g.time) return false;
        const autoExit = a.shape === 'circle';
        const gridExit = (g.text ?? '').includes('청산');
        if (autoExit !== gridExit) return false;
        return autoExit ? true : a.shape === g.shape;
      })).concat(markers.slice(autoStart))
      : markers;
    // 같은 시점·같은 위치의 마커는 문구를 합쳐 라벨이 겹치지 않게 한 줄로 만든다.
    const mergedBySpot = new Map<string, PriceMarkerSpec>();
    for (const marker of deduped) {
      const key = `${marker.time}|${marker.position}`;
      const prev = mergedBySpot.get(key);
      if (!prev) {
        mergedBySpot.set(key, { ...marker });
        continue;
      }
      const texts = `${prev.text ?? ''} · ${marker.text ?? ''}`.split(' · ').map((t) => t.trim()).filter(Boolean);
      mergedBySpot.set(key, { ...prev, text: Array.from(new Set(texts)).join(' · ') });
    }
    return [...mergedBySpot.values()].sort((a, b) => a.time - b.time);
  }, [laneId, currentSymbol.symbol, candles, gridTradesQuery.data, autoLiveTradesQuery.data]);
  // 정확도 규칙: 지표·판정은 완료 봉까지만 계산한다(진행 봉 repaint 제거).
  const analysisCandles = useMemo(() => closedCandleList(candles), [candles]);
  // 차트가 아직 한 장도 없는데 요청이 실패하면 오류 문구 대신 3초마다 스스로 다시 받는다.
  // (느린 모바일 회선에서 '시간 초과' 문구가 화면에 남지 않게)
  useEffect(() => {
    if (!(chartQuery.isError && candles.length < 2)) return;
    const timer = window.setInterval(() => { void chartQuery.refetch(); }, 3_000);
    return () => window.clearInterval(timer);
  }, [chartQuery.isError, candles.length]);
  // 지표는 완료봉 기준으로 한 번만 계산해 요약과 실시간분석이 함께 쓴다.
  const expertIndicators = useMemo(
    () => (analysisCandles.length > 0 ? computeChartIndicators(analysisCandles) : null),
    [analysisCandles],
  );
  // 차트 요약 — 캔들이 2개 미만이면 null (가짜 분석 금지).
  const summary = useMemo(
    () => summarizeChartForBoard(analysisCandles, expertIndicators ?? undefined),
    [analysisCandles, expertIndicators],
  );
  const latest = candles.at(-1) ?? null;
  const previous = candles.at(-2) ?? null;
  // 공급자가 아직 채우지 않은 마지막 봉(시·고·저·종가 동일 + 거래량 0)은 거래량 0 이 아니라 '미제공'으로 본다.
  const latestVolumeMissing = latest != null && latest.volume === 0
    && latest.open === latest.close && latest.high === latest.low;
  const changePercent = latest && previous && previous.close > 0
    ? ((latest.close - previous.close) / previous.close) * 100
    : null;
  const chartLoading = chartQuery.isLoading;
  const dataStatus = chartDataStatus(chartQuery.data, chartQuery.isError, Date.now(), { loading: chartLoading });
  const latestTime = latestCandleSourceTimeMs(chartQuery.data);
  // 정규화된 epoch 를 우선 쓴다. 공급자 원문("20261214183700")은 Date 가 해석하지 못해
  // 화면에 '최근 봉 --:--' 로 남았다.

  // --- 시장 상태(장중/장 마감) + 마지막 갱신 시각 -----------------------------
  // 장이 끝나서 봉이 오래된 것을 '데이터 지연'으로 잘못 표시하지 않기 위해 쓴다.
  const session = useMemo<MarketSession>(
    () => marketSessionState(market),
    // 1분마다 다시 계산해 장 시작·마감 라벨이 따라가게 한다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [market, chartQuery.dataUpdatedAt],
  );
  // 장 마감으로 마지막 봉이 오래된 것은 정상 휴장 상태다. 이때까지 '오래된 데이터'로
  // 막으면 폐장 후 분석이 멈춘 것처럼 보인다. 라벨은 '장 마감 기준'으로 두고
  // 분석·에이전트 콘솔 갱신은 계속한다.
  const staleBecauseClosed = session.open === false && (dataStatus === 'stale' || dataStatus === 'delayed');
  const feedDataStatus: ChartDataStatus = staleBecauseClosed ? 'ok' : dataStatus;
  const lastUpdatedLabel = chartQuery.dataUpdatedAt > 0
    ? clockText(new Date(chartQuery.dataUpdatedAt).toISOString())
    : '—';

  // --- 실시간분석 10항목(실제 지표값 기반) ------------------------------------
  const expertReads = useMemo<ExpertRead[]>(() => {
    if (!summary || !expertIndicators) return [];
    const latestPoint = expertIndicators.latest;
    const previousPoint = expertIndicators.points.at(-2) ?? null;
    return buildExpertReads({
      summary,
      sma5: latestPoint?.sma5 ?? null,
      sma20: latestPoint?.sma20 ?? null,
      sma60: latestPoint?.sma60 ?? null,
      macdHistogram: latestPoint?.macdHistogram ?? null,
      macdHistogramPrev: previousPoint?.macdHistogram ?? null,
      atr14: latestPoint?.atr14 ?? null,
      market,
      timeframeLabel: TIMEFRAME_LABELS[timeframe],
      direction: effectiveDirection,
      // 각 시장에 맞는 재무·수급을 실시간분석 항목 뒤에 붙인다(코인은 재무 없음 → 수급만).
      financials: financialEvidence,
      flows: flowEvidence,
    });
  }, [summary, expertIndicators, market, timeframe, effectiveDirection, financialEvidence, flowEvidence]);

  // --- 타임프레임별 분석(분봉·시간봉·일봉을 각각 따로 계산) -------------------
  // 메인 차트 응답(성공/실패)이 끝난 뒤에만 보조 시간봉을 조회해 첫 차트를 우선한다.
  const mainChartSettled = !chartQuery.isLoading;
  const mtfEnabledFor = (target: string) => shouldStartMtfQuery({
    variant,
    symbol: currentSymbol.symbol,
    timeframe,
    target,
    mainChartSettled,
  });
  const mtf5m = useQuery({
    queryKey: ['floor-mtf', market, currentSymbol.symbol, '5m'],
    queryFn: async ({ signal }) => { await staggerDelay('5m'); return serializeMtfFetch(() => fetchUnifiedChartData({ market, symbol: currentSymbol.symbol, timeframe: '5m', signal, timeoutMs: 12_000, hedge: false })); },
    enabled: mtfEnabledFor('5m'),
    staleTime: 25_000,
    refetchInterval: 30_000,
    refetchOnWindowFocus: true,
    retry: 1,
  });
  const mtf1m = useQuery({
    queryKey: ['floor-mtf', market, currentSymbol.symbol, '1m'],
    queryFn: async ({ signal }) => { await staggerDelay('1m'); return serializeMtfFetch(() => fetchUnifiedChartData({ market, symbol: currentSymbol.symbol, timeframe: '1m', signal, timeoutMs: 12_000, hedge: false })); },
    enabled: mtfEnabledFor('1m'),
    staleTime: 25_000,
    // 다른 시간봉도 메인 차트와 같은 흐름으로 갱신한다(서버 캐시를 쓰므로 공급자 호출은 늘지 않는다).
    refetchInterval: 30_000,
    refetchOnWindowFocus: true,
    retry: 1,
  });
  const mtf15m = useQuery({
    queryKey: ['floor-mtf', market, currentSymbol.symbol, '15m'],
    queryFn: async ({ signal }) => { await staggerDelay('15m'); return serializeMtfFetch(() => fetchUnifiedChartData({ market, symbol: currentSymbol.symbol, timeframe: '15m', signal, timeoutMs: 12_000, hedge: false })); },
    enabled: mtfEnabledFor('15m'),
    staleTime: 25_000,
    refetchInterval: 30_000,
    refetchOnWindowFocus: true,
    retry: 1,
  });
  const mtf30m = useQuery({
    queryKey: ['floor-mtf', market, currentSymbol.symbol, '30m'],
    queryFn: async ({ signal }) => { await staggerDelay('30m'); return serializeMtfFetch(() => fetchUnifiedChartData({ market, symbol: currentSymbol.symbol, timeframe: '30m', signal, timeoutMs: 12_000, hedge: false })); },
    enabled: mtfEnabledFor('30m'),
    staleTime: 25_000,
    refetchInterval: 30_000,
    refetchOnWindowFocus: true,
    retry: 1,
  });
  const mtf4h = useQuery({
    queryKey: ['floor-mtf', market, currentSymbol.symbol, '4H'],
    queryFn: async ({ signal }) => { await staggerDelay('4H'); return serializeMtfFetch(() => fetchUnifiedChartData({ market, symbol: currentSymbol.symbol, timeframe: '4H', signal, timeoutMs: 12_000, hedge: false })); },
    enabled: mtfEnabledFor('4H'),
    staleTime: 25_000,
    refetchInterval: 30_000,
    refetchOnWindowFocus: true,
    retry: 1,
  });
  const mtf1h = useQuery({
    queryKey: ['floor-mtf', market, currentSymbol.symbol, '1H'],
    queryFn: async ({ signal }) => { await staggerDelay('1H'); return serializeMtfFetch(() => fetchUnifiedChartData({ market, symbol: currentSymbol.symbol, timeframe: '1H', signal, timeoutMs: 12_000, hedge: false })); },
    enabled: mtfEnabledFor('1H'),
    staleTime: 25_000,
    refetchInterval: 30_000,
    refetchOnWindowFocus: true,
    retry: 1,
  });
  const mtf1d = useQuery({
    queryKey: ['floor-mtf', market, currentSymbol.symbol, '1D'],
    queryFn: async ({ signal }) => { await staggerDelay('1D'); return serializeLongMtfFetch(() => fetchUnifiedChartData({ market, symbol: currentSymbol.symbol, timeframe: '1D', signal, timeoutMs: 12_000, hedge: false })); },
    enabled: mtfEnabledFor('1D'),
    staleTime: 25_000,
    refetchInterval: 30_000,
    refetchOnWindowFocus: true,
    retry: 1,
  });
  const mtf1mo = useQuery({
    queryKey: ['floor-mtf', market, currentSymbol.symbol, '1M'],
    queryFn: async ({ signal }) => { await staggerDelay('1M'); return serializeLongMtfFetch(() => fetchUnifiedChartData({ market, symbol: currentSymbol.symbol, timeframe: '1M', signal, timeoutMs: 12_000, hedge: false })); },
    enabled: mtfEnabledFor('1M'),
    staleTime: 25_000,
    refetchInterval: 30_000,
    refetchOnWindowFocus: true,
    retry: 1,
  });

  const multiTimeframe = useMemo<TimeframeRow[]>(() => {
    const pick = (
      key: TimeframeKey,
      label: string,
      data: typeof mtf5m.data,
      isError: boolean,
    ): TimeframeRow => {
      if (timeframe === key) return { key, label, summary, status: dataStatus };
      return {
        key,
        label,
        summary: summarizeChartForBoard(closedCandleList(data?.normalization.candles ?? [])),
        status: chartDataStatus(data, isError),
      };
    };
    return [
      pick('1m', '1분봉', mtf1m.data, mtf1m.isError),
      pick('5m', '5분봉', mtf5m.data, mtf5m.isError),
      pick('15m', '15분봉', mtf15m.data, mtf15m.isError),
      pick('30m', '30분봉', mtf30m.data, mtf30m.isError),
      pick('1H', '1시간봉', mtf1h.data, mtf1h.isError),
      pick('4H', '4시간봉', mtf4h.data, mtf4h.isError),
      pick('1D', '일봉', mtf1d.data, mtf1d.isError),
      pick('1M', '월봉', mtf1mo.data, mtf1mo.isError),
    ];
  }, [timeframe, summary, dataStatus, mtf1m.data, mtf1m.isError, mtf5m.data, mtf5m.isError, mtf15m.data, mtf15m.isError, mtf30m.data, mtf30m.isError, mtf1h.data, mtf1h.isError, mtf4h.data, mtf4h.isError, mtf1mo.data, mtf1mo.isError, mtf1d.data, mtf1d.isError]);

  // --- 차트 지표 토글 -------------------------------------------------------
  // 보조지표는 기본이 꺼짐이다(대표 지시). 누른 것만 계산·표시한다.
  // 꺼져 있으면 지표 계산과 아래 패널 캔버스가 아예 생기지 않아 첫 로딩도 빨라진다.
  const [showMas, setShowMas] = useState(false);
  const [showBollinger, setShowBollinger] = useState(false);
  const [showVolume, setShowVolume] = useState(true);
  const [showRsi, setShowRsi] = useState(false);
  const [showMacd, setShowMacd] = useState(false);
  const [showObv, setShowObv] = useState(false);
  // 전문 보조지표(실제 캔들만으로 계산) — 기본은 꺼짐, 누른 것만 계산한다.
  const [showSuperTrend, setShowSuperTrend] = useState(false);
  const [showIchimoku, setShowIchimoku] = useState(false);
  const [showDonchian, setShowDonchian] = useState(false);
  const [showVwap, setShowVwap] = useState(false);
  const [showStoch, setShowStoch] = useState(false);
  const [showAdx, setShowAdx] = useState(false);
  const [showAtr, setShowAtr] = useState(false);
  const [showCci, setShowCci] = useState(false);
  const [showWr, setShowWr] = useState(false);
  const [showMfi, setShowMfi] = useState(false);
  // OI(미결제약정) 추이 — 선물 차트에서 기본으로 보여준다(대표 요청 12/21).
  const [showOi, setShowOi] = useState(true);
  const [showSupportResistance, setShowSupportResistance] = useState(false);
  const [showTpSp, setShowTpSp] = useState(true);
  // 볼린저·RSI·MACD·OBV 는 같은 캔들 지표 계산 결과를 공유한다(요청한 보조지표가
  // 하나라도 켜져 있을 때만 계산 — 꺼져 있으면 계산 비용 없음).
  const indicatorResult = useMemo(
    () => ((showBollinger || showRsi || showMacd || showObv) && candles.length > 0 ? computeChartIndicators(candles) : null),
    [candles, showBollinger, showRsi, showMacd, showObv],
  );
  const bollinger = useMemo(
    () => (indicatorResult ? bollingerSeries(indicatorResult) : undefined),
    [indicatorResult],
  );
  const rsiSeries = useMemo(
    () => (indicatorResult ? indicatorResult.points.map((point) => point.rsi14) : null),
    [indicatorResult],
  );
  const macdSeries = useMemo(
    () => (indicatorResult
      ? {
        macd: indicatorResult.points.map((point) => point.macd),
        signal: indicatorResult.points.map((point) => point.macdSignal),
        hist: indicatorResult.points.map((point) => point.macdHistogram),
      }
      : null),
    [indicatorResult],
  );
  const obvSeries = useMemo(
    () => (indicatorResult ? indicatorResult.points.map((point) => point.obv) : null),
    [indicatorResult],
  );
  // 전문 보조지표 계산 — 켜진 것만 실제 캔들에서 계산한다(값이 모자라면 null로 남긴다).
  const activeStudyCount = [showStoch, showAdx, showAtr, showCci, showWr, showMfi].filter(Boolean).length;
  const proIndicators = useMemo(() => {
    if (candles.length < 2) return null;
    if (!(showSuperTrend || showIchimoku || showDonchian || showVwap || showStoch || showAdx || showAtr || showCci || showWr || showMfi)) return null;
    const pc: ProCandle[] = candles.map((c) => ({ time: Number(c.time), open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume }));
    const out: {
      superTrend?: ReturnType<typeof superTrend>;
      ichimoku?: ReturnType<typeof ichimoku>;
      donchian?: ReturnType<typeof donchian>;
      vwap?: Array<number | null>;
      stoch?: ReturnType<typeof stochastic>;
      adx?: ReturnType<typeof adxPro>;
      atr?: Array<number | null>;
      cci?: Array<number | null>;
      wr?: Array<number | null>;
      mfi?: Array<number | null>;
    } = {};
    if (showSuperTrend) out.superTrend = superTrend(pc, 10, 3);
    if (showIchimoku) out.ichimoku = ichimoku(pc, 9, 26, 52);
    if (showDonchian) out.donchian = donchian(pc, 20);
    if (showVwap) out.vwap = computeVwapSeries(candles);
    if (showStoch) out.stoch = stochastic(pc, 14, 3, 3);
    if (showAdx) out.adx = adxPro(pc, 14);
    if (showAtr) out.atr = atrSeries(pc, 14);
    if (showCci) out.cci = cciSeries(pc, 20);
    if (showWr) out.wr = williamsR(pc, 14);
    if (showMfi) out.mfi = mfiSeries(pc, 14);
    return out;
  }, [candles, showSuperTrend, showIchimoku, showDonchian, showVwap, showStoch, showAdx, showAtr, showCci, showWr, showMfi]);
  // 캔들 위에 겹쳐 그리는 선(슈퍼트렌드·일목·돈치안·VWAP)
  const chartOverlays = useMemo<ChartOverlay[]>(() => {
    const out: ChartOverlay[] = [];
    if (!proIndicators) return out;
    const st = proIndicators.superTrend;
    if (st) {
      out.push({ key: 'supertrend-up', label: '슈퍼트렌드 상승', color: '#16a34a', lineWidth: 2, data: st.line.map((v, i) => (st.direction[i] === 1 ? v : null)) });
      out.push({ key: 'supertrend-down', label: '슈퍼트렌드 하락', color: '#dc2626', lineWidth: 2, data: st.line.map((v, i) => (st.direction[i] === -1 ? v : null)) });
    }
    const ich = proIndicators.ichimoku;
    if (ich) {
      out.push({ key: 'ich-tenkan', label: '전환9', color: '#2563eb', data: ich.tenkan });
      out.push({ key: 'ich-kijun', label: '기준26', color: '#d97706', data: ich.kijun });
      out.push({ key: 'ich-spanA', label: '선행A', color: '#16a34a', dashed: true, data: ich.spanA });
      out.push({ key: 'ich-spanB', label: '선행B', color: '#dc2626', dashed: true, data: ich.spanB });
    }
    const dc = proIndicators.donchian;
    if (dc) {
      out.push({ key: 'dc-upper', label: '돈치안20 상단', color: 'rgba(37,99,235,0.8)', dashed: true, data: dc.upper });
      out.push({ key: 'dc-lower', label: '돈치안20 하단', color: 'rgba(220,38,38,0.8)', dashed: true, data: dc.lower });
      out.push({ key: 'dc-mid', label: '돈치안 중단', color: 'rgba(100,116,139,0.65)', data: dc.middle });
    }
    if (proIndicators.vwap) out.push({ key: 'vwap', label: 'VWAP', color: '#0891b2', data: proIndicators.vwap });
    return out;
  }, [proIndicators]);
  // 오실레이터·강도 지표 차트 목록 — 일반차트·전체차트 양쪽에서 같은 것을 그린다.
  const studyCharts = proIndicators ? (
    <>
      {showStoch && proIndicators.stoch ? (
        <StudyChart title="스토캐스틱(14,3,3)" testId="study-stoch" candles={candles} levels={[80, 20]} height={92} resetKey={`${market}:${currentSymbol.symbol}:${timeframe}`} visibleBars={120} timeZone={chartMarketTimeZone(market)}
          series={[{ key: 'k', label: 'K', color: '#3b82f6', data: proIndicators.stoch.k }, { key: 'd', label: 'D', color: '#f59e0b', data: proIndicators.stoch.d }]} />
      ) : null}
      {showAdx && proIndicators.adx ? (
        <StudyChart title="ADX/DMI(14)" testId="study-adx" candles={candles} levels={[20]} height={92} resetKey={`${market}:${currentSymbol.symbol}:${timeframe}`} visibleBars={120} timeZone={chartMarketTimeZone(market)}
          series={[{ key: 'adx', label: 'ADX', color: '#111827', data: proIndicators.adx.adx }, { key: 'pdi', label: '+DI', color: '#16a34a', data: proIndicators.adx.pdi }, { key: 'ndi', label: '-DI', color: '#dc2626', data: proIndicators.adx.ndi }]} />
      ) : null}
      {showAtr && proIndicators.atr ? (
        <StudyChart title="ATR(14) 변동성" testId="study-atr" candles={candles} height={92} resetKey={`${market}:${currentSymbol.symbol}:${timeframe}`} visibleBars={120} timeZone={chartMarketTimeZone(market)}
          series={[{ key: 'atr', label: 'ATR', color: '#7c3aed', data: proIndicators.atr }]} />
      ) : null}
      {showCci && proIndicators.cci ? (
        <StudyChart title="CCI(20)" testId="study-cci" candles={candles} levels={[100, -100]} height={92} resetKey={`${market}:${currentSymbol.symbol}:${timeframe}`} visibleBars={120} timeZone={chartMarketTimeZone(market)}
          series={[{ key: 'cci', label: 'CCI', color: '#0ea5e9', data: proIndicators.cci }]} />
      ) : null}
      {showWr && proIndicators.wr ? (
        <StudyChart title="윌리엄스 %R(14)" testId="study-wr" candles={candles} levels={[-20, -80]} height={92} resetKey={`${market}:${currentSymbol.symbol}:${timeframe}`} visibleBars={120} timeZone={chartMarketTimeZone(market)}
          series={[{ key: 'wr', label: '%R', color: '#ea580c', data: proIndicators.wr }]} />
      ) : null}
      {showMfi && proIndicators.mfi ? (
        <StudyChart title="MFI(14) 거래량가중" testId="study-mfi" candles={candles} levels={[80, 20]} height={92} resetKey={`${market}:${currentSymbol.symbol}:${timeframe}`} visibleBars={120} timeZone={chartMarketTimeZone(market)}
          series={[{ key: 'mfi', label: 'MFI', color: '#be185d', data: proIndicators.mfi }]} />
      ) : null}
    </>
  ) : null;
  // 지지선·저항선 — 실제 스윙 피벗에서 계산하고, 캔들이 갱신될 때마다 다시 계산한다.
  // 가장 가까운 지지 1개·저항 1개만 그린다(대표 지시: 선이 겹쳐 차트가 지저분해지지 않게).
  const supportResistance = useMemo(
    () => (showSupportResistance && candles.length >= 10
      ? computeSupportResistance(candles, { maxLevels: 1 })
      : { supports: [], resistances: [], tolerance: null }),
    [candles, showSupportResistance],
  );
  const chartLinesWithLevels = useMemo<PriceLineSpec[]>(() => {
    const lines: PriceLineSpec[] = [];
    // 내 보유 평단가 — 지지/저항선처럼 차트에 선으로 표시한다(값이 없으면 그리지 않는다).
    const holdingAvgPrice = holdingForChart?.averageEntryPrice;
    if (typeof holdingAvgPrice === 'number' && Number.isFinite(holdingAvgPrice) && holdingAvgPrice > 0) {
      const holdingSide = holdingSideOf(holdingForChart, effectiveDirection === 'short' ? 'short' : 'long');
      lines.push({ price: holdingAvgPrice, color: '#a855f7', title: '평단', style: 'solid' });
    }
    if (showTpSp) lines.push(...chartPriceLines);
    supportResistance.resistances.forEach((level, index) => {
      if (!Number.isFinite(level.price) || level.price <= 0) return;
      lines.push({
        price: level.price,
        color: '#ef4444',
        title: supportResistance.resistances.length > 1 ? `저항${index + 1}` : '저항',
        style: 'dashed',
      });
    });
    supportResistance.supports.forEach((level, index) => {
      if (!Number.isFinite(level.price) || level.price <= 0) return;
      lines.push({
        price: level.price,
        color: '#3b82f6',
        title: supportResistance.supports.length > 1 ? `지지${index + 1}` : '지지',
        style: 'dotted',
      });
    });
    // 현재가 실선 — 맨 뒤에 두어 평단·손절/목표 라벨이 우선 표시되게 한다.
    const currentPriceForLine = liveQuote?.price
      ?? chartQuery.data?.normalization.candles.at(-1)?.close
      ?? null;
    if (typeof currentPriceForLine === 'number' && Number.isFinite(currentPriceForLine) && currentPriceForLine > 0) {
      lines.push({ price: currentPriceForLine, color: '#f59e0b', title: '현재가', style: 'solid' });
    }
    return lines;
  }, [chartPriceLines, supportResistance, liveQuote?.price, chartQuery.data, holdingForChart?.averageEntryPrice, holdingForChart?.side, effectiveDirection, showTpSp]);

  // --- 에이전트 콘솔 피드 ---------------------------------------------------
  const [feedLines, setFeedLines] = useState<AgentFeedLine[]>([]);
  const [aiState, setAiState] = useState<{
    status: 'idle' | 'loading' | 'ok' | 'error';
    provider: string | null;
    model: string | null;
    message: string | null;
  }>({ status: 'idle', provider: null, model: null, message: null });

  const feedIdRef = useRef(1);
  const nextFeedId = () => {
    feedIdRef.current += 1;
    return feedIdRef.current;
  };
  const feedContextKey = `${market}|${currentSymbol.symbol}|${timeframe}|${effectiveDirection}`;
  const previousFeedKeyRef = useRef('');
  const previousSummaryRef = useRef<ChartBoardSummary | null>(null);
  const previousStatusRef = useRef<ChartDataStatus | null>(null);

  useEffect(() => {
    const now = Date.now();
    const push = (drafts: AgentFeedDraft[]) => {
      if (drafts.length === 0) return;
      setFeedLines((current) => {
        // 이미 표시한 문구와 똑같은 줄은 다시 쌓지 않는다(대표 지시: 중복 내용은 갱신 안 함).
        const seen = new Set(current.map((line) => line.text));
        const fresh = drafts.filter((draft) => !seen.has(draft.text));
        return fresh.length > 0 ? appendFeedLines(current, fresh, now, nextFeedId) : current;
      });
    };

    if (previousFeedKeyRef.current !== feedContextKey) {
      previousFeedKeyRef.current = feedContextKey;
      previousSummaryRef.current = null;
      previousStatusRef.current = null;
      // 종목·시장·시간봉이 바뀌면 이전 종목의 분석 줄은 지운다.
      // (비트코인을 눌렀는데 삼성전자 줄이 그대로 남던 문제)
      setFeedLines([]);
      setAiState({ status: 'idle', provider: null, model: null, message: null });
      push([effectiveDirection === 'short'
        ? {
            dept: 'market' as const,
            kind: '점검' as const,
            text: `숏 전용 분석 모드 · ${formatAssetLabel(currentSymbol.name, currentSymbol.symbol)} · ${TIMEFRAME_LABELS[timeframe]}`,
            tone: 'idle' as const,
          }
        : contextLine({
            displayName: currentSymbol.name,
            symbol: currentSymbol.symbol,
            timeframeLabel: TIMEFRAME_LABELS[timeframe],
          })]);
    }

    if (previousStatusRef.current !== feedDataStatus) {
      const line = dataStatusLine(previousStatusRef.current, feedDataStatus);
      previousStatusRef.current = feedDataStatus;
      if (line) push([line]);
    }

    if (!analysisAllowed(feedDataStatus)) {
      previousSummaryRef.current = summary;
      return;
    }

    push(chartDiffLines(previousSummaryRef.current, summary, effectiveDirection));
    previousSummaryRef.current = summary;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [feedContextKey, summary, feedDataStatus, currentSymbol.name, currentSymbol.symbol, timeframe]);

  // --- 1분마다 현재 상태 한 줄(실제 지표값) 남기기 --------------------------
  // 값이 그대로여도 "1분마다 갱신" 요구대로 한 줄씩 쌓는다. 인용하는 값은
  // 요약(summary)의 종가·등락률과 실제 MA20 뿐이고, 없으면 '확인 불가'로 쓴다.
  const minuteSnapshotRef = useRef({
    ready: false,
    timeframeLabel: '',
    latestClose: 0,
    changePercent: null as number | null,
    sma20: null as number | null,
    rsi14: null as number | null,
  });
  minuteSnapshotRef.current = {
    ready: variant === 'office' && summary != null && analysisAllowed(feedDataStatus),
    timeframeLabel: TIMEFRAME_LABELS[timeframe],
    // 1분 스냅샷 가격은 실시간 시세가 있으면 그 값을 쓴다(차트 완료봉 가격은 최대 1봉 늦다).
    latestClose: liveQuote?.price ?? latest?.close ?? summary?.latestClose ?? 0,
    changePercent: summary?.changePercent ?? null,
    sma20: expertIndicators?.latest?.sma20 ?? null,
    rsi14: summary?.rsi14 ?? null,
  };

  useEffect(() => {
    if (variant !== 'office') return;
    const timer = window.setInterval(() => {
      const snapshot = minuteSnapshotRef.current;
      if (!snapshot.ready) return;
      const draft = minuteSnapshotLine({
        timeframeLabel: snapshot.timeframeLabel,
        latestClose: snapshot.latestClose,
        changePercent: snapshot.changePercent,
        sma20: snapshot.sma20,
        rsi14: snapshot.rsi14,
      });
      setFeedLines((current) => {
        if (current.some((line) => line.text === draft.text)) return current;
        return appendFeedLines(current, [draft], Date.now(), nextFeedId, 60, { skipDedupe: true });
      });
    }, 60_000);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [variant, feedContextKey]);

  // LLM 해설 — 이벤트(서명 변화)에서만 한 콜. 실패하면 규칙 기반 줄로 대체한다.
  // 봉이 그대로여도 1분 구간마다 다시 묻는다(AI 해설도 1분마다 최신 업데이트).
  const aiRefreshBucket = variant === 'office' && summary ? explanationRefreshBucket(timeframe) : undefined;
  const aiSignature = variant === 'office' && summary && analysisAllowed(feedDataStatus)
    ? `${explanationSignature({
        market,
        symbol: currentSymbol.symbol,
        timeframe,
        lastCandleTime: latest?.time ?? latestTime,
        summary,
        refreshBucket: aiRefreshBucket,
        direction: effectiveDirection,
      })}|a${analysisNonce}`
    : null;

  useEffect(() => {
    if (!aiSignature || !summary) return;
    const controller = new AbortController();
    const force = forcedAnalysisNonceRef.current === analysisNonce;
    if (force) forcedAnalysisNonceRef.current = 0;
    setAiState({ status: 'loading', provider: null, model: null, message: null });
    void fetchAgentExplanation({
      market,
      symbol: currentSymbol.symbol,
      displayName: currentSymbol.name,
      timeframe,
      timeframeLabel: TIMEFRAME_LABELS[timeframe],
      summary,
      dataStatusLabel: DATA_STATUS_TEXT[dataStatus],
      lastCandleTime: latest?.time ?? latestTime,
      refreshBucket: aiRefreshBucket,
      direction: effectiveDirection,
      force,
      signal: controller.signal,
    }).then((result) => {
      if (controller.signal.aborted) return;
      const now = Date.now();
      if (result.ok) {
        setAiState({
          status: 'ok',
          provider: result.value.provider,
          model: result.value.model,
          message: result.value.cached ? '캐시 재사용' : null,
        });
        const drafts: AgentFeedDraft[] = result.value.lines.map((text) => ({
          dept: 'market',
          kind: '분석',
          text,
          tone: 'idle',
        }));
        setFeedLines((current) => {
          // 같은 해설 문구가 캐시 재사용 등으로 중복 출력되지 않게 이미 표시한 줄 전체와 비교한다.
          const seen = new Set(current.map((line) => line.text));
          const fresh = drafts.filter((draft) => !seen.has(draft.text));
          return fresh.length > 0 ? appendFeedLines(current, fresh, now, nextFeedId) : current;
        });
        return;
      }
      // AI 해설이 실패해도 화면에는 오류 문구를 남기지 않는다.
      // 규칙 기반(실제 지표값) 줄이 이미 쌓여 있으므로 그 값만 그대로 보여준다.
      if (result.failure.code === 'AI_CONSOLE_COOLDOWN' || result.failure.code === 'AI_CONSOLE_ABORTED') return;
      setAiState({ status: 'idle', provider: null, model: null, message: null });
    });
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [aiSignature]);

  const activity = status?.marketActivityByMarket?.[lane.policyKey];
  const autoStateText = runState ? AUTO_RUN_STATE_LABELS[runState] : statusQuery.isLoading ? '확인 중' : statusQuery.isError ? '확인 불가' : '확인 불가';
  const marketSwitchState = policy?.emergencyStopped || policy?.newEntriesStopped ? '재개 준비 필요' : autoStateText;

  function applySymbol() {
    const normalized = normalizeUnifiedSymbol(market, symbolInput);
    if (!normalized) {
      setSymbolError('유효한 심볼을 입력하세요.');
      return;
    }
    setSymbolError('');
    setSearchOpen(false);
    setSymbols((current) => ({
      ...current,
      [laneId]: {
        symbol: normalized,
        name: normalized === current[laneId].symbol ? current[laneId].name : symbolInput.trim() || normalized,
      },
    }));
  }

  /**
   * 정밀분석 — 선택 종목을 적용하고 차트를 다시 읽은 뒤,
   * 코인선물은 13인 에이전트 파이프라인을 즉시 1회 실행(주문 없음), 전 시장은 AI 해설을 강제 갱신한다.
   */
  async function runPreciseAnalysis() {
    const normalized = normalizeUnifiedSymbol(market, symbolInput);
    applySymbol();
    setChartSettingsOpen(false);
    setSearchOpen(false);
    if (!normalized) return;
    setAnalysisBusy(true);
    setAnalysisNote('정밀분석 중…');
    forcedAnalysisNonceRef.current = analysisNonce + 1;
    setAnalysisNonce((value) => value + 1);
    void chartQuery.refetch();
    if (laneId === 'FUTURES') {
      try {
        const response = await authorizedFetch('/api/grid-auto-trade/analyze', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ symbol: normalized.replace(/[-_/]/g, '') }),
        }, { timeoutMs: 120_000 });
        const payload = await response.json().catch(() => null) as {
          ok?: boolean; error?: string;
          run?: { final_decision?: string; confidence?: number | null; symbol?: string };
        } | null;
        if (!response.ok || !payload?.ok) {
          setAnalysisNote(`정밀분석 실패 (${payload?.error ?? response.status})`);
        } else {
          const decision = payload.run?.final_decision ?? '—';
          const confidence = typeof payload.run?.confidence === 'number' ? ` · 확신도 ${payload.run.confidence}%` : '';
          setAnalysisNote(`정밀분석 완료 · ${payload.run?.symbol ?? normalized} ${decision}${confidence}`);
          void gridStatusQuery.refetch();
        }
      } catch {
        setAnalysisNote('정밀분석 실패 (요청 오류)');
      }
    } else {
      setAnalysisNote('정밀분석 완료 · 최신 차트·지표를 다시 계산했습니다.');
    }
    setAnalysisBusy(false);
  }

  // 검색 결과 선택: 대표종목 칩 없이, 이 시장 거래소 전체 목록에서 고른 종목으로 차트를 바꾼다.
  function selectSuggestion(item: UnifiedAssetSuggestion) {
    const normalized = normalizeUnifiedSymbol(market, item.ticker ?? item.symbol ?? item.productCode);
    if (!normalized) {
      setSymbolError('이 종목의 심볼을 확인할 수 없습니다. 심볼을 직접 입력하세요.');
      return;
    }
    setSymbolError('');
    setSearchOpen(false);
    setSearchText('');
    setSymbolInput(normalized);
    setSymbols((current) => ({
      ...current,
      [laneId]: {
        symbol: normalized,
        name: item.displayName || item.koreanName || normalized,
      },
    }));
  }

  function toggleDraftMarket(key: MarketKey) {
    setDirty(true);
    setDraftMarkets((current) => ({ ...current, [key]: !current[key] }));
  }

  function changeDraftLoss(next: string) {
    setDirty(true);
    setDraftLoss(next);
  }

  async function savePolicy() {
    if (!policy || saving) return;
    const loss = Number(draftLoss);
    if (!Number.isFinite(loss) || loss < 0.1 || loss > 5) {
      setNotice('일일 손실한도는 0.1% ~ 5% 사이로 입력하세요.');
      return;
    }
    setSaving(true);
    setNotice('');
    try {
      const broker = {
        domestic_stock: policy.stockBrokerByMarket?.domestic_stock === 'toss' ? 'toss' as const : 'kiwoom' as const,
        us_stock: 'kiwoom' as const,
      };
      const response = await authorizedFetch('/api/trade-automation/policy', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...policy,
          mode: 'automatic',
          marketEnabled: draftMarkets,
          stockBrokerByMarket: broker,
          exchangeEnabled: exchangesForMarkets(draftMarkets, broker),
          dailyLossLimitPercent: loss,
          confirmation: { acknowledged: true },
        }),
      });
      const payload = await response.json().catch(() => null) as { policy?: TradeAutomationStatus['policy']; error?: string } | null;
      if (!response.ok) {
        throw new Error(payload?.error === 'MEMBER_TRADING_RESUME_REQUIRED'
          ? '즉시정지 상태입니다. 자동매매 화면에서 재개 준비를 먼저 해주세요.'
          : payload?.error === 'AUTOMATIC_TRADING_CONFIRMATION_REQUIRED'
            ? '자동매매 확인이 필요합니다. 자동매매 화면에서 확인 후 저장하세요.'
            : '자동매매 설정을 저장하지 못했습니다.');
      }
      setDirty(false);
      setConfirmSave(false);
      setNotice('자동매매 설정을 저장했습니다.');
      await statusQuery.refetch();
      void payload;
    } catch (error) {
      setNotice(error instanceof Error ? error.message : '자동매매 설정을 저장하지 못했습니다.');
    } finally {
      setSaving(false);
    }
  }

  async function toggleRun() {
    if (runBusy || !status) return;
    setRunBusy(true);
    setNotice('');
    try {
      const response = await authorizedFetch('/api/trade-automation/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ running: !running }),
      });
      const payload = await response.json().catch(() => null) as { error?: string; liveMarkets?: string[] } | null;
      if (response.status === 409 && payload?.error === 'AUTO_RUN_LIVE_CONFIRMATION_REQUIRED') {
        setNotice('실거래 시장은 자동매매 화면에서 한 번 확인해야 작동할 수 있습니다.');
        return;
      }
      if (response.status === 409 && payload?.error === 'GLOBAL_EMERGENCY_STOP_ACTIVE') {
        setNotice('전역 긴급정지가 켜져 있어 자동 실행을 시작할 수 없습니다. 안전 게이트 해제 후 다시 시도해 주세요.');
        return;
      }
      if (!response.ok) throw new Error('자동 실행 상태를 바꾸지 못했습니다.');
      setNotice(running ? '자동 실행을 정지했습니다.' : '자동 실행을 작동했습니다.');
      await statusQuery.refetch();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : '자동 실행 상태를 바꾸지 못했습니다.');
    } finally {
      setRunBusy(false);
    }
  }

  const switchDisabled = !policy || saving || Boolean(policy.emergencyStopped || policy.newEntriesStopped);

  // 장 마감 때문에 봉이 오래된 경우는 '오래된 데이터'가 아니라 '장 마감'으로 쓴다.
  const chartClosedStale = session.open === false && (dataStatus === 'stale' || dataStatus === 'delayed');
  const chartStatusLabel = chartClosedStale ? '장 마감' : chartDataStatusLabel(dataStatus);
  const chartStatusTone = chartClosedStale ? 'idle' : STATUS_TONE[dataStatus];
  // 차트 상단 우측 버튼(전체차트 · 차트설정) — 분석실/트레이딩 공통.
  const chartHeaderButtons = (
    <>
      <button
        type="button"
        aria-expanded={chartExpanded}
        onClick={() => setChartExpanded(true)}
        style={{
          minHeight: 24, padding: '0 8px', flexShrink: 0,
          border: `1px solid ${PIXEL.goldDim}`, background: PIXEL.panelAlt,
          color: PIXEL.gold, fontFamily: PIXEL_SANS, fontSize: 10.5, cursor: 'pointer',
        }}
      >
        전체차트
      </button>
      <button
        type="button"
        aria-haspopup="dialog"
        aria-expanded={chartSettingsOpen}
        data-testid="chart-settings-toggle"
        onClick={() => setChartSettingsOpen(true)}
        style={{
          minHeight: 24, padding: '0 8px', flexShrink: 0,
          border: `1px solid ${chartSettingsOpen ? PIXEL.gold : PIXEL.line}`,
          background: chartSettingsOpen ? PIXEL.panelAlt : PIXEL.bg,
          color: chartSettingsOpen ? PIXEL.gold : PIXEL.text,
          fontFamily: PIXEL_SANS, fontSize: 10.5, cursor: 'pointer',
        }}
      >
        차트설정
      </button>
    </>
  );
  return (
    <div
      data-testid="trading-console"
      className={variant === 'office' ? 'office-shell' : undefined}
      style={variant === 'office'
        ? { minWidth: 0 }
        : { display: 'flex', flexDirection: 'column', gap: 0, minWidth: 0 }}
    >
      {/* 최상단: 4시장 선택 */}
      <section aria-label="4시장 선택" data-testid="trading-market-selector" className={variant === 'office' ? 'office-market' : undefined}>
        <PixelTabs<LaneId>
          value={laneId}
          onChange={(next) => setLaneId(next)}
          tabs={visibleLanes.map((item) => ({ id: item.id, label: item.label }))}
        />
      </section>

      {/* 차트 */}
      {/* 대표 지시(2026-12-13): 차트 상단의 '◆ 자동매매 작동중 · 시장명 · 실거래/모의' 칩 줄을 없앴다.
          작동 상태는 매매일지 칸의 작동 버튼 하나로만 보여준다(4시장 공통). */}
      <div className={variant === 'office' ? 'office-chart' : undefined} style={variant === 'office' ? { minWidth: 0, display: 'flex', flexDirection: 'column' } : undefined}>
        {/* 차트 바로 위 한 줄 요약 — 종목 검색·전환에 맞춰 즉시 갱신된다. */}
      {variant === 'office' ? (
        <OfficeHero
          market={market}
          symbol={currentSymbol.symbol}
          displayName={currentSymbol.name}
          laneLabel={lane.label}
          timeframe={timeframe}
          timeframeLabel={TIMEFRAME_LABELS[timeframe]}
          summary={summary}
          rows={multiTimeframe}
          ai={aiState}
          dataStatus={dataStatus}
          session={session}
          lastUpdatedLabel={lastUpdatedLabel}
          liveQuote={liveQuote}
          holding={holdingForChart}
          positionLevels={chartPosition ? { stopPrice: chartPosition.stopPrice, targetPrices: chartPosition.targetPrices } : null}
          direction={effectiveDirection}
          currentPrice={liveQuote?.price ?? latest?.close ?? summary?.latestClose ?? null}
          chartLoading={chartLoading}
          chartFailed={chartQuery.isError}
          externalEvidence={{
            financials: financialEvidence,
            flow: flowEvidence,
            newsCount: market === 'KR' || market === 'US' || market === 'UPBIT' || market === 'BITGET' ? recentEvidence.newsTotal : null,
            disclosureCount: market === 'KR' || market === 'US' ? recentEvidence.disclosureTotal : null,
            cautionKeywords: recentEvidence.cautionKeywords,
          }}
          chartCalibration={chartCalibration}
        />
      ) : null}

      <PixelPanel
        bodyStyle={{ padding: 0 }}
      >
        {/* 차트 바로 위 헤더: 종목(분석실은 검색창) + 전체차트 + 차트설정 */}
        <div
          data-testid="chart-header"
          style={{
            display: 'flex', alignItems: 'center', gap: 6,
            padding: '3px 6px', borderBottom: `1px solid ${PIXEL.line}`, background: PIXEL.panel,
          }}
        >
          {variant === 'office' ? (
            <div style={{ position: 'relative', flex: 1, minWidth: 0 }}>
              <input
                aria-label="종목 검색"
                role="combobox"
                aria-expanded={searchOpen}
                aria-controls="office-symbol-search-results"
                aria-autocomplete="list"
                value={symbolInput}
                onFocus={(event) => { setSearchOpen(true); event.currentTarget.select(); }}
                onChange={(event) => { setSymbolInput(event.target.value); setSearchOpen(true); }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') applySymbol();
                  if (event.key === 'Escape') { event.stopPropagation(); setSearchOpen(false); setSearchText(''); }
                }}
                placeholder={`${lane.label} 종목 검색 (예: ${lane.symbol})`}
                style={{
                  width: '100%', minWidth: 0, height: 26, padding: '0 8px',
                  border: `1px solid ${PIXEL.line}`, background: PIXEL.bg, color: PIXEL.text,
                  fontFamily: PIXEL_MONO, fontSize: 11,
                }}
              />
              {symbolError ? <p role="alert" style={{ margin: '4px 0 0', fontFamily: PIXEL_MONO, fontSize: 10, color: PIXEL.red }}>{symbolError}</p> : null}
              {searchOpen ? (
                <div
                  id="office-symbol-search-results"
                  role="listbox"
                  aria-label={`${lane.label} 검색 결과`}
                  data-testid="office-symbol-search"
                  style={{
                    position: 'absolute', left: 0, right: 0, top: '100%', marginTop: 4, zIndex: 40,
                    border: `1px solid ${PIXEL.line}`, background: PIXEL.panelAlt,
                    maxHeight: 220, overflowY: 'auto', boxShadow: '0 10px 30px rgba(0,0,0,0.45)',
                  }}
                >
                  {searchText.length === 0 ? (
                    <p style={{ margin: 0, padding: '8px', fontFamily: PIXEL_MONO, fontSize: 10.5, color: PIXEL.textMuted }}>
                      종목명 또는 심볼을 입력하세요. (예: {lane.defaultName}, {lane.symbol})
                    </p>
                  ) : searchQuery.isLoading ? (
                    <p style={{ margin: 0, padding: '8px', fontFamily: PIXEL_MONO, fontSize: 10.5, color: PIXEL.textMuted }}>검색 중</p>
                  ) : searchOutcome === 'RESULTS_AVAILABLE' ? (
                    searchResults.map((item) => {
                      const rawSymbol = item.ticker ?? item.symbol ?? item.productCode;
                      const selected = currentSymbol.symbol === normalizeUnifiedSymbol(market, rawSymbol);
                      return (
                        <button
                          key={`${item.market}:${item.id}`}
                          type="button"
                          role="option"
                          aria-selected={selected}
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => selectSuggestion(item)}
                          style={{
                            width: '100%', minHeight: 34, display: 'flex', alignItems: 'center', gap: 8,
                            padding: '4px 8px', border: 'none', borderTop: `1px solid ${PIXEL.line}`,
                            background: selected ? PIXEL.bg : 'transparent', color: PIXEL.text,
                            textAlign: 'left', cursor: 'pointer',
                          }}
                        >
                          <span style={{ flex: 1, minWidth: 0, fontFamily: PIXEL_SANS, fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {item.displayName || item.koreanName || rawSymbol}
                          </span>
                          <span style={{ fontFamily: PIXEL_MONO, fontSize: 10.5, color: selected ? PIXEL.gold : PIXEL.textMuted }}>{rawSymbol}</span>
                        </button>
                      );
                    })
                  ) : (
                    <p style={{ margin: 0, padding: '8px', fontFamily: PIXEL_MONO, fontSize: 10.5, lineHeight: 1.7, color: PIXEL.textMuted }}>
                      {searchOutcome === 'NO_MATCH' ? searchEmptyText : '검색 결과를 불러오지 못했습니다.'}
                    </p>
                  )}
                </div>
              ) : null}
            </div>
          ) : (
            <span aria-hidden="true" style={{ flex: 1 }} />
          )}
          {/* 트레이딩: 전체차트 옆에 현재 종목명(아래 보유종목에서 고른 종목)을 바로 붙여 보여준다. */}
          {variant !== 'office' ? (
            <span
              data-testid="chart-header-symbol"
              style={{
                minWidth: 0, textAlign: 'center', fontFamily: PIXEL_SANS, fontSize: 13, fontWeight: 800,
                color: PIXEL.text, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
              }}
            >
              {currentSymbol.symbol.replace(/^KRW-/, '').replace(/USDT$/i, '')}
            </span>
          ) : null}
          {variant === 'office' ? chartHeaderButtons : (
            <span style={{ flex: 1, display: 'flex', justifyContent: 'flex-end', gap: 6 }}>{chartHeaderButtons}</span>
          )}
        </div>

        {/* 차트설정 — 인라인으로 내려오지 않고 팝업(모달)에서 종목·시간봉·보조지표를 고른다. */}
        {chartSettingsOpen && typeof document !== 'undefined'
          ? createPortal(
              <div
                role="presentation"
                data-testid="chart-settings-overlay"
                onClick={() => { setChartSettingsOpen(false); setSearchOpen(false); }}
                style={{
                  position: 'fixed', inset: 0, zIndex: 95, background: 'rgba(4,6,10,0.72)',
                  display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 12,
                  fontFamily: PIXEL_SANS,
                }}
              >
                <div
                  role="dialog"
                  aria-modal="true"
                  aria-label="차트 설정"
                  data-testid="chart-settings-panel"
                  onClick={(event) => event.stopPropagation()}
                  style={{
                    width: '100%', maxWidth: 540, maxHeight: '86vh', overflowY: 'auto',
                    border: `1px solid ${PIXEL.line}`, background: PIXEL.panel, color: PIXEL.text,
                    boxShadow: '0 16px 48px rgba(0,0,0,0.55)',
                  }}
                >
                  <header style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, padding: '8px 10px', borderBottom: `1px solid ${PIXEL.line}`, background: PIXEL.shell }}>
                    <strong style={{ fontFamily: PIXEL_SANS, fontSize: 12.5, fontWeight: 800, color: PIXEL.gold }}>
                      차트 설정 · {lane.label}
                    </strong>
                    <button
                      type="button"
                      data-testid="chart-settings-close"
                      onClick={() => { setChartSettingsOpen(false); setSearchOpen(false); }}
                      style={{
                        minHeight: 24, padding: '0 9px',
                        border: `1px solid ${PIXEL.line}`, background: PIXEL.bg, color: PIXEL.text,
                        fontFamily: PIXEL_SANS, fontSize: 10.5, cursor: 'pointer',
                      }}
                    >
                      닫기
                    </button>
                  </header>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 12, padding: '10px 12px 12px' }}>
                    <section>
                      <p style={{ margin: '0 0 5px', fontFamily: PIXEL_MONO, fontSize: 9.5, letterSpacing: '0.04em', color: PIXEL.textMuted }}>시간봉</p>
                      <span
                        data-testid="chart-timeframe-controls"
                        style={{ display: 'grid', gridTemplateColumns: 'repeat(8, minmax(0, 1fr))', gap: 4 }}
                      >
                        {CHART_TIMEFRAMES.map((item) => {
                          const selected = item === timeframe;
                          return (
                            <button
                              key={item}
                              type="button"
                              aria-pressed={selected}
                              data-testid={`tf-tab-${item}`}
                              onClick={() => setTimeframe(item)}
                              style={{
                                ...CHART_CONTROL_BUTTON_STYLE,
                                width: '100%',
                                minHeight: 30,
                                padding: 0,
                                fontSize: 11,
                                border: `1px solid ${selected ? PIXEL.gold : PIXEL.line}`,
                                background: selected ? PIXEL.panelAlt : PIXEL.bg,
                                color: selected ? PIXEL.gold : PIXEL.textMuted,
                              }}
                            >
                              {TIMEFRAME_LABELS[item]}
                            </button>
                          );
                        })}
                      </span>
                    </section>
                    <section>
                      <p style={{ margin: '0 0 5px', fontFamily: PIXEL_MONO, fontSize: 9.5, letterSpacing: '0.04em', color: PIXEL.textMuted }}>보조지표</p>
                      <span
                        data-testid="chart-indicator-controls"
                        style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(58px, 1fr))', gap: 4 }}
                      >
                        {([
                          { id: 'ma', label: 'MA', on: showMas, toggle: () => setShowMas((value) => !value) },
                          { id: 'bollinger', label: '볼린저', on: showBollinger, toggle: () => setShowBollinger((value) => !value) },
                          { id: 'volume', label: '거래량', on: showVolume, toggle: () => setShowVolume((value) => !value) },
                          { id: 'rsi', label: 'RSI', on: showRsi, toggle: () => setShowRsi((value) => !value) },
                          { id: 'macd', label: 'MACD', on: showMacd, toggle: () => setShowMacd((value) => !value) },
                          { id: 'obv', label: 'OBV', on: showObv, toggle: () => setShowObv((value) => !value) },
                          { id: 'supertrend', label: '슈퍼트렌드', on: showSuperTrend, toggle: () => setShowSuperTrend((value) => !value) },
                          { id: 'ichimoku', label: '일목', on: showIchimoku, toggle: () => setShowIchimoku((value) => !value) },
                          { id: 'donchian', label: '돈치안', on: showDonchian, toggle: () => setShowDonchian((value) => !value) },
                          { id: 'vwap', label: 'VWAP', on: showVwap, toggle: () => setShowVwap((value) => !value) },
                          { id: 'stochastic', label: '스토캐스틱', on: showStoch, toggle: () => setShowStoch((value) => !value) },
                          { id: 'adx', label: 'ADX', on: showAdx, toggle: () => setShowAdx((value) => !value) },
                          { id: 'atr', label: 'ATR', on: showAtr, toggle: () => setShowAtr((value) => !value) },
                          { id: 'cci', label: 'CCI', on: showCci, toggle: () => setShowCci((value) => !value) },
                          { id: 'williams-r', label: '윌리엄%R', on: showWr, toggle: () => setShowWr((value) => !value) },
                          { id: 'mfi', label: 'MFI', on: showMfi, toggle: () => setShowMfi((value) => !value) },
                          ...(market === 'BITGET' ? [{ id: 'oi', label: 'OI', on: showOi, toggle: () => setShowOi((value) => !value) }] : []),
                          { id: 'support-resistance', label: '지지/저항', on: showSupportResistance, toggle: () => setShowSupportResistance((value) => !value) },
                          { id: 'tp-sp', label: 'TP/SP', on: showTpSp, toggle: () => setShowTpSp((value) => !value) },
                        ] as const).map((item) => (
                          <button
                            key={item.id}
                            type="button"
                            aria-pressed={item.on}
                            onClick={item.toggle}
                            data-testid={`chart-indicator-${item.id}`}
                            style={{
                              ...CHART_CONTROL_BUTTON_STYLE,
                              width: '100%',
                              minHeight: 30,
                              padding: 0,
                              fontSize: 10,
                              border: `1px solid ${item.on ? PIXEL.blue : PIXEL.line}`,
                              background: item.on ? 'rgba(77,157,255,0.10)' : PIXEL.bg,
                              color: item.on ? PIXEL.blue : PIXEL.textMuted,
                            }}
                          >
                            {item.label}
                          </button>
                        ))}
                      </span>
                    </section>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }} data-testid="chart-settings-actions">
                      <span style={{ flex: 1 }}>
                        <PixelButton full tone="gold" onClick={() => { applySymbol(); setChartSettingsOpen(false); setSearchOpen(false); }}>
                          적용
                        </PixelButton>
                      </span>
                      <span style={{ flex: 1 }}>
                        <PixelButton full onClick={() => { setChartSettingsOpen(false); setSearchOpen(false); }}>
                          닫기
                        </PixelButton>
                      </span>
                    </div>
                  </div>
                </div>
              </div>,
              document.body,
            )
          : null}

        {/* 차트 위 보유종목 목록(진입 시각 순) — 헤더 아래·차트 바로 위에 두고, 종목을 누르면 차트가 그 종목으로 전환된다. */}
        {variant !== 'office' && chartHeldRows.length > 0 ? (
          <div
            data-testid="chart-active-position"
            style={{
              display: 'flex', alignItems: 'center', gap: 6,
              padding: '6px 8px', borderTop: `1px solid ${PIXEL.line}`,
              background: PIXEL.shell, fontFamily: PIXEL_SANS, fontSize: 10.5, color: PIXEL.textMuted,
            }}
          >
            {/* 최대 5종목 — 1열 5칸 균등 정렬(좁은 화면에서도 한 줄 유지) */}
            <div style={{ flex: 1, minWidth: 0, display: 'grid', gridTemplateColumns: 'repeat(5, minmax(0, 1fr))', gap: 4 }}>
              {chartHeldRows.slice(0, 5).map((item) => {
                const isCurrent = symbolKey(item.symbol) === symbolKey(currentSymbol.symbol);
                const clickable = laneId === 'FUTURES';
                return (
                  <button
                    key={item.planId}
                    type="button"
                    data-testid={isCurrent ? 'chart-active-position-current' : 'chart-active-position-other'}
                    onClick={clickable ? () => focusFuturesSymbol(item.symbol) : undefined}
                    style={{
                      padding: '3px 4px', borderRadius: 4, background: isCurrent ? 'rgba(245,197,66,0.08)' : 'transparent',
                      border: `1px solid ${isCurrent ? PIXEL.gold : PIXEL.line}`,
                      color: isCurrent ? PIXEL.gold : PIXEL.text,
                      fontFamily: PIXEL_SANS, fontSize: 10, fontWeight: 700,
                      textAlign: 'center', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
                      minWidth: 0, width: '100%',
                      cursor: clickable ? 'pointer' : 'default',
                    }}
                  >
                    {item.symbol.replace(/^KRW-/, '').replace(/USDT$/i, '')} · {item.side === 'buy' || item.side === 'long' ? '롱' : '숏'}
                  </button>
                );
              })}
            </div>
          </div>
        ) : null}

        <div style={{ minHeight: 180, padding: 4, background: '#ffffff' }}>
          {chartQuery.isLoading && candles.length === 0 ? (
            <ChartNotice text="차트 불러오는 중" tone="idle" />
          ) : chartQuery.isError && candles.length < 2 ? (
            <ChartNotice
              text="차트를 다시 불러오는 중입니다."
              tone="idle"
              action={<PixelButton onClick={() => void chartQuery.refetch()}>지금 다시 시도</PixelButton>}
            />
          ) : candles.length === 0 ? (
            <ChartNotice text="표시할 캔들이 없습니다. 심볼과 시간봉을 확인하세요." tone="idle" />
          ) : (
            <>
              {/* 일시적인 갱신 실패로 이미 받아 둔 차트를 지우지 않는다. 마지막 정상 봉을
                  그대로 보여주되, 최신이 아니라는 사실과 재시도 버튼을 함께 표시한다. */}
              {chartQuery.isError ? (
                <div
                  role="alert"
                  data-testid="chart-refresh-error"
                  style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'center', gap: 8, padding: '6px 8px', borderBottom: `1px solid ${PIXEL.line}`, background: PIXEL.panelAlt, fontFamily: PIXEL_SANS, fontSize: 11, color: PIXEL.textMuted }}
                >
                  <span>새 차트를 받는 중입니다 · 마지막 정상 봉 기준 표시 중</span>
                  <PixelButton onClick={() => void chartQuery.refetch()}>지금 다시 시도</PixelButton>
                </div>
              ) : null}
              <PriceChart
                candles={candles}
                visibleMas={showMas ? undefined : []}
                bollinger={showBollinger ? bollinger : undefined}
                overlays={chartOverlays}
                showVolume={showVolume}
                height={variant === 'office' ? 280 : 180}
                resetKey={`${market}:${currentSymbol.symbol}:${timeframe}`}
                priceLines={chartLinesWithLevels}
                markers={chartMarkers}
                timeZone={chartMarketTimeZone(market)}
                pricePrecision={chartPricePrecision(market, latest?.close ?? null)}
                visibleBars={120}
                livePrice={liveChartPrice}
              />
              {showRsi && rsiSeries ? <RsiChart candles={candles} rsi={rsiSeries} height={92} resetKey={`${market}:${currentSymbol.symbol}:${timeframe}`} visibleBars={120} timeZone={chartMarketTimeZone(market)} /> : null}
              {showMacd && macdSeries ? <MacdChart candles={candles} macd={macdSeries} height={92} resetKey={`${market}:${currentSymbol.symbol}:${timeframe}`} visibleBars={120} timeZone={chartMarketTimeZone(market)} /> : null}
              {showObv && obvSeries ? <ObvChart candles={candles} obv={obvSeries} height={92} resetKey={`${market}:${currentSymbol.symbol}:${timeframe}`} visibleBars={120} timeZone={chartMarketTimeZone(market)} /> : null}
              {studyCharts}
            </>
          )}
          {/* OI는 캔들 로딩·실패와 무관하게 따로 보여준다(선물 차트의 핵심 보조지표). */}
          {showOi && market === 'BITGET' ? (
            <div data-testid="oi-chart-panel" style={{ borderTop: `1px solid ${PIXEL.line}` }}>
              <div style={{ padding: '2px 8px', fontFamily: PIXEL_MONO, fontSize: 9.5, color: PIXEL.textMuted }}>
                OI 추이 · 선물 미결제약정 (2분 간격{oiHistoryPoints.length >= 2 ? ' · 최근 72시간' : ''})
              </div>
              {oiHistoryPoints.length >= 2 ? (
                <OiChart points={oiHistoryPoints} height={92} timeZone={chartMarketTimeZone(market)} />
              ) : (
                <div style={{ padding: '10px 8px', fontFamily: PIXEL_SANS, fontSize: 11, color: PIXEL.textMuted }}>
                  OI 이력 수집 중입니다(2분마다 자동 수집, 현재 {oiHistoryPoints.length}개 표본). 표본이 2개 이상 쌓이면 그래프가 표시됩니다.
                </div>
              )}
            </div>
          ) : null}
        </div>

        <div data-testid="chart-status-row" style={{ display: 'flex', flexDirection: 'column', flexWrap: 'wrap', justifyContent: 'center', alignItems: 'center', gap: 2, padding: '3px 6px', borderTop: `1px solid ${PIXEL.line}`, fontFamily: PIXEL_MONO, fontSize: 10.5, color: PIXEL.textMuted, textAlign: 'center' }}>
          {/* 트레이딩 탭: 현재가를 맨 위에 둔다 — 코인은 거래소 공개 웹소켓으로 0.25초 단위 갱신(주식은 8초 폴링). */}
          {variant === 'trading' ? (
            <span data-testid="chart-live-price">
              현재가{' '}
              <span style={{ color: PIXEL.text, fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}>
                {liveQuote?.price != null
                  ? formatChartPrice(liveQuote.price, market)
                  : latest?.close != null ? formatChartPrice(latest.close, market) : '—'}
              </span>
              {liveQuote?.changePercent != null ? (
                <span style={{ color: liveQuote.changePercent >= 0 ? PIXEL.green : PIXEL.red, fontVariantNumeric: 'tabular-nums' }}>
                  {' '}{formatChartPercent(liveQuote.changePercent)}
                </span>
              ) : null}
              {liveQuote?.ageLabel ? <span style={{ color: PIXEL.gold }}> · {liveQuote.ageLabel}</span> : null}
            </span>
          ) : null}
          {/* 트레이딩 탭: 상황 요약을 먼저(위), '평단 대비'는 그 아래에 둔다(대표 지시 2026-12-19). */}
          {variant === 'trading' && summary ? (
            <span data-testid="chart-brief" style={{ color: PIXEL.text, fontWeight: 700 }}>
              {tradingBriefLine(TIMEFRAME_LABELS[timeframe], summary)}
            </span>
          ) : null}
          {(() => {
            const avg = holdingForChart?.averageEntryPrice ?? null;
            const cur = liveQuote?.price ?? latest?.close ?? null;
            if (avg == null || avg <= 0 || cur == null) return <span data-testid="chart-vs-avg">평단 대비 —</span>;
            // 보유의 실제 방향(숏/롱)을 최우선으로 쓰고, 없으면 분석 모드 방향을 쓴다.
            const side = holdingSideOf(holdingForChart, effectiveDirection === 'short' ? 'short' : 'long');
            const leverage = holdingLeverageOf(holdingForChart);
            const result = holdingReturnPercent({ side, averageEntryPrice: avg, price: cur, leverage });
            const pct = result.leveragedPercent;
            if (pct == null) return <span data-testid="chart-vs-avg">평단 대비 —</span>;
            return (
              <span data-testid="chart-vs-avg" style={{ color: pct >= 0 ? PIXEL.green : PIXEL.red }}>
                평단 대비 {formatChartPercent(pct)}
                {result.leverageApplied ? <span style={{ color: PIXEL.gold }}> ×{leverage}</span> : null}
              </span>
            );
          })()}
        </div>

        {/* 정밀분석 결과 한 줄 — 값이 있을 때만 표시하고 닫을 수 있다. */}
        {analysisNote ? (
          <div
            role="status"
            data-testid="chart-analysis-note"
            style={{
              display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8,
              padding: '3px 6px', borderTop: `1px solid ${PIXEL.line}`, background: PIXEL.panelAlt,
              fontFamily: PIXEL_MONO, fontSize: 10.5, color: PIXEL.text,
            }}
          >
            <span>{analysisNote}</span>
            <button
              type="button"
              onClick={() => setAnalysisNote(null)}
              style={{
                border: `1px solid ${PIXEL.line}`, background: PIXEL.bg, color: PIXEL.textMuted,
                fontFamily: PIXEL_SANS, fontSize: 10, padding: '2px 7px', cursor: 'pointer',
              }}
            >
              닫기
            </button>
          </div>
        ) : null}

      </PixelPanel>
        {/* AI 생중계 — 차트 바로 아래 붙은 접힌 기록 목록. */}
        {variant === 'office' ? (
          <LiveFeedPanel
            embedded
            lines={feedLines}
            contextLabel={`${formatAssetLabel(currentSymbol.name, currentSymbol.symbol)} · ${TIMEFRAME_LABELS[timeframe]}`}
          />
        ) : null}
      </div>

      {/* 사무실 탭: 차트 아래에 평면도가 들어온다 */}
      {variant === 'office' && middleSlot ? <div className="office-slot">{middleSlot}</div> : null}

      {/* 대시보드 · 자동매매 간단 설정은 트레이딩 탭 전용 */}
      {variant === 'trading' ? (
        <>
          {notice ? (
            <p
              role="status"
              data-testid="trading-notice"
              style={{ margin: '0 0 6px', padding: '6px 8px', border: `1px solid ${PIXEL.line}`, background: PIXEL.shell, fontFamily: PIXEL_SANS, fontSize: 11, lineHeight: 1.5, color: PIXEL.text }}
            >
              {notice}
            </p>
          ) : null}
          <TradingDashboard
            running={laneRunning}
            runBusy={runBusy}
            statusLoading={statusQuery.isLoading}
            capitalKrw={
              (policy as unknown as { maxAssetClassKrw?: Record<string, number> } | null)?.maxAssetClassKrw?.[lane.policyKey]
              ?? policy?.totalCapitalKrw ?? null
            }
            marketLabel={lane.label}
            candles={candles ?? []}
            onToggleRun={() => void toggleRun()}
            onOpenSettings={onOpenAutoTrading}
            blocked={Boolean(policy?.emergencyStopped || policy?.newEntriesStopped)}
            onResumed={() => { void statusQuery.refetch(); }}
            futures={laneId === 'FUTURES'}
            gridSlot={laneId === 'FUTURES' ? (
              <FuturesGridPositions part="summary" />
            ) : undefined}
            holdingsSlot={laneId === 'FUTURES' ? (
              <FuturesGridPositions
                part="holdings"
                onSelectSymbol={focusFuturesSymbol}
                onPositions={setGridHeldSymbols}
              />
            ) : undefined}
            runControlSlot={(
              <MarketRunControls
                running={laneRunning}
                statusLoading={!status}
                blocked={Boolean(policy?.emergencyStopped || policy?.newEntriesStopped)}
                market={lane.policyKey}
                laneLabel={lane.label}
                onChanged={() => { void statusQuery.refetch(); void activePositionsQuery.refetch(); }}
              />
            )}
            capitalSharePercent={policy?.maxAssetPercent ?? null}
            policyLeverage={policy?.bitgetLeverage ?? null}
            marketKey={lane.policyKey}
            hidePositionsBlock={laneId === 'FUTURES'}
            onSelectSymbol={laneId === 'FUTURES' ? focusFuturesSymbol : undefined}
            unrealizedPnl={laneId === 'FUTURES' ? gridUnrealizedPnl : undefined}
          />
          {/* 자동매매 제어는 화면 맨 아래 한 곳, 버튼 1개로 통일했다. */}
        </>
      ) : null}

      {/* 분석실: 판단·근거를 한 섹션으로 합친다(PC는 오른쪽 열, 모바일은 차트 아래 연속 스크롤). 생중계는 차트 아래 붙음. */}
      {variant === 'office' ? (
        <>
          <div className="office-sec-combined">
          <LiveAgentConsole
            market={market}
            symbol={currentSymbol.symbol}
            displayName={currentSymbol.name}
            laneLabel={lane.label}
            contextLabel={`${formatAssetLabel(currentSymbol.name, currentSymbol.symbol)} · ${TIMEFRAME_LABELS[timeframe]}`}
            ai={aiState}
            summary={summary}
            dataStatus={dataStatus}
            session={session}
            lastUpdatedLabel={lastUpdatedLabel}
            liveQuote={liveQuote}
            holding={holdingForChart}
            positionLevels={chartPosition ? { stopPrice: chartPosition.stopPrice, targetPrices: chartPosition.targetPrices } : null}
            direction={effectiveDirection}
            showDirectionToggle={directionEditable}
            onDirectionChange={setDirection}
            timeframe={timeframe}
            timeframeLabel={TIMEFRAME_LABELS[timeframe]}
            rows={multiTimeframe}
            currentPrice={liveQuote?.price ?? latest?.close ?? summary?.latestClose ?? null}
            chartLoading={chartLoading}
            chartFailed={chartQuery.isError}
            volumeRatioMissing={latestVolumeMissing}
            livePrice={liveQuote?.price ?? null}
            expertReads={expertReads}
            onSelectTimeframe={setTimeframe}
            externalEvidence={{
              financials: financialEvidence,
              flow: flowEvidence,
              newsCount: market === 'KR' || market === 'US' || market === 'UPBIT' || market === 'BITGET' ? recentEvidence.newsTotal : null,
              disclosureCount: market === 'KR' || market === 'US' ? recentEvidence.disclosureTotal : null,
              cautionKeywords: recentEvidence.cautionKeywords,
            }}
            newsEvidence={{
              supported: true,
              loading: stockNewsQuery.isLoading || stockDisclosuresQuery.isLoading || (coinEvidenceEnabled && cryptoNewsQuery.isLoading),
              failed: stockNewsQuery.isError || stockDisclosuresQuery.isError || (coinEvidenceEnabled && cryptoNewsQuery.isError),
              news: recentEvidence.news,
              disclosures: recentEvidence.disclosures,
            }}
            chartCalibration={chartCalibration}
          />
          </div>
        </>
      ) : null}

      {/* 전체 차트 — 예전 화면으로 가지 않고, 이 팝업에서 차트만 크게 보여준다. */}
      {chartExpanded && typeof document !== 'undefined'
        ? createPortal(
            <div
              role="dialog"
              aria-modal="true"
              aria-label="전체 차트"
              data-testid="full-chart-modal"
              style={{
                position: 'fixed',
                inset: 0,
                zIndex: 90,
                display: 'flex',
                flexDirection: 'column',
                background: 'rgba(4,6,10,0.97)',
                color: PIXEL.text,
                fontFamily: PIXEL_SANS,
              }}
            >
              <header
                style={{
                  flexShrink: 0,
                  display: 'flex',
                  flexWrap: 'nowrap',
                  alignItems: 'center',
                  gap: 4,
                  overflowX: 'auto',
                  padding: '6px 8px',
                  borderBottom: `1px solid ${PIXEL.line}`,
                  background: PIXEL.shell,
                }}
              >
                <button
                  type="button"
                  onClick={() => setChartExpanded(false)}
                  style={{
                    minHeight: 24,
                    flexShrink: 0,
                    padding: '0 8px',
                    border: `1px solid ${PIXEL.line}`,
                    background: PIXEL.panel,
                    color: PIXEL.text,
                    fontFamily: PIXEL_SANS,
                    fontSize: 11,
                    cursor: 'pointer',
                    whiteSpace: 'nowrap',
                  }}
                >
                  닫기
                </button>
                <strong style={{ flex: 1, minWidth: 0, fontSize: 13, color: PIXEL.text, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {formatAssetLabel(currentSymbol.name, currentSymbol.symbol)}
                </strong>
                <button
                  type="button"
                  aria-haspopup="dialog"
                  aria-expanded={chartSettingsOpen}
                  data-testid="full-chart-settings-toggle"
                  onClick={() => setChartSettingsOpen(true)}
                  style={{
                    minHeight: 24,
                    flexShrink: 0,
                    padding: '0 8px',
                    border: `1px solid ${PIXEL.line}`,
                    background: PIXEL.panel,
                    color: PIXEL.text,
                    fontFamily: PIXEL_SANS,
                    fontSize: 11,
                    cursor: 'pointer',
                    whiteSpace: 'nowrap',
                  }}
                >
                  차트설정
                </button>
              </header>
              <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: 6, display: 'flex', flexDirection: 'column', background: '#ffffff' }}>
                {chartQuery.isError && candles.length >= 2 ? (
                  <div
                    role="alert"
                    style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'center', gap: 8, padding: '4px 8px', borderBottom: `1px solid ${PIXEL.line}`, background: PIXEL.panelAlt, fontFamily: PIXEL_SANS, fontSize: 11, color: PIXEL.textMuted }}
                  >
                    <span>새 차트를 받는 중입니다 · 마지막 정상 봉 기준 표시 중</span>
                    <PixelButton onClick={() => void chartQuery.refetch()}>지금 다시 시도</PixelButton>
                  </div>
                ) : null}
                {candles.length === 0 ? (
                  <ChartNotice text={chartLoading ? '차트 불러오는 중' : '표시할 캔들이 없습니다. 심볼과 시간봉을 확인하세요.'} tone="idle" />
                ) : (
                  <PriceChart
                    candles={candles}
                    visibleMas={showMas ? undefined : []}
                    bollinger={showBollinger ? bollinger : undefined}
                    overlays={chartOverlays}
                    showVolume={showVolume}
                    height={Math.max(200, (viewportHeight || 720) - 112 - (showRsi ? 98 : 0) - (showMacd ? 98 : 0) - (showObv ? 98 : 0) - (activeStudyCount * 114) - (showOi && market === 'BITGET' && oiHistoryPoints.length >= 2 ? 118 : 0))}
                    resetKey={`${market}:${currentSymbol.symbol}:${timeframe}`}
                    priceLines={chartLinesWithLevels}
                    markers={chartMarkers}
                    timeZone={chartMarketTimeZone(market)}
                    pricePrecision={chartPricePrecision(market, latest?.close ?? null)}
                    visibleBars={120}
                    livePrice={liveChartPrice}
                  />
                )}
                {candles.length > 0 && showRsi && rsiSeries ? <RsiChart candles={candles} rsi={rsiSeries} height={92} resetKey={`${market}:${currentSymbol.symbol}:${timeframe}`} visibleBars={120} timeZone={chartMarketTimeZone(market)} /> : null}
                {candles.length > 0 && showMacd && macdSeries ? <MacdChart candles={candles} macd={macdSeries} height={92} resetKey={`${market}:${currentSymbol.symbol}:${timeframe}`} visibleBars={120} timeZone={chartMarketTimeZone(market)} /> : null}
                {candles.length > 0 && showObv && obvSeries ? <ObvChart candles={candles} obv={obvSeries} height={92} resetKey={`${market}:${currentSymbol.symbol}:${timeframe}`} visibleBars={120} timeZone={chartMarketTimeZone(market)} /> : null}
                {studyCharts}
                {showOi && market === 'BITGET' ? (
                  <div data-testid="oi-chart-panel-full" style={{ borderTop: `1px solid ${PIXEL.line}`, flexShrink: 0 }}>
                    <div style={{ padding: '2px 8px', fontFamily: PIXEL_MONO, fontSize: 9.5, color: PIXEL.textMuted }}>
                      OI 추이 · 선물 미결제약정 (2분 간격{oiHistoryPoints.length >= 2 ? ' · 최근 72시간' : ''})
                    </div>
                    {oiHistoryPoints.length >= 2 ? (
                      <OiChart points={oiHistoryPoints} height={92} timeZone={chartMarketTimeZone(market)} />
                    ) : (
                      <div style={{ padding: '10px 8px', fontFamily: PIXEL_SANS, fontSize: 11, color: PIXEL.textMuted }}>
                        OI 이력 수집 중입니다(2분마다 자동 수집, 현재 {oiHistoryPoints.length}개 표본).
                      </div>
                    )}
                  </div>
                ) : null}
              </div>
              <footer
                style={{
                  flexShrink: 0,
                  padding: '6px 10px',
                  borderTop: `1px solid ${PIXEL.line}`,
                  fontFamily: PIXEL_MONO,
                  fontSize: 10.5,
                  color: PIXEL.textMuted,
                  textAlign: 'center',
                }}
              >
                드래그로 옆으로 이동 · 휠·핀치로 확대·축소 (위아래 고정) · ESC 로 닫기
              </footer>
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}

/**
 * AGENT CONSOLE — 선택 종목 기준 종합분석.
 * 표시 규칙:
 * - 제목은 '종합분석' 하나만 둔다(전체/분석/점검 필터, 접기 버튼 없음).
 * - 리스트는 위에서 아래로 흐른다(오래된 줄이 위, 새 줄이 아래). 새 줄이 오면 아래로 따라간다.
 * - 줄 모양은 "AI · 5분봉 MA20 47,592 아래로 눌려 있어요" 처럼 한 줄로 읽힌다.
 * - 서버 운영 상태 줄(baseLines)은 종목과 무관하므로 여기에 섞지 않는다.
 */
const CONSOLE_SPEAKER = 'AI';

/**
 * 문장 끝(마침표·물음표·느낌표) 뒤에서 줄을 나눈다.
 * 부가설명이 한 줄로 이어지면 읽기 어려워 4시장 모두 같은 규칙으로 줄바꿈한다.
 */
function sentenceLines(text: string): string[] {
  const source = String(text ?? '').trim();
  if (!source) return [''];
  const lines: string[] = [];
  let start = 0;
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (char !== '.' && char !== '!' && char !== '?') continue;
    const next = source[index + 1] ?? '';
    if (next !== '' && !/\s/.test(next)) continue; // 소수점(0.041)은 자르지 않는다
    const piece = source.slice(start, index + 1).trim();
    if (piece) lines.push(piece);
    start = index + 1;
  }
  const tail = source.slice(start).trim();
  if (tail) lines.push(tail);
  return lines.length > 0 ? lines : [source];
}

/** 값 옆에 첫 문장을 붙이고, 마침표 뒤 문장은 새 줄로 표시한다. */
function ReadText({ text }: { text: string }) {
  const lines = sentenceLines(text);
  return (
    <>
      {lines.map((line, index) => (
        <span key={index} style={{ display: index === 0 ? 'inline' : 'block', marginTop: index === 0 ? 0 : 2 }}>
          {line}
        </span>
      ))}
    </>
  );
}

/** 공시·뉴스 목록을 화면 중앙 팝업으로 보여준다. 항목을 누르면 요약, 원문 보기로 이동. */
function EvidenceModal({
  market,
  open,
  onClose,
  loading,
  failed,
  disclosures,
  news,
}: {
  market: AnalysisMarket;
  open: boolean;
  onClose: () => void;
  loading: boolean;
  failed: boolean;
  disclosures: EvidenceBundle['disclosures'];
  news: EvidenceBundle['news'];
}) {
  const [selected, setSelected] = useState<string | null>(null);
  useEffect(() => { if (open) setSelected(null); }, [open]);
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);
  if (!open || typeof document === 'undefined') return null;
  const isCoin = market === 'UPBIT' || market === 'BITGET';
  const rows = [
    ...disclosures.map((item, index) => ({ key: `d:${item.atMs}:${index}`, item, kindLabel: '공시' })),
    ...news.map((item, index) => ({ key: `n:${item.atMs}:${index}`, item, kindLabel: isCoin ? '뉴스·소셜' : '뉴스' })),
  ];
  return createPortal(
    <div
      role="presentation"
      data-testid="evidence-modal-overlay"
      onClick={onClose}
      style={{
        position: 'fixed', inset: 0, zIndex: 95, background: 'rgba(4,6,10,0.72)',
        display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 12,
      }}
    >
      <div
        data-testid="evidence-modal"
        role="dialog"
        aria-modal="true"
        aria-label="관련 소식"
        onClick={(event) => event.stopPropagation()}
        style={{
          width: '100%', maxWidth: 420, maxHeight: '78vh', overflowY: 'auto',
          border: `1px solid ${PIXEL.line}`, background: PIXEL.panel, color: PIXEL.text,
          fontFamily: PIXEL_MONO, fontSize: 10.5,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, padding: '7px 10px', borderBottom: `1px solid ${PIXEL.line}`, background: PIXEL.shell }}>
          <strong style={{ fontSize: 11, color: PIXEL.gold }}>
            {isCoin ? '최근 3일 코인 소식' : '최근 3일 뉴스 · 공시'}
          </strong>
          <button
            type="button"
            data-testid="evidence-modal-close"
            onClick={onClose}
            style={{
              minHeight: 24, padding: '0 8px', cursor: 'pointer',
              border: `1px solid ${PIXEL.line}`, background: PIXEL.bg, color: PIXEL.text,
              fontFamily: PIXEL_SANS, fontSize: 10.5,
            }}
          >
            닫기
          </button>
        </div>
        <div style={{ padding: 8, display: 'grid', gap: 6 }}>
          {rows.length === 0 ? (
            <p data-testid="evidence-modal-empty" style={{ margin: 0, padding: '8px 4px', textAlign: 'center', color: PIXEL.textMuted }}>
              {loading
                ? '최근 3일 관련 소식을 불러오는 중입니다.'
                : failed
                  ? '최근 3일 관련 소식을 불러오지 못했습니다.'
                  : isCoin
                    ? '최근 3일 이내 관련 뉴스·소셜 소식이 없습니다.'
                    : '최근 3일 이내 관련 공시·뉴스가 없습니다.'}
            </p>
          ) : rows.map(({ key, item, kindLabel }) => {
            const active = selected === key;
            return (
              <div key={key} style={{ border: `1px solid ${PIXEL.line}`, background: PIXEL.bg }}>
                <button
                  type="button"
                  data-testid="evidence-modal-item"
                  aria-expanded={active}
                  onClick={() => setSelected(active ? null : key)}
                  style={{
                    width: '100%', textAlign: 'left', padding: '6px 8px', cursor: 'pointer',
                    border: 'none', background: 'transparent', color: PIXEL.text,
                    fontFamily: PIXEL_MONO, fontSize: 10.5, lineHeight: 1.55, wordBreak: 'break-word',
                  }}
                >
                  <span style={{ color: PIXEL.gold, marginRight: 6 }}>{kindLabel}</span>
                  {item.title}
                  <span style={{ color: PIXEL.textMuted }}> · {item.dateLabel} · {item.source}</span>
                </button>
                {active ? (
                  <div data-testid="evidence-modal-summary" style={{ padding: '6px 8px', borderTop: `1px solid ${PIXEL.line}`, color: PIXEL.textMuted, lineHeight: 1.6 }}>
                    <p style={{ margin: 0, color: PIXEL.text }}>
                      {item.summary
                        ? <ReadText text={item.summary} />
                        : '제공처가 별도 요약을 주지 않아 제목·출처만 표시합니다. 세부 내용은 원문에서 확인하세요.'}
                    </p>
                    {item.url ? (
                      <a
                        data-testid="evidence-modal-link"
                        href={item.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        style={{ display: 'inline-block', marginTop: 6, color: PIXEL.gold, textDecoration: 'underline' }}
                      >
                        원문 보기 →
                      </a>
                    ) : null}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      </div>
    </div>,
    document.body,
  );
}

/** 생중계 경과 시간 — 실제 시계 기준으로만 표시한다(없으면 '상태'). */
function liveAgeText(nowMs: number, at: number | null): string {
  if (at == null) return '상태';
  const sec = Math.max(0, Math.floor((nowMs - at) / 1000));
  if (sec < 5) return '방금';
  if (sec < 60) return `${sec}초 전`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}분 전`;
  return `${Math.floor(min / 60)}시간 전`;
}

/** AI 생중계 — 차트 갱신·해설·1분 스냅샷이 실시간으로 이어지는 생중계 피드(주문 지시 아님). */
function LiveFeedPanel({
  lines,
  contextLabel,
  embedded = false,
}: {
  lines: AgentFeedLine[];
  contextLabel: string;
  embedded?: boolean;
}) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  useEffect(() => {
    // 생중계는 항상 최신 줄이 보여야 한다(목록은 시간순이라 맨 아래로 내린다).
    const node = scrollRef.current;
    if (!node) return;
    node.scrollTop = node.scrollHeight;
  }, [lines.length]);
  const newest = lines.length > 0 ? lines[lines.length - 1] : null;
  const body = (
    <div
      data-testid="ai-live-feed"
      data-embedded={embedded ? 'true' : undefined}
      className="office-feed"
      style={{ minWidth: 0, background: PIXEL.panel }}
    >
      <div className="office-feed-head">
        <span className="office-feed-title">
          <span className="office-feed-dot" aria-hidden="true" />
          AI 생중계
        </span>
        <span className="office-feed-live" data-testid="ai-live-meta">
          LIVE · {newest ? `최근 갱신 ${liveAgeText(nowMs, newest.at)}` : '대기 중'} · 기록 {lines.length}건
        </span>
        <span className="office-feed-context">{contextLabel}</span>
      </div>
      {newest ? (
        <div className="office-feed-now" data-testid="ai-live-now">
          <span className="office-feed-now-label">지금 발언</span>
          <span className="office-feed-now-text">
            <span className="office-feed-speaker">{CONSOLE_SPEAKER}</span>
            {newest.text}
          </span>
        </div>
      ) : null}
      <div ref={scrollRef} className="office-feed-body" style={{ maxHeight: embedded ? 260 : 300, overflowY: 'auto' }}>
        {lines.length === 0 ? (
          <p className="office-feed-empty">아직 기록이 없습니다. 차트가 갱신되면 여기에 쌓입니다.</p>
        ) : (
          <ul className="office-feed-list">
            {lines.map((line) => (
              <li key={line.id} className="office-feed-item">
                <span className="office-feed-text">
                  <span className="office-feed-speaker">{CONSOLE_SPEAKER}</span>
                  {line.text}
                </span>
                <span className="office-feed-time">
                  {line.at == null ? '상태' : `${clockText(new Date(line.at).toISOString())} · ${liveAgeText(nowMs, line.at)}`}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
  if (embedded) return body;
  return (
    <div style={{ minWidth: 0 }}>
      <PixelPanel title={null} bodyStyle={{ padding: 0 }}>
        {body}
      </PixelPanel>
    </div>
  );
}

function useStoredSelection(): AnalysisSelection | null {
  const [stored, setStored] = useState<AnalysisSelection | null>(() => readStoredSelection());
  useEffect(() => {
    const update = () => setStored(readStoredSelection());
    update();
    window.addEventListener('storage', update);
    window.addEventListener('sa-analysis-selection-updated', update);
    return () => {
      window.removeEventListener('storage', update);
      window.removeEventListener('sa-analysis-selection-updated', update);
    };
  }, []);
  return stored;
}

/** 같은 시장·심볼이면 신호검색기 위원회 합의를 그대로 쓴다. */
function committeeForSelection(
  selection: AnalysisSelection | null,
  market: AnalysisMarket,
  symbol: string,
): AnalysisSelection['committee'] | null {
  return selection?.committee
    && selection.market === market
    && selection.ticker.replace(/^KRW-/u, '').toUpperCase() === symbol.replace(/^KRW-/u, '').toUpperCase()
    ? selection.committee
    : null;
}

function aiStateLabels(ai: { status: 'idle' | 'loading' | 'ok' | 'error'; provider: string | null; model: string | null }) {
  const label = ai.status === 'loading'
    ? 'AI 해설 생성 중'
    : ai.status === 'error'
      ? 'AI 해설 실패'
      : ai.status === 'ok'
        ? `AI ${ai.provider ?? '—'}${ai.model ? `/${ai.model}` : ''}`
        : 'AI 대기';
  const tone: 'ok' | 'warn' | 'error' | 'idle' = ai.status === 'ok'
    ? 'ok' : ai.status === 'error' ? 'error' : ai.status === 'loading' ? 'warn' : 'idle';
  return { label, tone };
}

/**
 * 분석실 결론 카드 — 맨 위 한 장에서 현재가·등락·방향·신호·신뢰도·한 줄 판단을 먼저 읽는다.
 * 나머지 지표는 아래 한 줄 칩으로 접어 중복을 없앴다.
 */
function OfficeHero({
  market,
  symbol,
  displayName,
  laneLabel,
  timeframe,
  timeframeLabel,
  summary,
  rows,
  ai,
  dataStatus,
  session,
  lastUpdatedLabel,
  liveQuote,
  holding,
  positionLevels,
  direction,
  currentPrice,
  chartLoading,
  chartFailed,
  externalEvidence,
  chartCalibration,
}: {
  market: AnalysisMarket;
  symbol: string;
  displayName: string;
  laneLabel: string;
  timeframe: UnifiedChartTimeframe;
  timeframeLabel: string;
  summary: ChartBoardSummary | null;
  rows: TimeframeRow[];
  ai: { status: 'idle' | 'loading' | 'ok' | 'error'; provider: string | null; model: string | null };
  dataStatus: ChartDataStatus;
  session: MarketSession;
  lastUpdatedLabel: string;
  liveQuote: { price: number | null; changePercent: number | null; updatedAt: string | null; ageLabel: string | null } | null;
  holding?: FloorHolding | null;
  positionLevels?: { stopPrice: number | null; targetPrices: number[] } | null;
  direction: TradeDirection;
  currentPrice: number | null;
  chartLoading: boolean;
  chartFailed: boolean;
  externalEvidence: {
    financials: FinancialEvidence | null;
    flow: FlowEvidence[] | null;
    newsCount: number | null;
    disclosureCount: number | null;
    cautionKeywords: string[];
  };
  chartCalibration?: ChartCalibrationPayload;
}) {
  const storedSelection = useStoredSelection();
  const selectionCommittee = committeeForSelection(storedSelection, market, symbol);
  const holdingSide: HoldingSide = holdingSideOf(holding, direction === 'short' ? 'short' : 'long');
  const holdingLeverage = holdingLeverageOf(holding);
  const opinionHolding = useMemo(() => (holding
    ? {
        averageEntryPrice: holding.averageEntryPrice,
        quantity: holding.quantity,
        side: holdingSide,
        leverage: holdingLeverage,
      }
    : null), [holding, holdingSide, holdingLeverage]);
  const calibratedVerdict = useMemo(
    () => applyChartVerdictCalibration(rows, aggregateTimeframeVerdict(rows), chartCalibration),
    [rows, chartCalibration],
  );
  const opinion = useMemo(() => buildComprehensiveOpinion({
    market,
    timeframe,
    timeframeLabel,
    summary,
    rows,
    verdict: calibratedVerdict,
    currentPrice,
    holding: opinionHolding,
    evidence: { ...externalEvidence, committee: selectionCommittee },
    direction,
  }), [market, timeframe, timeframeLabel, summary, rows, calibratedVerdict, currentPrice, opinionHolding, externalEvidence, selectionCommittee, direction]);
  const htfVerdict = useMemo(() => higherTimeframeVerdict(rows), [rows]);
  const staleBecauseClosed = session.open === false && (dataStatus === 'stale' || dataStatus === 'delayed');
  const statusText = staleBecauseClosed ? `장 마감 · ${DATA_STATUS_TEXT[dataStatus]}` : DATA_STATUS_TEXT[dataStatus];
  const aiInfo = aiStateLabels(ai);
  const price = liveQuote?.price ?? currentPrice ?? summary?.latestClose ?? null;
  const changePct = liveQuote?.changePercent ?? summary?.changePercent ?? null;
  const toneColor = (tone: string) =>
    tone === 'ok' ? PIXEL.green : tone === 'error' ? PIXEL.red : tone === 'warn' ? PIXEL.gold : PIXEL.textMuted;
  const trendTone = summary
    ? (direction === 'short' ? directionTrendTone(summary.trend, 'short') : (summary.trend === '상승' ? 'ok' : summary.trend === '하락' ? 'error' : 'idle'))
    : 'idle';
  const signalTone = summary
    ? (direction === 'short' ? directionSignalTone(summary.signal, 'short') : SIGNAL_TONE[summary.signal])
    : 'idle';
  const signalLabel = summary
    ? (direction === 'short' ? directionSignalLabel(summary.signal, 'short') : SIGNAL_LABEL[summary.signal])
    : '—';
  const bias = summary ? directionBiasLabel(summary.trend, direction) : null;
  const reason = chartLoading
    ? '차트 데이터를 확인하는 중입니다.'
    : chartFailed
      ? '차트 연결 오류로 판단을 만들 수 없습니다.'
      : '캔들이 2개 미만이라 판단을 만들지 않습니다. 심볼과 시간봉을 확인하세요.';
  const htfColor = htfVerdict.verdict === '상승 우위' ? PIXEL.green : htfVerdict.verdict === '하락 우위' ? PIXEL.red : PIXEL.gold;
  const htfText = `${scoreText(htfVerdict.score)}${htfVerdict.used > 0 ? ` · 합의 ${htfVerdict.agreementPercent}%` : ''}`;
  return (
    <section data-testid="office-hero" className="office-strip" aria-label="한 줄 요약">
      <span className="office-strip-symbol">
        {direction === 'short' ? '숏 ' : ''}{formatAssetLabel(displayName, symbol)}
      </span>
      <strong className="office-strip-price">{price != null ? formatChartPrice(price, market) : '가격 확인 불가'}</strong>
      {changePct != null ? (
        <span className="office-strip-change" style={{ color: changePct >= 0 ? PIXEL.green : PIXEL.red }}>
          {formatChartPercent(changePct)}
        </span>
      ) : null}
      {liveQuote?.ageLabel ? <span className="office-strip-live">{liveQuote.ageLabel}</span> : null}
      <span className="office-strip-sep" aria-hidden="true" />
      {summary ? (
        <>
          <span className="office-strip-tag" style={{ color: toneColor(trendTone) }}>추세 {summary.trend}</span>
          <span className="office-strip-tag" style={{ color: toneColor(signalTone) }}>신호 {signalLabel}</span>
          <strong className="office-strip-action" style={{ color: toneColor(opinion.actionTone) }}>{opinion.actionLabel}</strong>
          <span className="office-strip-headline" title={opinion.headline}>{opinion.headline.replace(/\s*\n\s*/g, ' ')}</span>
        </>
      ) : (
        <>
          <strong className="office-strip-action" style={{ color: PIXEL.textMuted }}>판단 보류</strong>
          <span className="office-strip-headline">{reason}</span>
        </>
      )}
      <span className="office-strip-meta">
        {summary?.rsi14 != null ? `RSI14 ${roundedIndicator(summary.rsi14)} · ` : ''}{timeframeLabel} · 갱신 {lastUpdatedLabel || '확인 중'} · {aiInfo.label}
      </span>
    </section>
  );
}

function LiveAgentConsole({
  market,
  symbol,
  displayName,
  laneLabel,
  contextLabel,
  ai,
  summary,
  dataStatus,
  session,
  lastUpdatedLabel,
  liveQuote,
  holding,
  positionLevels,
  direction = 'long',
  showDirectionToggle = false,
  onDirectionChange,
  timeframe,
  timeframeLabel,
  rows,
  currentPrice,
  chartLoading,
  chartFailed,
  volumeRatioMissing,
  livePrice,
  expertReads,
  onSelectTimeframe,
  externalEvidence,
  newsEvidence,
  chartCalibration,
}: {
  market: AnalysisMarket;
  symbol: string;
  displayName: string;
  laneLabel: string;
  contextLabel: string;
  ai: { status: 'idle' | 'loading' | 'ok' | 'error'; provider: string | null; model: string | null; message: string | null };
  summary: ChartBoardSummary | null;
  dataStatus: ChartDataStatus;
  session: MarketSession;
  lastUpdatedLabel: string;
  liveQuote: { price: number | null; changePercent: number | null; updatedAt: string | null; ageLabel: string | null } | null;
  holding?: FloorHolding | null;
  /** 자동매매 손절선·익절선(포지션 계획값). 없으면 표시하지 않는다. */
  positionLevels?: { stopPrice: number | null; targetPrices: number[] } | null;
  direction?: TradeDirection;
  showDirectionToggle?: boolean;
  onDirectionChange?: (next: TradeDirection) => void;
  timeframe: UnifiedChartTimeframe;
  timeframeLabel: string;
  rows: TimeframeRow[];
  currentPrice: number | null;
  chartLoading: boolean;
  chartFailed: boolean;
  volumeRatioMissing: boolean;
  livePrice: number | null;
  expertReads: ExpertRead[];
  onSelectTimeframe: (timeframe: UnifiedChartTimeframe) => void;
  externalEvidence: {
    financials: FinancialEvidence | null;
    flow: FlowEvidence[] | null;
    newsCount: number | null;
    disclosureCount: number | null;
    cautionKeywords: string[];
  };
  newsEvidence: {
    supported: boolean;
    loading: boolean;
    failed: boolean;
    news: EvidenceBundle['news'];
    disclosures: EvidenceBundle['disclosures'];
  };
  chartCalibration?: ChartCalibrationPayload;
}) {
  // AI 해설 상태는 사실만 표시한다(모델/공급자 미확인 시 '—', 추정 금지).
  const aiInfo = aiStateLabels(ai);
  const aiStatusLabel = aiInfo.label;
  const aiStatusTone = aiInfo.tone;
  // 장 마감으로 마지막 봉이 오래된 경우는 '지연'이 아니다. 그대로 정직하게 구분한다.
  const staleBecauseClosed = session.open === false && (dataStatus === 'stale' || dataStatus === 'delayed');
  const statusText = staleBecauseClosed ? `장 마감 · ${DATA_STATUS_TEXT[dataStatus]}` : DATA_STATUS_TEXT[dataStatus];

  const directionColor = (tone: 'ok' | 'warn' | 'error' | 'idle') =>
    (tone === 'ok' ? PIXEL.green : tone === 'error' ? PIXEL.red : tone === 'warn' ? PIXEL.gold : PIXEL.text);

  // 신호검색기에서 고른 종목과 같은 시장·심볼이면 13인 연구위원회 합의를 함께 표시한다(자연 연결).
  const storedSelection = useStoredSelection();
  const selectionCommittee = committeeForSelection(storedSelection, market, symbol);

  // 보유의 실제 방향(숏/롱)과 레버리지를 소견 계산에도 그대로 넘긴다 — 화면마다 롱/숏이 갈리지 않게.
  const holdingSide: HoldingSide = holdingSideOf(holding, direction === 'short' ? 'short' : 'long');
  const holdingLeverage = holdingLeverageOf(holding);
  const opinionHolding = useMemo(() => (holding
    ? {
        averageEntryPrice: holding.averageEntryPrice,
        quantity: holding.quantity,
        side: holdingSide,
        leverage: holdingLeverage,
      }
    : null), [holding, holdingSide, holdingLeverage]);

  // 종합 판정 — 코인선물 차트는 학습 보정(가중/필터)을 적용한 판정을 쓴다(적용 시 근거 문구 표시).
  const calibratedVerdict = useMemo(
    () => applyChartVerdictCalibration(rows, aggregateTimeframeVerdict(rows), chartCalibration),
    [rows, chartCalibration],
  );

  // 종합 소견 — 다중 시간봉 + 차트 + 재무·수급·공시·뉴스 + 내 평단을 합친 규칙 판정.
  const opinion = useMemo(() => buildComprehensiveOpinion({
    market,
    timeframe,
    timeframeLabel,
    summary,
    rows,
    verdict: calibratedVerdict,
    currentPrice,
    holding: opinionHolding,
    evidence: { ...externalEvidence, committee: selectionCommittee },
    direction,
  }), [market, timeframe, timeframeLabel, summary, rows, calibratedVerdict, currentPrice, opinionHolding, externalEvidence, selectionCommittee, direction]);

  // 판단 기준 — 방향은 분봉을 뺀 1H·4H·1D 확정봉 추세가 정한다(깜빡임 방지).
  const htfVerdict = useMemo(() => higherTimeframeVerdict(rows), [rows]);
  const htfScoreText = scoreText(htfVerdict.score);

  // 근거 줄 — 핵심 3개(현재 봉·지지/저항·재무/수급)를 먼저, 나머지는 접어서 보여준다.
  const visibleLines = opinion.lines.filter((line) => line.key !== 'timeframe');
  const orderedKeys = ['current', 'range', 'financials', 'flow', 'newsDisclosure', 'committee', 'noise'];
  const orderedLines = [
    ...orderedKeys.map((key) => visibleLines.find((line) => line.key === key)).filter((line): line is NonNullable<typeof line> => Boolean(line)),
    ...visibleLines.filter((line) => !orderedKeys.includes(line.key)),
  ];
  // 근거 행과 같은 항목은 상세 해설에서 뺀다(중복 제거).
  const opinionLabels = new Set(visibleLines.map((line) => line.label));
  const extraExpertReads = expertReads.filter((read) => !opinionLabels.has(read.label) && read.label !== '지지~저항 위치' && read.label !== '신호 노이즈 필터' && read.label !== '다중 시간봉 종합');
  const renderOpinionLine = (line: (typeof visibleLines)[number]) => {
    const clickable = line.key === 'newsDisclosure';
    const content = (
      <>
        <p className="office-row-title">{line.label}{clickable ? ' · 보기' : ''}</p>
        <div className="office-row-body">
          <span style={{ color: directionColor(line.tone), fontWeight: 700, marginRight: 6, fontFamily: PIXEL_MONO, fontVariantNumeric: 'tabular-nums' }}>{line.value}</span>
          <span style={{ color: PIXEL.textMuted }}><ReadText text={line.read} /></span>
        </div>
      </>
    );
    return (
      <li key={line.key} data-testid={`opinion-line-${line.key}`} className="office-row">
        {clickable ? (
          <button
            type="button"
            data-testid="opinion-evidence-open"
            onClick={() => setEvidenceOpen(true)}
            className="office-row-btn"
          >
            {content}
          </button>
        ) : content}
      </li>
    );
  };

  const [evidenceOpen, setEvidenceOpen] = useState(false);
  const closeEvidence = () => setEvidenceOpen(false);

  return (
    <div data-testid="agent-console" style={{ minWidth: 0 }}>
      <PixelPanel
        bodyStyle={{ padding: 0 }}
        title="종합분석"
        right={(
          <span style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
            {showDirectionToggle ? (
              <span data-testid="agent-direction-toggle" role="group" aria-label="선물 방향 분석 모드" style={{ display: 'flex', gap: 4 }}>
                {(['long', 'short'] as const).map((value) => {
                  const active = direction === value;
                  const tone = value === 'long' ? PIXEL.green : PIXEL.red;
                  return (
                    <button
                      key={value}
                      type="button"
                      data-testid={`agent-direction-${value}`}
                      aria-pressed={active}
                      onClick={() => onDirectionChange?.(value)}
                      style={{
                        minHeight: 22,
                        padding: '0 7px',
                        cursor: 'pointer',
                        border: `1px solid ${active ? tone : PIXEL.line}`,
                        background: active ? PIXEL.panelAlt : 'transparent',
                        color: active ? tone : PIXEL.textMuted,
                        fontFamily: PIXEL_SANS,
                        fontSize: 12,
                        fontWeight: active ? 700 : 400,
                      }}
                    >
                      {value === 'long' ? '롱모드' : '숏모드'}
                    </button>
                  );
                })}
              </span>
            ) : null}
          </span>
        )}
      >
        {/* 시간봉 선택 — 종합분석 헤더 바로 아래 버튼. 누르면 그 차트로 전환한다.
            (예전 repeat(auto-fit, minmax(160px, 1fr)) 그리드 대신 헤더 아래 균등 버튼 8칸으로 바꿨다.) */}
        <div className="office-tf-buttons" data-testid="mtf-cell-grid">
          {rows.map((row) => {
            const rowSummary = row.summary;
            const pendingLabel = row.status === 'unavailable' ? '연결 오류' : '확인 중';
            return (
              <button
                key={row.key}
                type="button"
                data-testid={`mtf-cell-${row.key}`}
                aria-pressed={row.key === timeframe}
                title={`${row.label} 차트로 전환${rowSummary ? ` · RSI ${rowSummary.rsi14 == null ? '값 없음' : roundedIndicator(rowSummary.rsi14)} · ${formatChartPrice(rowSummary.latestClose, market)}` : ''}`}
                onClick={() => onSelectTimeframe(row.key as UnifiedChartTimeframe)}
                className="office-mtf-cell"
              >
                <span className="office-mtf-label">{row.label}</span>
                {rowSummary ? (
                  <span className="office-mtf-trend" style={{ color: rowSummary.trend === '상승' ? PIXEL.green : rowSummary.trend === '하락' ? PIXEL.red : PIXEL.text }}>
                    {rowSummary.trend} · {SIGNAL_LABEL[rowSummary.signal]}
                  </span>
                ) : (
                  <span className="office-mtf-trend" style={{ color: PIXEL.textMuted }}>{pendingLabel}</span>
                )}
              </button>
            );
          })}
        </div>

        {/* 판단 기준 — 제목 칸과 내용 칸을 나눈다. */}
        <div data-testid="decision-basis" className="office-row office-row-standalone">
          <p className="office-row-title">판단 기준</p>
          <div className="office-row-body" style={{ fontFamily: PIXEL_SANS, fontSize: 13, lineHeight: 1.6, color: PIXEL.textMuted }}>
            <p style={{ margin: 0 }}>
              <b style={{ color: PIXEL.text }}>1H·4H·1D 확정봉</b> · 상위 추세{' '}
              <b style={{ color: htfVerdict.verdict === '상승 우위' ? PIXEL.green : htfVerdict.verdict === '하락 우위' ? PIXEL.red : PIXEL.gold }}>{htfVerdict.verdict}</b>
              <span> ({htfScoreText}{htfVerdict.used > 0 ? ` · 합의 ${htfVerdict.agreementPercent}%` : ''})</span>
            </p>
            {calibratedVerdict.calibrationNote ? (
              <p data-testid="chart-calibration-note" style={{ margin: '3px 0 0', color: PIXEL.gold }}>
                {calibratedVerdict.calibrationNote} — 코인선물 live 학습 표본 기준 판정 보정입니다.
              </p>
            ) : null}
            <p style={{ margin: '3px 0 0' }}>
              {htfVerdict.verdict === '혼조' || htfVerdict.verdict === '판정 불가'
                ? '상위 추세가 엇갈리면 방향을 따라가지 않고 관망합니다.'
                : `현재 봉(${timeframeLabel})이 반대로 보여도 상위 추세가 바뀌기 전까지 이 방향을 기준으로 봅니다.`}
            </p>
          </div>
        </div>

        {/* 종합분석 근거 — 모든 근거 줄을 펼쳐서 보여준다. */}
        <div
          data-testid="comprehensive-opinion"
          style={{ padding: '8px 0 4px', background: PIXEL.panel, fontFamily: PIXEL_SANS, fontSize: 13, lineHeight: 1.6, color: PIXEL.text, textAlign: 'left' }}
        >
          {orderedLines.length > 0 ? (
            <ul data-testid="comprehensive-opinion-lines" className="office-row-list">
              {orderedLines.map((line) => renderOpinionLine(line))}
            </ul>
          ) : null}
          {opinion.holdingLines.length > 0 ? (
            <>
              <p className="office-section-label">보유 대응 기준</p>
              <ul className="office-row-list">
                {opinion.holdingLines.map((line) => (
                  <li key={`holding-${line.key}`} data-testid={`opinion-holding-${line.key}`} className="office-row">
                    <p className="office-row-title">{line.label}</p>
                    <div className="office-row-body">
                      <span style={{ color: directionColor(line.tone), fontWeight: 700, marginRight: 6, fontFamily: PIXEL_MONO, fontVariantNumeric: 'tabular-nums' }}>{line.value}</span>
                      <span style={{ color: PIXEL.textMuted }}><ReadText text={line.read} /></span>
                    </div>
                  </li>
                ))}
              </ul>
            </>
          ) : null}
        </div>

        {/* 실시간분석 — 지표 타일·해설 (종합분석에 합침). */}
        <div data-testid="office-chart-analysis" className="office-analysis-body">
          {!summary ? (
            <p style={{ margin: 0, padding: '9px 12px', fontFamily: PIXEL_SANS, fontSize: 13, lineHeight: 1.6, color: PIXEL.textMuted }}>
              {chartLoading
                ? '차트 데이터를 확인하는 중입니다.'
                : chartFailed
                  ? '차트 연결 오류로 분석을 만들 수 없습니다.'
                  : '캔들이 2개 미만이라 분석을 만들지 않습니다. 심볼과 시간봉을 확인하세요.'}
            </p>
          ) : (
            <>
              <p className="office-section-label">실시간분석 지표 · {laneLabel}({timeframeTitleLabel(timeframe)})</p>
              <div className="office-tile-grid">
                <Tile
                  label="추세"
                  value={summary.trend}
                  note={direction === 'short' ? `숏 관점 ${directionTrendNote(summary.trend, 'short')}` : '파동·이동평균 기준'}
                  tone={direction === 'short'
                    ? directionColor(directionTrendTone(summary.trend, 'short'))
                    : summary.trend === '상승' ? PIXEL.green : summary.trend === '하락' ? PIXEL.red : undefined}
                />
                <Tile
                  label={direction === 'short' ? '숏 방향' : '방향'}
                  value={directionBiasLabel(summary.trend, direction).label}
                  note={direction === 'short' ? '숏 포지션 관점' : '추세에서 파생'}
                  tone={direction === 'short'
                    ? directionColor(directionBiasLabel(summary.trend, 'short').tone)
                    : summary.bias === 'bullish' ? PIXEL.green : summary.bias === 'bearish' ? PIXEL.red : undefined}
                />
                <Tile
                  label={direction === 'short' ? '숏 신호' : '신호'}
                  value={direction === 'short' ? directionSignalLabel(summary.signal, 'short') : SIGNAL_LABEL[summary.signal]}
                  note={direction === 'short' ? `${summary.signal} · 숏 관점` : `${summary.signal} · 규칙 기반`}
                  tone={direction === 'short' ? directionColor(directionSignalTone(summary.signal, 'short')) : undefined}
                />
                <Tile label="현재가" value={formatChartPrice(livePrice ?? summary.latestClose, market)} note={TIMEFRAME_LABELS[timeframe]} />
                <Tile label="지지 참고" value={formatChartPrice(summary.support, market)} note="확정 스윙 피벗 기준" />
                <Tile label="저항 참고" value={formatChartPrice(summary.resistance, market)} note="확정 스윙 피벗 기준" />
              </div>
              <div className="office-metric-row">
                {summary.rsi14 != null ? <span>RSI14 <b>{roundedIndicator(summary.rsi14)}</b></span> : null}
                {summary.macdHistogram != null ? <span>MACD <b style={{ color: summary.macdHistogram >= 0 ? PIXEL.green : PIXEL.red }}>{signedText(summary.macdHistogram)}</b></span> : null}
                {!volumeRatioMissing && summary.volumeRatio20 != null ? <span>거래량(20일) <b>{ratioText(summary.volumeRatio20)}</b></span> : null}
                <span style={{ color: summary.changePercent == null ? PIXEL.textMuted : summary.changePercent >= 0 ? PIXEL.green : PIXEL.red }}>
                  직전 봉 대비 <b>{formatChartPercent(summary.changePercent)}</b>
                </span>
              </div>
              {extraExpertReads.length > 0 ? (
                <div className="office-detail-wrap">
                  <p className="office-section-label">상세 지표 해설</p>
                  <ul data-testid="chart-detail-analysis" className="office-row-list">
                    {extraExpertReads.map((read) => (
                      <li key={read.key} className="office-row">
                        <p className="office-row-title">{read.label}</p>
                        <div className="office-row-body">
                          <span style={{ color: read.tone === 'ok' ? PIXEL.green : read.tone === 'error' ? PIXEL.red : read.tone === 'warn' ? PIXEL.gold : PIXEL.text, fontWeight: 700, marginRight: 8, fontFamily: PIXEL_MONO, fontVariantNumeric: 'tabular-nums' }}>{read.value}</span>
                          <span style={{ color: PIXEL.textMuted, display: 'block', marginTop: 2 }}><ReadText text={read.read} /></span>
                        </div>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </>
          )}
        </div>

      </PixelPanel>
      <EvidenceModal
        market={market}
        open={evidenceOpen}
        onClose={closeEvidence}
        loading={newsEvidence.loading}
        failed={newsEvidence.failed}
        disclosures={newsEvidence.disclosures}
        news={newsEvidence.news}
      />
    </div>
  );
}

function Tile({
  label,
  value,
  note,
  tone,
}: {
  label: string;
  value: string;
  note: string;
  tone?: string;
}) {
  return (
    <div className="office-tile">
      <p className="office-tile-label">{label}</p>
      <div className="office-tile-body">
        <p className="office-tile-value" style={{ color: tone ?? PIXEL.text }}>{value}</p>
        <p className="office-tile-note">{note}</p>
      </div>
    </div>
  );
}

type GridModeView = {
  summary: {
    equityUsdt: number;
    usedMarginUsdt: number;
    openPositions: number;
    realizedPnlTodayUsdt: number;
    tradesToday: number;
    marginRatioPercent: number | null;
    unrealizedPnlUsdt: number;
    consecutiveLosses?: number;
    cooldownUntil?: string | null;
  };
  /** 정지 후 재시작 기준 세션 실적 — 재시작하면 0부터 새로 쌓인다. */
  session?: { resetAt: string | null; realizedPnlUsdt: number; tradesCount: number; wins: number; losses: number };
  positions: {
    id: string;
    symbol: string;
    side: 'long' | 'short';
    gridType?: 'up' | 'sideways' | 'down' | null;
    leverage: number;
    averageEntryPrice: number;
    quantity: number;
    marginUsdt: number;
    slots: number;
    maxSlots: number;
    pnlPercent: number | null;
    pnlUsdt: number | null;
    liquidationPrice: number | null;
    takeProfitPrice: number | null;
    stopLossPrice: number | null;
    minutesToTimeStop: number | null;
    timeStopAt?: string;
    openedAt?: string;
    lastEntryAt?: string;
    /** 거미줄 칸별 체결 내역 */
    entries?: { slot: number; at: string; price: number; quantity: number; marginUsdt: number }[];
    /** 다음 추가칸 최소 시각(마지막 체결 + 간격) */
    nextAddAt?: string | null;
  }[];
};

type GridExchangePositionView = {
  symbol: string; side: 'long' | 'short'; quantity: number; averageEntryPrice: number;
  leverage: number; marginUsdt: number; unrealizedPnlUsdt: number;
  liquidationPrice: number | null; openedAt: string | null;
};
type GridExchangeSnapshotView =
  | { ok: true; at: string; equityUsdt: number; availableUsdt: number; unrealizedPnlUsdt: number; positions: GridExchangePositionView[] }
  | { ok: false; at: string; error: string };

type GridStatusView = {
  ok?: boolean;
  error?: string;
  message?: string;
  at?: string;
  warnings?: string[];
  lastPrice?: number | null;
  live?: { enabled: boolean; blockReason: string | null };
  engine?: { paused: boolean; pausedAt: string | null; emergencyStoppedAt: string | null; emergencyReason: string | null };
  config?: {
    symbol: string;
    symbols?: string[];
    capitalUsdt: number;
    capitalKrw?: number | null;
    fxRate?: number | null;
    maxPositions?: number;
    maxSlots: number;
    leverageMin: number;
    leverageMax: number;
    addIntervalMinutes?: number;
    gridTypes?: string[];
    tpMarginPct: number;
    slMarginPct: number;
    maxHoldMinutes: number;
    requiredMarginUsdt: number;
    slotMarginsUsdt?: number[];
  };
  pipeline?: GridPipelineView | null;
  sessionResetAt?: string | null;
  modes?: { paper: GridModeView; live: GridModeView };
  /** 거래소 실계좌 실제값(계좌 자산·가용·보유 포지션) — 대시보드 실값 표시용 */
  liveExchange?: GridExchangeSnapshotView | null;
};

type AgentOpinionJson = Record<string, unknown> | null;
type GridPipelineView = {
  id?: string;
  symbol?: string;
  final_decision: string;
  confidence: number | null;
  status: string;
  rationale: string;
  completed_at: string;
  source?: string;
  grid_type?: 'up' | 'sideways' | 'down' | null;
  entry_price?: number | null;
  stop_loss?: number | null;
  take_profit?: number | null;
  taro_json?: AgentOpinionJson;
  diana_json?: AgentOpinionJson;
  nova_json?: AgentOpinionJson;
  vibe_json?: AgentOpinionJson;
  bull_json?: AgentOpinionJson;
  bear_json?: AgentOpinionJson;
  bull2_json?: AgentOpinionJson;
  ace_json?: AgentOpinionJson;
  risky_json?: AgentOpinionJson;
  safe_json?: AgentOpinionJson;
  neutral_json?: AgentOpinionJson;
  pm_json?: AgentOpinionJson;
};

async function fetchGridStatus(): Promise<GridStatusView> {
  const response = await authorizedFetch('/api/grid-auto-trade/status');
  const payload = await response.json().catch(() => null) as GridStatusView | null;
  if (!response.ok || !payload?.ok) {
    throw new Error(payload?.message ?? payload?.error ?? '보유 포지션을 불러오지 못했습니다.');
  }
  return payload;
}

/**
 * 실거래 실시간 현황 — 대시보드 안 섹션.
 * 거래소 실계좌 실제값(자산·가용·미실현·보유 포지션 평단/배율/평가)을 우선 표시하고,
 * 거래소 조회가 안 되면 로컬 기록으로 폴백한다(라벨로 구분).
 */
function FuturesGridPositions({ onSelectSymbol, onPositions, part = 'all' }: { onSelectSymbol?: (symbol: string) => void; onPositions?: (symbols: string[]) => void; part?: 'all' | 'summary' | 'holdings' }) {
  const gridQuery = useQuery({
    queryKey: ['futures-web-grid', 'status'],
    queryFn: fetchGridStatus,
    // 실시간 현황 — 3초마다 자동 갱신한다(탭이 백그라운드여도 갱신 — 대표 지시 2026-12-19).
    staleTime: 1_000,
    refetchInterval: 3_000,
    refetchIntervalInBackground: true,
    retry: false,
  });
  const status = gridQuery.data ?? null;
  const localPositions = status?.modes?.live?.positions ?? [];
  const localBySymbol = new Map(localPositions.map((row) => [row.symbol.toUpperCase(), row]));
  const exchange = status?.liveExchange ?? null;
  const exchangeSnapshot = exchange && exchange.ok ? exchange : null;

  type LiveRow = {
    symbol: string; side: 'long' | 'short'; leverage: number; averageEntryPrice: number; quantity: number;
    marginUsdt: number; unrealizedPnlUsdt: number; pnlPercent: number | null;
    liquidationPrice: number | null; openedAt: string | null;
    stopLossPrice: number | null; takeProfitPrice: number | null;
    minutesToTimeStop: number | null; gridType: string | null;
    entries: { slot: number; at: string; price: number; quantity: number; marginUsdt: number }[];
    maxSlots: number; nextAddAt: string | null;
  };
  // 거래소 실보유 중 엔진이 연 자동 포지션만(수동·외부 포지션 제외). 로컬 기록에서 손절/목표/그리드 정보를 붙인다.
  const rows: LiveRow[] = exchangeSnapshot
    ? exchangeSnapshot.positions
      .filter((row) => localBySymbol.has(row.symbol.toUpperCase()))
      .map((row) => {
        const local = localBySymbol.get(row.symbol.toUpperCase())!;
        return {
          symbol: row.symbol, side: row.side, leverage: row.leverage,
          averageEntryPrice: row.averageEntryPrice, quantity: row.quantity, marginUsdt: row.marginUsdt,
          unrealizedPnlUsdt: row.unrealizedPnlUsdt,
          pnlPercent: row.marginUsdt > 0 ? (row.unrealizedPnlUsdt / row.marginUsdt) * 100 : null,
          liquidationPrice: row.liquidationPrice, openedAt: row.openedAt ?? local.openedAt ?? null,
          stopLossPrice: local.stopLossPrice ?? null, takeProfitPrice: local.takeProfitPrice ?? null,
          minutesToTimeStop: local.minutesToTimeStop ?? null, gridType: local.gridType ?? null,
          entries: local.entries ?? [], maxSlots: local.maxSlots ?? 1, nextAddAt: local.nextAddAt ?? null,
        };
      })
    : localPositions.map((local) => ({
        symbol: local.symbol, side: local.side, leverage: local.leverage,
        averageEntryPrice: local.averageEntryPrice, quantity: local.quantity, marginUsdt: local.marginUsdt,
        unrealizedPnlUsdt: local.pnlUsdt ?? 0, pnlPercent: local.pnlPercent ?? null,
        liquidationPrice: local.liquidationPrice ?? null, openedAt: local.openedAt ?? null,
        stopLossPrice: local.stopLossPrice ?? null, takeProfitPrice: local.takeProfitPrice ?? null,
        minutesToTimeStop: local.minutesToTimeStop ?? null, gridType: local.gridType ?? null,
        entries: local.entries ?? [], maxSlots: local.maxSlots ?? 1, nextAddAt: local.nextAddAt ?? null,
      }));
  rows.sort((a, b) => (Date.parse(a.openedAt ?? '') || Number.MAX_SAFE_INTEGER) - (Date.parse(b.openedAt ?? '') || Number.MAX_SAFE_INTEGER));

  // 상위 차트 자동 전환 후보로 보유 종목을 알린다.
  const liveSymbolsKey = rows.map((row) => row.symbol).join(',');
  useEffect(() => {
    if (!onPositions) return;
    onPositions(liveSymbolsKey ? liveSymbolsKey.split(',') : []);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [liveSymbolsKey]);

  const fmtSignedUsdt = (value: number | null | undefined) => value == null || !Number.isFinite(value)
    ? '—' : `${value > 0 ? '+' : value < 0 ? '-' : ''}${Math.abs(value).toFixed(2)} USDT`;
  const fmtPct = (value: number | null | undefined) => value == null || !Number.isFinite(value)
    ? '—' : `${value >= 0 ? '+' : ''}${value.toFixed(2)}%`;
  const fmtNum = (value: number | null | undefined, digits = 2) => value == null || !Number.isFinite(value)
    ? '—' : value.toLocaleString('ko-KR', { maximumFractionDigits: digits, minimumFractionDigits: digits });
  /** 가격 표시 — 종목 가격대에 맞춰 소수 자리를 정한다(ADA 0.1341, ETH 1,559.00). */
  const fmtPrice = (value: number | null | undefined) => {
    if (value == null || !Number.isFinite(value)) return '—';
    const digits = value >= 100 ? 2 : value >= 1 ? 4 : 6;
    return value.toLocaleString('ko-KR', { maximumFractionDigits: digits });
  };
  const clock = (iso: string | null | undefined) => {
    if (!iso) return '—';
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return '—';
    return new Date(ms).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  };


  return (
    <section data-testid="grid-positions-panel" style={{ minWidth: 0, display: 'flex', flexDirection: 'column', gap: 0 }}>
      {/* 대표 지시(2026-12-20): 상단 5칸 요약(운용자산·주문가능금액·사용 증거금·미실현 손익·다음 주문 증거금) 제거.
          '미실현 손익'은 대시보드 상단 성과 지표 칸에 그대로 유지한다. */}
      {part === 'summary' ? null : gridQuery.isError && !status ? (
        <p style={{ margin: 0, textAlign: 'center', fontFamily: PIXEL_MONO, fontSize: 10, color: PIXEL.red }}>실시간 현황을 불러오지 못했습니다.</p>
      ) : rows.length === 0 ? (
        <p data-testid="grid-positions-live-empty" style={{ margin: 0, textAlign: 'center', fontFamily: PIXEL_MONO, fontSize: 10, color: PIXEL.textMuted }}>
          보유 포지션 없음
        </p>
      ) : (
        <div data-testid="grid-positions-live" style={{ display: 'flex', flexDirection: 'column', gap: 0 }}>
          {/* 보유종목 표 머리: 종목 / 포지션 / 전략 / 수익률 */}
          <div data-testid="grid-positions-head" style={{ display: 'grid', gridTemplateColumns: 'minmax(0,1.2fr) minmax(0,0.9fr) minmax(0,0.8fr) minmax(0,0.9fr)', gap: 0, padding: '2px 4px', borderBottom: `1px solid ${PIXEL.line}`, background: PIXEL.panelAlt, fontFamily: PIXEL_MONO, fontSize: 10, color: PIXEL.textMuted, textAlign: 'center' }}>
            <span>종목</span><span>포지션</span><span>전략</span><span>수익률</span>
          </div>
          {rows.map((row) => {
            const pnlTone = (row.unrealizedPnlUsdt ?? 0) > 0 ? PIXEL.green : (row.unrealizedPnlUsdt ?? 0) < 0 ? PIXEL.red : PIXEL.text;
            const strategy = row.gridType === 'up' ? '상승형' : row.gridType === 'down' ? '하락형' : row.gridType === 'sideways' ? '횡보형' : (row.gridType ? row.gridType : '—');
            return (
              <button
                key={`${row.symbol}:${row.side}`}
                type="button"
                data-testid={`grid-position-live-${row.symbol}`}
                onClick={() => onSelectSymbol?.(row.symbol)}
                title="클릭하면 위 차트가 이 종목으로 전환됩니다"
                style={{ display: 'grid', gridTemplateColumns: 'minmax(0,1.2fr) minmax(0,0.9fr) minmax(0,0.8fr) minmax(0,0.9fr)', gap: 0, alignItems: 'center', padding: '3px 4px', border: 'none', borderTop: `1px solid ${PIXEL.line}`, background: PIXEL.panel, fontFamily: PIXEL_MONO, fontSize: 11, lineHeight: 1.45, color: PIXEL.text, textAlign: 'center', cursor: onSelectSymbol ? 'pointer' : 'default', width: '100%' }}
              >
                <strong style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{row.symbol}</strong>
                <span style={{ color: row.side === 'long' ? PIXEL.green : PIXEL.red, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{row.side === 'long' ? '롱' : '숏'} ×{row.leverage}</span>
                <span style={{ color: PIXEL.gold, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{strategy}</span>
                <span style={{ color: pnlTone, fontWeight: 700, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{row.pnlPercent != null ? fmtPct(row.pnlPercent) : fmtSignedUsdt(row.unrealizedPnlUsdt)}</span>
              </button>
            );
          })}
        </div>
      )}
    </section>
  );
}

function ChartNotice({
  text,
  tone,
  action,
}: {
  text: string;
  tone: 'idle' | 'error';
  action?: ReactNode;
}) {
  return (
    <div style={{ minHeight: 292, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 8, padding: 16, textAlign: 'center' }}>
      <p style={{ margin: 0, fontFamily: PIXEL_MONO, fontSize: 11, lineHeight: 1.7, color: tone === 'error' ? PIXEL.red : PIXEL.textMuted }}>{text}</p>
      {action}
    </div>
  );
}
