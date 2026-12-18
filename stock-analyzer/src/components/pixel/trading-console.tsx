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
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useQueries, useQuery, type QueryClient } from '@tanstack/react-query';
import type { TradeAutomationStatus } from '@/components/trade-automation-settings';
import { AUTO_RUN_STATE_LABELS, resolveAutoRun } from '@/components/auto-trading-run-control';
import { MacdChart, ObvChart, PriceChart, RsiChart, type PriceLineSpec, type PriceMarkerSpec } from '@/components/charts';
import { TradingDashboard } from '@/components/pixel/trading-dashboard';
import { PixelButton, PixelChip, PixelPanel, PixelTabs } from '@/components/pixel/ui';
import { authorizedFetch } from '@/lib/auth-fetch';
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
import { aggregateTimeframeVerdict, higherTimeframeVerdict, type TimeframeKey, type TimeframeRow } from '@/lib/timeframe-verdict';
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
import { bollingerSeries, computeChartIndicators } from '@/lib/chart-indicator-engine';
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
  extractKrFlow,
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

type Lane = MarketLane & { symbol: string; name: string };

const LANES: readonly Lane[] = MARKET_LANES.map((lane) => ({
  ...lane,
  symbol: lane.defaultSymbol,
  name: lane.defaultName,
}));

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
      const symbol = typeof entry?.symbol === 'string' ? entry.symbol.trim() : '';
      if (!symbol) return;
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

// 시간봉·보조지표 두 줄이 같은 칸 위치로 정렬되도록 같은 격자 스타일을 쓴다.
const CHART_CONTROL_GRID_STYLE = {
  display: 'grid',
  gridTemplateColumns: 'repeat(4, minmax(0, 1fr))',
  gap: 5,
  maxWidth: 420,
  width: '100%',
  margin: '0 auto',
  padding: '5px 8px',
} as const;
const CHART_CONTROL_BUTTON_STYLE = {
  minHeight: 26,
  width: '100%',
  padding: '0 4px',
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

/** 지표 값 표시 — 모르는 값은 0 이 아니라 '—' 로 쓴다. */
function signedText(value: number | null | undefined, digits = 4): string {
  if (value == null || !Number.isFinite(value)) return '—';
  let text: string;
  if (Math.abs(value) < 1) {
    // 값이 0으로 반올림돼 '0.0000'으로 보이지 않게, 실제 값이 드러날 때까지 자릿수를 늘린다.
    let d = Math.max(2, digits);
    while (d < 8 && Number(value.toFixed(d)) === 0) d += 1;
    text = value.toFixed(d);
  } else {
    text = value.toFixed(2);
  }
  return value > 0 ? `+${text}` : text;
}

function ratioText(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—';
  return `${value.toFixed(2)}배`;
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
  const lanes: LaneId[] = ['KR', 'US', 'SPOT', 'FUTURES'];
  for (const laneId of lanes) {
    const lane = laneById(laneId);
    const symbol = symbols[laneId]?.symbol;
    if (!symbol) continue;
    void queryClient.prefetchQuery({
      queryKey: ['unified-chart-data', lane.market, symbol, timeframe],
      queryFn: ({ signal }) => fetchUnifiedChartData({ market: lane.market, symbol, timeframe, signal }),
      staleTime: 5_000,
    });
  }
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
  const [laneId, setLaneId] = useState<LaneId>(initialSelection.laneId);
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
    refetchInterval: timeframe === '1D' || timeframe === '1M' ? 30_000 : 4_000,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
    // 서버 재기동·일시적 연결 끊김·느린 모바일 회선에서도 차트가 사라지지 않게
    // 자동으로 몇 번 더 시도한다(오류 문구를 띄우기 전에 스스로 회복).
    retry: 3,
    retryDelay: (attempt: number) => Math.min(1200 * (attempt + 1), 4000),
  });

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
      return await response.json() as TradeAutomationStatus;
    },
    staleTime: 5_000,
    refetchInterval: 12_000,
    refetchOnWindowFocus: true,
    retry: 1,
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
          quantity: number; entryPrice: number | null; stopPrice: number | null;
          targetPrices: number[]; leverage: number | null;
        }>;
      };
    },
    staleTime: 5_000,
    refetchInterval: 12_000,
    refetchOnWindowFocus: true,
    retry: 1,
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

  // 트레이딩 탭: 자동매매가 실제로 진입(보유·승인 대기)한 종목의 차트를 자동으로 띄운다.
  // 사용자가 직접 다른 종목을 고른 뒤에는 다시 덮어쓰지 않고, 새 진입 종목이 생기면 그때 맞춘다.
  const tradingAutoKeyRef = useRef('');
  useEffect(() => {
    if (variant !== 'trading' || tradingRuleSymbols.length === 0) return;
    const key = tradingRuleSymbols
      .map((row) => `${holdingLaneId(row)}:${holdingSymbolKey(holdingLaneSymbol(row))}`)
      .join('|');
    const isCurrent = tradingRuleSymbols.some((row) => holdingLaneId(row) === laneId
      && holdingSymbolKey(holdingLaneSymbol(row)) === holdingSymbolKey(currentSymbol.symbol));
    if (isCurrent) {
      tradingAutoKeyRef.current = key;
      return;
    }
    if (tradingAutoKeyRef.current === key) return;
    tradingAutoKeyRef.current = key;
    const first = tradingRuleSymbols[0];
    const nextLane = holdingLaneId(first);
    const nextSymbol = holdingLaneSymbol(first);
    setLaneId(nextLane);
    setSymbols((prev) => ({ ...prev, [nextLane]: { symbol: nextSymbol, name: nextSymbol } }));
    setSymbolInput(nextSymbol);
  }, [variant, tradingRuleSymbols, laneId, currentSymbol.symbol]);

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
  const flowEvidence = useMemo<FlowEvidence | null>(() => {
    if (market === 'BITGET') return extractFuturesFlow(futuresFlowQuery.data);
    if (market === 'KR') return extractKrFlow(krFlowQuery.data);
    return null;
  }, [market, futuresFlowQuery.data, krFlowQuery.data]);

  /**
   * 실시간 현재가 — 봉 마감과 무관하게 5초마다 새로 받는다(4시장 모두).
   * 차트(봉)는 확정봉 기준이라 늦을 수 있어, '지금 얼마인지'는 시세 API로 따로 보여준다.
   * 값이 오래됐으면(장 마감·공급자 지연) 나이를 그대로 적는다(최신인 척하지 않는다).
   */
  const quoteQuery = useQuery({
    queryKey: ['floor-live-quote', market, currentSymbol.symbol],
    enabled: Boolean(currentSymbol.symbol),
    staleTime: 2_500,
    // 현재가 갱신 3초 — 종목 1개 시세만 읽고 서버 캐시도 짧게 두어 '바로바로' 보이게 한다.
    refetchInterval: 3_000,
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
  const liveQuote = quoteQuery.data ?? null;

  const status = statusQuery.data ?? null;
  const policy = status?.policy ?? null;
  const autoRun = resolveAutoRun(status);
  const runState = autoRun?.state ?? null;
  const running = autoRun?.running === true;
  // 4시장은 각자 작동/종료한다. 이 탭의 상태만 본다(다른 시장 상태를 섞지 않는다).
  const laneRunning = autoRun?.markets?.[lane.policyKey]?.enabled === true
    && status?.policy?.automaticEnabled === true
    && !(status?.policy?.emergencyStopped || status?.policy?.newEntriesStopped);

  // 차트 상단 개인화: 현재 로그인 회원의 자동 진입 포지션만 사용한다.
  const activePositions = activePositionsQuery.data?.items ?? [];
  const symbolKey = (value: string) => value.trim().toUpperCase().replace(/^KRW-/, '').replace(/[^A-Z0-9]/g, '');
  const chartPosition = useMemo(() => {
    const wanted = symbolKey(currentSymbol.symbol);
    if (!wanted) return null;
    return activePositions.find((item) => symbolKey(item.symbol) === wanted)
      ?? activePositions.find((item) => {
        const held = symbolKey(item.symbol);
        return held.length >= 3 && wanted.length >= 3 && (held.startsWith(wanted) || wanted.startsWith(held));
      })
      ?? null;
  }, [activePositions, currentSymbol.symbol]);

  // 자동매매가 지금 진입해 있는 종목만 모은다(이 탭의 시장).
  const laneAutoPositions = useMemo(
    () => activePositions.filter((item) => laneKeyOfTradingMarket(item.market) === lane.policyKey),
    [activePositions, lane.policyKey],
  );

  /**
   * 차트 자동 전환: 자동매매가 진입한 종목이 있으면 그 차트로 따라간다.
   * 같은 종목으로는 한 번만 움직이고, 이후 사용자가 직접 고른 종목을 되돌리지 않는다.
   */
  const autoFocusRef = useRef<string | null>(null);
  useEffect(() => {
    const focus = laneAutoPositions[0];
    const wanted = focus?.symbol ? symbolKey(focus.symbol) : '';
    if (!wanted) return;
    if (symbolKey(currentSymbol.symbol) === wanted) { autoFocusRef.current = `${laneId}:${wanted}`; return; }
    const key = `${laneId}:${wanted}`;
    if (autoFocusRef.current === key) return;
    autoFocusRef.current = key;
    setSymbols((prev) => ({ ...prev, [laneId]: { symbol: focus!.symbol, name: focus!.symbol } }));
    setSymbolInput(focus!.symbol);
  }, [laneAutoPositions, currentSymbol.symbol, laneId]);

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

  // 코인선물: 거미줄 엔진·수동 주문 체결을 차트 마커로 표시한다(정지 후 재시작 시 서버가 리셋).
  const gridTradesQuery = useQuery({
    queryKey: ['floor-grid-trades', currentSymbol.symbol],
    enabled: laneId === 'FUTURES',
    staleTime: 3_000,
    refetchInterval: 6_000,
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
  // 코인선물 차트를 엔진 종목(ETHUSDT 등)에 맞춘다 — 처음 한 번만 바꾸고 사용자가 고른 종목은 유지.
  const engineSymbolAlignedRef = useRef(false);
  useEffect(() => {
    if (variant !== 'trading' || laneId !== 'FUTURES' || engineSymbolAlignedRef.current) return;
    const engineSymbol = gridTradesQuery.data?.symbol;
    if (!engineSymbol) return;
    engineSymbolAlignedRef.current = true;
    if (symbols.FUTURES.symbol.toUpperCase() !== engineSymbol.toUpperCase()) {
      setSymbols((prev) => ({ ...prev, FUTURES: { symbol: engineSymbol, name: engineSymbol } }));
      setSymbolInput(engineSymbol);
    }
  }, [variant, laneId, gridTradesQuery.data?.symbol, symbols.FUTURES.symbol]);

  const chartMarkers = useMemo<PriceMarkerSpec[]>(() => {
    if (laneId !== 'FUTURES' || candles.length === 0) return [];
    const wanted = currentSymbol.symbol.toUpperCase().replace(/[^A-Z0-9]/g, '');
    const rows = [
      ...(gridTradesQuery.data?.trades?.paper ?? []),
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
          text: `${label}청산${pnl == null ? '' : ` ${pnl >= 0 ? '+' : ''}${pnl.toFixed(2)}`}`,
        });
      } else if (row.action === 'open') {
        markers.push({
          time: bucket,
          position: row.side === 'long' ? 'belowBar' : 'aboveBar',
          color: row.side === 'long' ? '#16a34a' : '#dc2626',
          shape: row.side === 'long' ? 'arrowUp' : 'arrowDown',
          text: `${label}${row.side === 'long' ? '매수' : '매도'}${row.leverage ? ` ${row.leverage}x` : ''}`,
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
    return markers;
  }, [laneId, currentSymbol.symbol, candles, gridTradesQuery.data]);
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
    });
  }, [summary, expertIndicators, market, timeframe, effectiveDirection]);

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
    queryFn: async ({ signal }) => { await staggerDelay('1D'); return serializeMtfFetch(() => fetchUnifiedChartData({ market, symbol: currentSymbol.symbol, timeframe: '1D', signal, timeoutMs: 12_000, hedge: false })); },
    enabled: mtfEnabledFor('1D'),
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
    ];
  }, [timeframe, summary, dataStatus, mtf1m.data, mtf1m.isError, mtf5m.data, mtf5m.isError, mtf15m.data, mtf15m.isError, mtf30m.data, mtf30m.isError, mtf1h.data, mtf1h.isError, mtf4h.data, mtf4h.isError, mtf1d.data, mtf1d.isError]);

  // --- 차트 지표 토글 -------------------------------------------------------
  // 보조지표는 기본이 꺼짐이다(대표 지시). 누른 것만 계산·표시한다.
  // 꺼져 있으면 지표 계산과 아래 패널 캔버스가 아예 생기지 않아 첫 로딩도 빨라진다.
  const [showMas, setShowMas] = useState(false);
  const [showBollinger, setShowBollinger] = useState(false);
  const [showVolume, setShowVolume] = useState(true);
  const [showRsi, setShowRsi] = useState(false);
  const [showMacd, setShowMacd] = useState(false);
  const [showObv, setShowObv] = useState(false);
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
    // 현재가 실선 — 차트 위에서 지금 가격 위치를 바로 볼 수 있게(대표 지시).
    const currentPriceForLine = liveQuote?.price
      ?? chartQuery.data?.normalization.candles.at(-1)?.close
      ?? null;
    if (typeof currentPriceForLine === 'number' && Number.isFinite(currentPriceForLine) && currentPriceForLine > 0) {
      lines.push({ price: currentPriceForLine, color: '#f59e0b', title: '현재가', style: 'solid' });
    }
    // 내 보유 평단가 — 지지/저항선처럼 차트에 선으로 표시한다(값이 없으면 그리지 않는다).
    const holdingAvgPrice = currentHolding?.averageEntryPrice;
    if (typeof holdingAvgPrice === 'number' && Number.isFinite(holdingAvgPrice) && holdingAvgPrice > 0) {
      const holdingSide = holdingSideOf(currentHolding, effectiveDirection === 'short' ? 'short' : 'long');
      lines.push({ price: holdingAvgPrice, color: '#a855f7', title: holdingSide === 'short' ? '숏 평단' : '롱 평단', style: 'solid' });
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
    return lines;
  }, [chartPriceLines, supportResistance, liveQuote?.price, chartQuery.data, currentHolding?.averageEntryPrice, currentHolding?.side, effectiveDirection, showTpSp]);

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
      setFeedLines((current) => appendFeedLines(current, drafts, now, nextFeedId));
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
      setFeedLines((current) => appendFeedLines(current, [draft], Date.now(), nextFeedId, 60, { skipDedupe: true }));
    }, 60_000);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [variant, feedContextKey]);

  // LLM 해설 — 이벤트(서명 변화)에서만 한 콜. 실패하면 규칙 기반 줄로 대체한다.
  // 봉이 그대로여도 1분 구간마다 다시 묻는다(AI 해설도 1분마다 최신 업데이트).
  const aiRefreshBucket = variant === 'office' && summary ? explanationRefreshBucket(timeframe) : undefined;
  const aiSignature = variant === 'office' && summary && analysisAllowed(feedDataStatus)
    ? explanationSignature({
        market,
        symbol: currentSymbol.symbol,
        timeframe,
        lastCandleTime: latest?.time ?? latestTime,
        summary,
        refreshBucket: aiRefreshBucket,
        direction: effectiveDirection,
      })
    : null;

  useEffect(() => {
    if (!aiSignature || !summary) return;
    const controller = new AbortController();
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
          // 같은 해설 블록이 캐시 재사용 등으로 연달아 중복 출력되지 않게 최근 줄과 비교한다.
          const recent = new Set(current.slice(-4).map((line) => line.text));
          const fresh = drafts.filter((draft) => !recent.has(draft.text));
          return appendFeedLines(current, fresh, now, nextFeedId);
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
  return (
    <div data-testid="trading-console" style={{ display: 'flex', flexDirection: 'column', gap: 10, minWidth: 0 }}>
      {/* 최상단: 4시장 선택 */}
      <section aria-label="4시장 선택" data-testid="trading-market-selector">
        <PixelTabs<LaneId>
          value={laneId}
          onChange={(next) => setLaneId(next)}
          tabs={LANES.map((item) => ({ id: item.id, label: item.label }))}
        />
      </section>

      {/* 차트 */}
      {/* 대표 지시(2026-12-13): 차트 상단의 '◆ 자동매매 작동중 · 시장명 · 실거래/모의' 칩 줄을 없앴다.
          작동 상태는 매매일지 칸의 작동 버튼 하나로만 보여준다(4시장 공통). */}
      <PixelPanel
        bodyStyle={{ padding: 0 }}
      >
        <div style={{ padding: 8, borderBottom: `1px solid ${PIXEL.line}`, display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
            <input
              aria-label="종목 검색"
              role="combobox"
              aria-expanded={searchOpen}
              aria-controls="floor-symbol-search-results"
              aria-autocomplete="list"
              value={symbolInput}
              onFocus={(event) => { setSearchOpen(true); event.currentTarget.select(); }}
              onChange={(event) => { setSymbolInput(event.target.value); setSearchOpen(true); }}
              onKeyDown={(event) => {
                if (event.key === 'Enter') applySymbol();
                if (event.key === 'Escape') { setSearchOpen(false); setSearchText(''); }
              }}
              placeholder={`${lane.label} 종목 검색 (예: ${lane.symbol})`}
              style={{
                flex: 1,
                minWidth: 0,
                height: 32,
                padding: '0 8px',
                border: `1px solid ${PIXEL.line}`,
                background: PIXEL.bg,
                color: PIXEL.text,
                fontFamily: PIXEL_MONO,
                fontSize: 12,
              }}
            />
            <PixelButton tone="gold" onClick={applySymbol}>적용</PixelButton>
          </div>
          {symbolError ? <p role="alert" style={{ margin: 0, fontFamily: PIXEL_MONO, fontSize: 10.5, color: PIXEL.red }}>{symbolError}</p> : null}
          {searchOpen ? (
            <div
              id="floor-symbol-search-results"
              role="listbox"
              aria-label={`${lane.label} 검색 결과`}
              data-testid="trading-symbol-search"
              style={{ border: `1px solid ${PIXEL.line}`, background: PIXEL.panelAlt, maxHeight: 224, overflowY: 'auto' }}
            >
              <p style={{ margin: 0, padding: '5px 8px', borderBottom: `1px solid ${PIXEL.line}`, fontFamily: PIXEL_MONO, fontSize: 9.5, lineHeight: 1.6, color: PIXEL.textMuted }}>
                {lane.label} 거래소 전체 종목에서 검색합니다. 고르면 차트가 그 종목으로 바뀝니다.
              </p>
              {searchText.length === 0 ? (
                <p style={{ margin: 0, padding: '8px', fontFamily: PIXEL_MONO, fontSize: 10.5, color: PIXEL.textMuted }}>
                  종목명 또는 심볼을 입력하세요. (예: {lane.defaultName}, {lane.symbol})
                </p>
              ) : searchQuery.isError ? (
                <div style={{ padding: '8px', display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <p style={{ margin: 0, fontFamily: PIXEL_MONO, fontSize: 10.5, lineHeight: 1.7, color: PIXEL.red }}>
                    {searchQuery.error instanceof Error ? searchQuery.error.message : '검색 결과를 불러오지 못했습니다.'}
                  </p>
                  <div>
                    <PixelButton onClick={() => void searchQuery.refetch()}>다시 시도</PixelButton>
                  </div>
                </div>
              ) : searchQuery.isLoading ? (
                <p style={{ margin: 0, padding: '8px', fontFamily: PIXEL_MONO, fontSize: 10.5, color: PIXEL.textMuted }}>검색 중</p>
              ) : searchOutcome === 'RESULTS_AVAILABLE' ? (
                <>
                  <p style={{ margin: 0, padding: '4px 8px', fontFamily: PIXEL_MONO, fontSize: 9.5, color: PIXEL.textMuted }}>
                    {searchResults.length}건{searchStale ? ' · 일부 거래소 목록은 읽지 못했습니다' : ''}
                  </p>
                  {searchResults.map((item) => {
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
                          width: '100%',
                          minHeight: 36,
                          display: 'flex',
                          alignItems: 'center',
                          gap: 8,
                          padding: '4px 8px',
                          border: 'none',
                          borderTop: `1px solid ${PIXEL.line}`,
                          background: selected ? PIXEL.bg : 'transparent',
                          color: PIXEL.text,
                          textAlign: 'left',
                          cursor: 'pointer',
                        }}
                      >
                        <span style={{ flex: 1, minWidth: 0, fontFamily: PIXEL_SANS, fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {item.displayName || item.koreanName || rawSymbol}
                        </span>
                        <span style={{ fontFamily: PIXEL_MONO, fontSize: 10.5, color: selected ? PIXEL.gold : PIXEL.textMuted }}>{rawSymbol}</span>
                        <span style={{ fontFamily: PIXEL_MONO, fontSize: 9, color: PIXEL.textMuted }}>{item.exchange}</span>
                      </button>
                    );
                  })}
                </>
              ) : searchOutcome === 'NO_MATCH' ? (
                <p style={{ margin: 0, padding: '8px', fontFamily: PIXEL_MONO, fontSize: 10.5, lineHeight: 1.7, color: PIXEL.textMuted }}>
                  {searchEmptyText} 심볼을 직접 입력하고 적용을 눌러도 됩니다.
                </p>
              ) : searchOutcome === 'PROVIDER_UNAVAILABLE' ? (
                <div style={{ padding: '8px', display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <p style={{ margin: 0, fontFamily: PIXEL_MONO, fontSize: 10.5, lineHeight: 1.7, color: PIXEL.textMuted }}>
                    거래소 목록을 일부만 읽었습니다. 결과가 비어 있을 수 있으니 잠시 후 다시 시도하세요.
                  </p>
                  <div>
                    <PixelButton onClick={() => void searchQuery.refetch()}>다시 시도</PixelButton>
                  </div>
                </div>
              ) : (
                <p style={{ margin: 0, padding: '8px', fontFamily: PIXEL_MONO, fontSize: 10.5, lineHeight: 1.7, color: PIXEL.textMuted }}>
                  검색 데이터를 읽지 못했습니다. 심볼을 직접 입력해 적용할 수 있습니다.
                </p>
              )}
            </div>
          ) : null}
          {/* 시간봉 버튼과 보조지표 버튼을 같은 4열 격자로 맞춰 위아래 칸이 정렬되게 한다.
              공급자 이름은 표시하지 않는다(대표 지시). */}
          <div data-testid="chart-timeframe-controls" style={CHART_CONTROL_GRID_STYLE}>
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
                    border: `1px solid ${selected ? PIXEL.gold : PIXEL.line}`,
                    background: selected ? PIXEL.panelAlt : PIXEL.bg,
                    color: selected ? PIXEL.gold : PIXEL.textMuted,
                  }}
                >
                  {TIMEFRAME_LABELS[item]}
                </button>
              );
            })}
          </div>
          {/* 보조지표 토글 — 같은 4열 격자로 시간봉 버튼 아래에 정렬한다. */}
          <div data-testid="chart-indicator-controls" style={{ ...CHART_CONTROL_GRID_STYLE, borderTop: `1px solid ${PIXEL.line}` }}>
            {([
              { id: 'ma', label: 'MA', on: showMas, toggle: () => setShowMas((value) => !value) },
              { id: 'bollinger', label: '볼린저', on: showBollinger, toggle: () => setShowBollinger((value) => !value) },
              { id: 'volume', label: '거래량', on: showVolume, toggle: () => setShowVolume((value) => !value) },
              { id: 'rsi', label: 'RSI', on: showRsi, toggle: () => setShowRsi((value) => !value) },
              { id: 'macd', label: 'MACD', on: showMacd, toggle: () => setShowMacd((value) => !value) },
              { id: 'obv', label: 'OBV', on: showObv, toggle: () => setShowObv((value) => !value) },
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
                  border: `1px solid ${item.on ? PIXEL.blue : PIXEL.line}`,
                  background: item.on ? 'rgba(77,157,255,0.10)' : PIXEL.bg,
                  color: item.on ? PIXEL.blue : PIXEL.textMuted,
                }}
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>

        {activePositions.length > 0 ? (
          <div
            data-testid="chart-active-position"
            style={{
              display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6,
              padding: '6px 8px', borderTop: `1px solid ${PIXEL.line}`,
              background: PIXEL.shell, fontFamily: PIXEL_SANS, fontSize: 10.5, color: PIXEL.textMuted,
            }}
          >
            <span style={{ fontWeight: 800, color: PIXEL.gold }}>자동 진입 보유</span>
            {activePositions.slice(0, 3).map((item) => {
              const isCurrent = chartPosition?.planId === item.planId;
              return (
                <span
                  key={item.planId}
                  data-testid={isCurrent ? 'chart-active-position-current' : 'chart-active-position-other'}
                  style={{
                    padding: '2px 6px', borderRadius: 4,
                    border: `1px solid ${isCurrent ? PIXEL.gold : PIXEL.line}`,
                    color: isCurrent ? PIXEL.gold : PIXEL.text,
                  }}
                >
                  {item.symbol} · {item.side === 'buy' || item.side === 'long' ? '롱' : '숏'}
                </span>
              );
            })}
            {activePositions.length > 3 ? <span>외 {activePositions.length - 3}종목</span> : null}
            {chartPosition ? (
              <span style={{ marginLeft: 'auto', display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                {chartPosition.stopPrice != null ? (
                  <span style={{ color: '#ef4444' }}>
                    손절 {formatChartPrice(chartPosition.stopPrice, market)}
                  </span>
                ) : null}
                {chartPosition.targetPrices.length > 0 ? (
                  <span style={{ color: '#3b82f6' }}>
                    목표 {chartPosition.targetPrices.map((price) => formatChartPrice(price, market)).join(' / ')}
                  </span>
                ) : null}
              </span>
            ) : (
              <span style={{ marginLeft: 'auto' }}>지금 보는 종목은 자동 보유 아님</span>
            )}
          </div>
        ) : null}

        <div style={{ minHeight: 180, padding: 4, background: '#ffffff' }}>          {chartQuery.isLoading && candles.length === 0 ? (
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
                showVolume={showVolume}
                height={180}
                resetKey={`${market}:${currentSymbol.symbol}:${timeframe}`}
                priceLines={chartLinesWithLevels}
                markers={chartMarkers}
                timeZone={chartMarketTimeZone(market)}
                pricePrecision={chartPricePrecision(market, latest?.close ?? null)}
                visibleBars={120}
              />
              {showRsi && rsiSeries ? <RsiChart candles={candles} rsi={rsiSeries} height={64} resetKey={`${market}:${currentSymbol.symbol}:${timeframe}`} visibleBars={120} /> : null}
              {showMacd && macdSeries ? <MacdChart candles={candles} macd={macdSeries} height={64} resetKey={`${market}:${currentSymbol.symbol}:${timeframe}`} visibleBars={120} /> : null}
              {showObv && obvSeries ? <ObvChart candles={candles} obv={obvSeries} height={64} resetKey={`${market}:${currentSymbol.symbol}:${timeframe}`} visibleBars={120} /> : null}
            </>
          )}
        </div>

        <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'center', alignItems: 'center', gap: 8, padding: '6px 8px', borderTop: `1px solid ${PIXEL.line}`, fontFamily: PIXEL_MONO, fontSize: 10.5, color: PIXEL.textMuted, textAlign: 'center' }}>
          <span style={{ color: PIXEL.text }}>{formatAssetLabel(currentSymbol.name, currentSymbol.symbol)}</span>
          {liveQuote?.price != null ? (
            <span>
              현재가 <span style={{ color: PIXEL.text, fontVariantNumeric: 'tabular-nums' }}>{formatChartPrice(liveQuote.price, market)}</span>
              {liveQuote.ageLabel ? <span style={{ color: PIXEL.gold }}> · {liveQuote.ageLabel}</span> : null}
            </span>
          ) : (
            <span>최근 봉 종가 <span style={{ color: PIXEL.text, fontVariantNumeric: 'tabular-nums' }}>{formatChartPrice(latest?.close, market)}</span></span>
          )}
          <span style={{ color: changePercent == null ? PIXEL.textMuted : changePercent >= 0 ? PIXEL.green : PIXEL.red }}>
            직전 봉 대비 {formatChartPercent(changePercent)}
          </span>
          {(() => {
            const avg = currentHolding?.averageEntryPrice ?? null;
            const cur = liveQuote?.price ?? latest?.close ?? null;
            if (avg == null || avg <= 0 || cur == null) return null;
            // 보유의 실제 방향(숏/롱)을 최우선으로 쓰고, 없으면 분석 모드 방향을 쓴다.
            const side = holdingSideOf(currentHolding, effectiveDirection === 'short' ? 'short' : 'long');
            const leverage = holdingLeverageOf(currentHolding);
            const result = holdingReturnPercent({ side, averageEntryPrice: avg, price: cur, leverage });
            const pct = result.leveragedPercent;
            if (pct == null) return null;
            return (
              <span style={{ color: pct >= 0 ? PIXEL.green : PIXEL.red }}>
                {side === 'short' ? '숏 평단' : '롱 평단'} 대비 {formatChartPercent(pct)}
                {result.leverageApplied ? <span style={{ color: PIXEL.gold }}> ×{leverage}</span> : null}
              </span>
            );
          })()}
          <button
            type="button"
            aria-expanded={chartExpanded}
            onClick={() => setChartExpanded(true)}
            style={{
              minHeight: 24,
              padding: '0 8px',
              border: `1px solid ${PIXEL.goldDim}`,
              background: PIXEL.panelAlt,
              color: PIXEL.gold,
              fontFamily: PIXEL_SANS,
              fontSize: 10.5,
              cursor: 'pointer',
            }}
          >
            전체 차트
          </button>
        </div>

        {/* AI 생중계 — 차트와 같은 칸 안, 차트 바로 아래에 구분선으로 나눠 넣는다(대표 지시).
            차트 갱신·해설·1분 스냅샷이 시간순으로 쌓인다. */}
        {variant === 'office' ? (
          <LiveFeedPanel
            embedded
            lines={feedLines}
            contextLabel={`${formatAssetLabel(currentSymbol.name, currentSymbol.symbol)} · ${TIMEFRAME_LABELS[timeframe]}`}
          />
        ) : null}
      </PixelPanel>

      {/* 사무실 탭: 차트 아래에 평면도가 들어온다 */}
      {variant === 'office' ? middleSlot : null}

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
          {laneId === 'FUTURES' ? (
            <>
              <ManualOrderPanel
                symbol={currentSymbol.symbol}
                onOrdered={() => { void gridTradesQuery.refetch(); }}
              />
              <FuturesGridPositions
                symbol={currentSymbol.symbol}
                onAnalyzed={() => { void gridTradesQuery.refetch(); }}
              />
            </>
          ) : null}
          <TradingDashboard
            running={laneRunning}
            runBusy={runBusy}
            statusLoading={statusQuery.isLoading}
            capitalKrw={policy?.totalCapitalKrw ?? null}
            marketLabel={lane.label}
            candles={candles ?? []}
            onToggleRun={() => void toggleRun()}
            onOpenSettings={onOpenAutoTrading}
            blocked={Boolean(policy?.emergencyStopped || policy?.newEntriesStopped)}
            onResumed={() => { void statusQuery.refetch(); }}
            futures={laneId === 'FUTURES'}
            runControlSlot={(
              <MarketRunControls
                running={laneRunning}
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
          />
          {/* 자동매매 제어는 화면 맨 아래 한 곳, 버튼 1개로 통일했다. */}
        </>
      ) : null}

      {/* 연구소 탭: 종합분석 → 실시간분석 (전광판·캐릭터 평면도 제거) */}
      {variant === 'office' ? (
        <>
          <LiveAgentConsole
            market={market}
            symbol={currentSymbol.symbol}
            contextLabel={`${formatAssetLabel(currentSymbol.name, currentSymbol.symbol)} · ${TIMEFRAME_LABELS[timeframe]}`}
            ai={aiState}
            summary={summary}
            dataStatus={dataStatus}
            session={session}
            lastUpdatedLabel={lastUpdatedLabel}
            liveQuote={liveQuote}
            holding={currentHolding}
            direction={effectiveDirection}
            showDirectionToggle={directionEditable}
            onDirectionChange={setDirection}
            timeframe={timeframe}
            timeframeLabel={TIMEFRAME_LABELS[timeframe]}
            rows={multiTimeframe}
            currentPrice={liveQuote?.price ?? latest?.close ?? summary?.latestClose ?? null}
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
          />
          <ChartAnalysisPanel
            summary={summary}
            market={market}
            laneLabel={lane.label}
            displayName={currentSymbol.name}
            symbol={currentSymbol.symbol}
            timeframe={timeframe}
            dataStatus={dataStatus}
            chartFailed={chartQuery.isError}
            chartLoading={chartLoading}
            volumeRatioMissing={latestVolumeMissing}
            session={session}
            lastUpdatedLabel={lastUpdatedLabel}
            livePrice={liveQuote?.price ?? null}
            expertReads={expertReads}
            multiTimeframe={multiTimeframe}
            direction={effectiveDirection}
            onSelectTimeframe={setTimeframe}
            holdingAvgPrice={currentHolding?.averageEntryPrice ?? null}
            holdingQuantity={currentHolding?.quantity ?? null}
            holdingSide={holdingSideOf(currentHolding, effectiveDirection === 'short' ? 'short' : 'long')}
            holdingLeverage={holdingLeverageOf(currentHolding)}
          />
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
                  flexWrap: 'wrap',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 8,
                  padding: '8px 10px',
                  borderBottom: `1px solid ${PIXEL.line}`,
                  background: PIXEL.shell,
                  textAlign: 'center',
                }}
              >
                <strong style={{ fontSize: 14, color: PIXEL.text }}>
                  {formatAssetLabel(currentSymbol.name, currentSymbol.symbol)}
                </strong>
                <span style={{ fontFamily: PIXEL_MONO, fontSize: 11, color: PIXEL.textMuted }}>
                  {lane.label} · {TIMEFRAME_LABELS[timeframe]} · {formatChartPrice(latest?.close, market)}
                </span>
                <span style={{ display: 'flex', gap: 4, flexWrap: 'wrap', justifyContent: 'center' }}>
                  {CHART_TIMEFRAMES.map((item) => (
                    <button
                      key={item}
                      type="button"
                      aria-pressed={item === timeframe}
                      onClick={() => setTimeframe(item)}
                      style={{
                        minHeight: 24,
                        padding: '0 8px',
                        border: `1px solid ${item === timeframe ? PIXEL.gold : PIXEL.line}`,
                        background: item === timeframe ? PIXEL.panelAlt : PIXEL.bg,
                        color: item === timeframe ? PIXEL.gold : PIXEL.textMuted,
                        fontFamily: PIXEL_SANS,
                        fontSize: 11,
                        cursor: 'pointer',
                      }}
                    >
                      {TIMEFRAME_LABELS[item]}
                    </button>
                  ))}
                </span>
                <button
                  type="button"
                  onClick={() => setChartExpanded(false)}
                  style={{
                    minHeight: 26,
                    marginLeft: 'auto',
                    padding: '0 10px',
                    border: `1px solid ${PIXEL.line}`,
                    background: PIXEL.panel,
                    color: PIXEL.text,
                    fontFamily: PIXEL_SANS,
                    fontSize: 12,
                    cursor: 'pointer',
                  }}
                >
                  닫기
                </button>
              </header>
              <div
                data-testid="full-chart-indicator-controls"
                style={{ flexShrink: 0, display: 'flex', flexWrap: 'wrap', gap: 4, justifyContent: 'center', padding: '6px 8px', borderBottom: `1px solid ${PIXEL.line}`, background: PIXEL.shell }}
              >
                {([
                  { id: 'ma', label: 'MA', on: showMas, toggle: () => setShowMas((value) => !value) },
                  { id: 'bollinger', label: '볼린저', on: showBollinger, toggle: () => setShowBollinger((value) => !value) },
                  { id: 'volume', label: '거래량', on: showVolume, toggle: () => setShowVolume((value) => !value) },
                  { id: 'rsi', label: 'RSI', on: showRsi, toggle: () => setShowRsi((value) => !value) },
                  { id: 'macd', label: 'MACD', on: showMacd, toggle: () => setShowMacd((value) => !value) },
                  { id: 'obv', label: 'OBV', on: showObv, toggle: () => setShowObv((value) => !value) },
                  { id: 'support-resistance', label: '지지/저항', on: showSupportResistance, toggle: () => setShowSupportResistance((value) => !value) },
                  { id: 'tp-sp', label: 'TP/SP', on: showTpSp, toggle: () => setShowTpSp((value) => !value) },
                ] as const).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    aria-pressed={item.on}
                    data-testid={`full-chart-indicator-${item.id}`}
                    onClick={item.toggle}
                    style={{
                      minHeight: 26, padding: '0 8px',
                      border: `1px solid ${item.on ? PIXEL.blue : PIXEL.line}`,
                      background: item.on ? 'rgba(77,157,255,0.10)' : PIXEL.bg,
                      color: item.on ? PIXEL.blue : PIXEL.textMuted,
                      fontFamily: PIXEL_SANS, fontSize: 11, cursor: 'pointer',
                    }}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
              <div style={{ flex: 1, minHeight: 0, padding: 6, display: 'flex', flexDirection: 'column', background: '#ffffff' }}>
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
                    showVolume={showVolume}
                    height={Math.max(200, (viewportHeight || 720) - 112 - (showRsi ? 70 : 0) - (showMacd ? 70 : 0) - (showObv ? 70 : 0))}
                    resetKey={`${market}:${currentSymbol.symbol}:${timeframe}`}
                    priceLines={chartLinesWithLevels}
                    markers={chartMarkers}
                    timeZone={chartMarketTimeZone(market)}
                    pricePrecision={chartPricePrecision(market, latest?.close ?? null)}
                    visibleBars={120}
                  />
                )}
                {candles.length > 0 && showRsi && rsiSeries ? <RsiChart candles={candles} rsi={rsiSeries} height={64} resetKey={`${market}:${currentSymbol.symbol}:${timeframe}`} visibleBars={120} /> : null}
                {candles.length > 0 && showMacd && macdSeries ? <MacdChart candles={candles} macd={macdSeries} height={64} resetKey={`${market}:${currentSymbol.symbol}:${timeframe}`} visibleBars={120} /> : null}
                {candles.length > 0 && showObv && obvSeries ? <ObvChart candles={candles} obv={obvSeries} height={64} resetKey={`${market}:${currentSymbol.symbol}:${timeframe}`} visibleBars={120} /> : null}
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

/** AI 생중계 — 차트 갱신·해설·1분 스냅샷이 시간순으로 쌓이는 기록 패널(주문 지시 아님). */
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
  useEffect(() => {
    const node = scrollRef.current;
    if (!node) return;
    node.scrollTop = node.scrollHeight;
  }, [lines.length]);
  const body = (
    <>
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 2,
          padding: '5px 8px',
          borderBottom: `1px solid ${PIXEL.line}`,
          background: PIXEL.shell,
          fontFamily: PIXEL_MONO,
          fontSize: 11,
          letterSpacing: '0.06em',
          color: PIXEL.gold,
          textAlign: 'center',
        }}
      >
        <span style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8 }}>
          <span aria-hidden="true" style={{ color: PIXEL.goldDim }}>◆</span>
          <span>AI 생중계</span>
        </span>
        <span style={{ fontFamily: PIXEL_MONO, fontSize: 10, letterSpacing: 0, color: PIXEL.textMuted, textAlign: 'center' }}>{contextLabel}</span>
      </div>
      <div ref={scrollRef} style={{ maxHeight: embedded ? 180 : 240, overflowY: 'auto' }}>
        {lines.length === 0 ? (
          <p style={{ margin: 0, padding: '10px 12px', fontFamily: PIXEL_MONO, fontSize: 10.5, color: PIXEL.textMuted, textAlign: 'center' }}>
            아직 기록이 없습니다. 차트가 갱신되면 여기에 쌓입니다.
          </p>
        ) : (
          <ul style={{ listStyle: 'none', margin: 0, padding: '4px 0' }}>
            {lines.map((line) => (
              <li
                key={line.id}
                style={{
                  display: 'flex',
                  gap: 8,
                  alignItems: 'baseline',
                  justifyContent: 'center',
                  padding: '4px 10px',
                  fontFamily: PIXEL_MONO,
                  fontSize: 10.5,
                  lineHeight: 1.7,
                  textAlign: 'center',
                  color: line.tone === 'ok' ? PIXEL.green : line.tone === 'warn' ? PIXEL.gold : line.tone === 'error' ? PIXEL.red : PIXEL.text,
                }}
              >
                <span style={{ minWidth: 0, wordBreak: 'break-word' }}>
                  <span style={{ color: PIXEL.textMuted }}>{CONSOLE_SPEAKER} · </span>
                  {line.text}
                </span>
                <span style={{ color: PIXEL.textMuted, flexShrink: 0, fontSize: 9.5 }}>
                  {line.at == null ? '상태' : clockText(new Date(line.at).toISOString())}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </>
  );
  if (embedded) {
    return (
      <div
        data-testid="ai-live-feed"
        data-embedded="true"
        style={{ minWidth: 0, borderTop: `2px solid ${PIXEL.line}`, background: PIXEL.panelAlt }}
      >
        {body}
      </div>
    );
  }
  return (
    <div data-testid="ai-live-feed" style={{ minWidth: 0 }}>
      <PixelPanel title={null} bodyStyle={{ padding: 0 }}>
        {body}
      </PixelPanel>
    </div>
  );
}

function LiveAgentConsole({
  market,
  symbol,
  contextLabel,
  ai,
  summary,
  dataStatus,
  session,
  lastUpdatedLabel,
  liveQuote,
  holding,
  direction = 'long',
  showDirectionToggle = false,
  onDirectionChange,
  timeframe,
  timeframeLabel,
  rows,
  currentPrice,
  externalEvidence,
  newsEvidence,
}: {
  market: AnalysisMarket;
  symbol: string;
  contextLabel: string;
  ai: { status: 'idle' | 'loading' | 'ok' | 'error'; provider: string | null; model: string | null; message: string | null };
  summary: ChartBoardSummary | null;
  dataStatus: ChartDataStatus;
  session: MarketSession;
  lastUpdatedLabel: string;
  liveQuote: { price: number | null; changePercent: number | null; updatedAt: string | null; ageLabel: string | null } | null;
  holding?: FloorHolding | null;
  direction?: TradeDirection;
  showDirectionToggle?: boolean;
  onDirectionChange?: (next: TradeDirection) => void;
  timeframe: UnifiedChartTimeframe;
  timeframeLabel: string;
  rows: TimeframeRow[];
  currentPrice: number | null;
  externalEvidence: {
    financials: FinancialEvidence | null;
    flow: FlowEvidence | null;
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
}) {
  // AI 해설 상태는 사실만 표시한다(모델/공급자 미확인 시 '—', 추정 금지).
  const aiStatusLabel = ai.status === 'loading'
    ? 'AI 해설 생성 중'
    : ai.status === 'error'
      ? 'AI 해설 실패'
      : ai.status === 'ok'
        ? `AI ${ai.provider ?? '—'}${ai.model ? `/${ai.model}` : ''}`
        : 'AI 대기';
  const aiStatusTone: 'ok' | 'warn' | 'error' | 'idle' = ai.status === 'ok'
    ? 'ok' : ai.status === 'error' ? 'error' : ai.status === 'loading' ? 'warn' : 'idle';
  // 장 마감으로 마지막 봉이 오래된 경우는 '지연'이 아니다. 그대로 정직하게 구분한다.
  const staleBecauseClosed = session.open === false && (dataStatus === 'stale' || dataStatus === 'delayed');
  const statusText = staleBecauseClosed ? `장 마감 · ${DATA_STATUS_TEXT[dataStatus]}` : DATA_STATUS_TEXT[dataStatus];

  const directionColor = (tone: 'ok' | 'warn' | 'error' | 'idle') =>
    (tone === 'ok' ? PIXEL.green : tone === 'error' ? PIXEL.red : tone === 'warn' ? PIXEL.gold : PIXEL.text);

  // 신호검색기에서 고른 종목과 같은 시장·심볼이면 13인 연구위원회 합의를 함께 표시한다(자연 연결).
  // 이 화면은 AnalysisSelectionProvider 바깥에서 렌더될 수 있어 저장소 값 + 갱신 이벤트로 읽는다.
  const [storedSelection, setStoredSelection] = useState<AnalysisSelection | null>(() => readStoredSelection());
  useEffect(() => {
    const update = () => setStoredSelection(readStoredSelection());
    update();
    window.addEventListener('storage', update);
    window.addEventListener('sa-analysis-selection-updated', update);
    return () => {
      window.removeEventListener('storage', update);
      window.removeEventListener('sa-analysis-selection-updated', update);
    };
  }, []);
  const selectionCommittee = storedSelection?.committee
    && storedSelection.market === market
    && storedSelection.ticker.replace(/^KRW-/u, '').toUpperCase() === symbol.replace(/^KRW-/u, '').toUpperCase()
    ? storedSelection.committee
    : null;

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

  // 종합 소견 — 다중 시간봉 + 차트 + 재무·수급·공시·뉴스 + 내 평단을 합친 규칙 판정.
  const opinion = useMemo(() => buildComprehensiveOpinion({
    market,
    timeframe,
    timeframeLabel,
    summary,
    rows,
    verdict: aggregateTimeframeVerdict(rows),
    currentPrice,
    holding: opinionHolding,
    evidence: { ...externalEvidence, committee: selectionCommittee },
    direction,
  }), [market, timeframe, timeframeLabel, summary, rows, currentPrice, opinionHolding, externalEvidence, selectionCommittee, direction]);

  // 판단 기준 — 방향은 분봉을 뺀 1H·4H·1D 확정봉 추세가 정한다(깜빡임 방지).
  const htfVerdict = useMemo(() => higherTimeframeVerdict(rows), [rows]);
  const htfScoreText = `${htfVerdict.score >= 0 ? '+' : ''}${htfVerdict.score.toFixed(2)}`;

  const [evidenceOpen, setEvidenceOpen] = useState(false);
  const closeEvidence = () => setEvidenceOpen(false);

  return (
    <div data-testid="agent-console" style={{ minWidth: 0 }}>
      <PixelPanel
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
                        fontSize: 10.5,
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
        bodyStyle={{ padding: '10px 10px 0' }}
      >
        <div data-testid="agent-status-box" style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center', justifyContent: 'center', margin: 0, padding: '8px 10px', border: `1px solid ${PIXEL.line}`, background: PIXEL.bg, fontFamily: PIXEL_MONO, fontSize: 10, color: PIXEL.textMuted, textAlign: 'center' }}>
          <span style={{ color: PIXEL.text }}>{direction === 'short' ? `숏 전용 · ${contextLabel}` : contextLabel}</span>
          {summary ? (
            <span>
              현재 추세{' '}
              <span style={{ color: directionColor(directionTrendTone(summary.trend, direction)), fontWeight: 700 }}>
                {summary.trend}
              </span>
              {direction === 'short' ? <span style={{ color: PIXEL.textMuted }}>({directionTrendNote(summary.trend, 'short')})</span> : null}
              {' · '}{direction === 'short' ? '숏 신호' : '신호'}{' '}
              <span style={{ color: directionColor(directionSignalTone(summary.signal, direction)), fontWeight: 700 }}>
                {direction === 'short' ? directionSignalLabel(summary.signal, direction) : SIGNAL_TEXT[summary.signal]}
              </span>
            </span>
          ) : null}
          <span>{session.open === false ? `${session.label} · 마지막 봉 기준` : statusText}</span>
          <span>갱신 <span style={{ color: PIXEL.text, fontVariantNumeric: 'tabular-nums' }}>{lastUpdatedLabel}</span></span>
          <span>직전봉 <span style={{ color: summary?.changePercent == null ? PIXEL.text : (summary.changePercent >= 0 ? PIXEL.green : PIXEL.red), fontVariantNumeric: 'tabular-nums' }}>{summary ? formatChartPercent(summary.changePercent) : '—'}</span></span>
          <span>RSI14 <span style={{ color: PIXEL.text, fontVariantNumeric: 'tabular-nums' }}>{summary?.rsi14 == null ? '—' : summary.rsi14.toFixed(1)}</span></span>
          {/* 완료봉 표시는 뺐고 그 자리에 현재가를 둔다(대표 지시). */}
          <span>
            현재가{' '}
            <span style={{ color: PIXEL.text, fontVariantNumeric: 'tabular-nums' }}>
              {liveQuote?.price != null
                ? formatChartPrice(liveQuote.price, market)
                : summary ? formatChartPrice(summary.latestClose, market) : '—'}
            </span>
            {liveQuote?.ageLabel ? <span style={{ color: PIXEL.gold }}> · {liveQuote.ageLabel}</span> : null}
          </span>
          {/* 내 보유 중이면 계좌의 실제 평단가를 그대로 보여준다(값이 없으면 표시하지 않는다). */}
          {holding && holding.averageEntryPrice != null ? (() => {
            const avg = holding.averageEntryPrice!;
            const cur = currentPrice ?? summary?.latestClose ?? null;
            const result = holdingReturnPercent({ side: holdingSide, averageEntryPrice: avg, price: cur, leverage: holdingLeverage });
            const pct = result.leveragedPercent;
            return (
              <span>
                {holdingSide === 'short' ? '숏 평단' : '롱 평단'}{' '}
                <span style={{ color: PIXEL.text, fontVariantNumeric: 'tabular-nums' }}>{formatChartPrice(avg, market)}</span>
                {pct != null ? (
                  <span style={{ color: pct >= 0 ? PIXEL.green : PIXEL.red }}> ({formatChartPercent(pct)})</span>
                ) : null}
                {result.leverageApplied ? <span style={{ color: PIXEL.gold }}> ×{holdingLeverage}</span> : null}
                {holding.quantity != null ? <span> · 수량 {holding.quantity}</span> : null}
              </span>
            );
          })() : null}
          <PixelChip tone={aiStatusTone}>{aiStatusLabel}</PixelChip>
        </div>

        {/* 판단 기준 한 줄 — 추세가 계속 뒤집혀 보일 때 무엇을 따라야 하는지 고정해 보여준다. */}
        <div
          data-testid="decision-basis"
          style={{ marginTop: -1, padding: '6px 10px', border: `1px solid ${PIXEL.line}`, background: PIXEL.panelAlt, textAlign: 'center', fontFamily: PIXEL_MONO, fontSize: 10, lineHeight: 1.55, color: PIXEL.textMuted }}
        >
          판단 기준은 <span style={{ color: PIXEL.text }}>1H·4H·1D 확정봉 종가</span> 추세입니다(분봉·진행봉 제외).
          {' '}현재 상위 추세{' '}
          <span style={{ color: htfVerdict.verdict === '상승 우위' ? PIXEL.green : htfVerdict.verdict === '하락 우위' ? PIXEL.red : PIXEL.gold, fontWeight: 700 }}>
            {htfVerdict.verdict}
          </span>
          <span> ({htfScoreText}{htfVerdict.used > 0 ? ` · 합의 ${htfVerdict.agreementPercent}%` : ''})</span>
          {htfVerdict.verdict === '혼조' || htfVerdict.verdict === '판정 불가'
            ? <span> — 상위 추세가 엇갈리면 방향을 따라가지 않고 관망합니다.</span>
            : <span> — 현재 봉({timeframeLabel})이 반대로 보여도 상위 추세가 바뀌기 전까지는 이 방향을 기준으로 봅니다.</span>}
        </div>

        {/* 종합분석 본문 — 다중 시간봉·현재 봉·지지/저항·재무·수급·소식·내 평단을 한 칸에 합쳐 판단한다. */}
        <div data-testid="comprehensive-opinion" style={{ padding: '8px 10px', marginTop: -1, border: `1px solid ${PIXEL.line}`, borderTop: 'none', background: PIXEL.bg, fontFamily: PIXEL_MONO, fontSize: 10.5, lineHeight: 1.65, color: PIXEL.text }}>
          <p
            data-testid="comprehensive-opinion-headline"
            style={{
              margin: '2px 0 0',
              textAlign: 'center',
              fontWeight: 700,
              color: directionColor(opinion.actionTone),
              wordBreak: 'break-word',
            }}
          >
            {sentenceLines(opinion.headline).map((line, index) => (
              <span key={index} style={{ display: 'block' }}>{line}</span>
            ))}
          </p>
          {(opinion.lines.length > 0 || opinion.holdingLines.length > 0) ? (
            <ul data-testid="comprehensive-opinion-lines" style={{ listStyle: 'none', margin: '6px 0 0', padding: 0 }}>
              {opinion.lines.filter((line) => line.key !== 'timeframe').map((line) => {
                const clickable = line.key === 'newsDisclosure';
                const body = (
                  <>
                    <p style={{ margin: 0, fontSize: 9.5, letterSpacing: '0.04em', color: clickable ? PIXEL.gold : PIXEL.textMuted }}>
                      {line.label}{clickable ? ' · 눌러서 보기' : ''}
                    </p>
                    <p style={{ margin: '1px 0 0', wordBreak: 'break-word' }}>
                      <span style={{ color: directionColor(line.tone), fontWeight: 700, marginRight: 6, fontVariantNumeric: 'tabular-nums' }}>{line.value}</span>
                      <span style={{ color: PIXEL.textMuted }}><ReadText text={line.read} /></span>
                    </p>
                  </>
                );
                return (
                  <li key={line.key} data-testid={`opinion-line-${line.key}`} style={{ padding: '6px 4px', borderTop: `1px solid ${PIXEL.line}`, textAlign: 'center' }}>
                    {clickable ? (
                      <button
                        type="button"
                        data-testid="opinion-evidence-open"
                        onClick={() => setEvidenceOpen(true)}
                        style={{ width: '100%', display: 'block', padding: 0, border: 'none', background: 'transparent', color: 'inherit', font: 'inherit', cursor: 'pointer' }}
                      >
                        {body}
                      </button>
                    ) : body}
                  </li>
                );
              })}
              {opinion.holdingLines.map((line) => (
                <li key={`holding-${line.key}`} data-testid={`opinion-holding-${line.key}`} style={{ padding: '6px 4px', borderTop: `1px solid ${PIXEL.line}`, textAlign: 'center' }}>
                  <p style={{ margin: 0, fontSize: 9.5, letterSpacing: '0.04em', color: PIXEL.gold, fontWeight: 700 }}>{line.label}</p>
                  <p style={{ margin: '1px 0 0', wordBreak: 'break-word' }}>
                    <span style={{ color: directionColor(line.tone), fontWeight: 700, marginRight: 6, fontVariantNumeric: 'tabular-nums' }}>{line.value}</span>
                    <span style={{ color: PIXEL.textMuted }}><ReadText text={line.read} /></span>
                  </p>
                </li>
              ))}
            </ul>
          ) : null}
        </div>

        <div style={{ height: 10 }} />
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

function ChartAnalysisPanel({
  summary,
  market,
  laneLabel,
  displayName,
  symbol,
  timeframe,
  dataStatus,
  chartFailed,
  chartLoading,
  volumeRatioMissing,
  session,
  lastUpdatedLabel,
  livePrice,
  expertReads,
  multiTimeframe,
  direction = 'long',
  onSelectTimeframe,
  holdingAvgPrice = null,
  holdingQuantity = null,
  holdingSide = null,
  holdingLeverage = null,
}: {
  summary: ChartBoardSummary | null;
  market: AnalysisMarket;
  laneLabel: string;
  displayName: string;
  symbol: string;
  timeframe: UnifiedChartTimeframe;
  dataStatus: ChartDataStatus;
  chartFailed: boolean;
  chartLoading: boolean;
  volumeRatioMissing: boolean;
  session: MarketSession;
  lastUpdatedLabel: string;
  livePrice: number | null;
  expertReads: ExpertRead[];
  multiTimeframe: TimeframeRow[];
  direction?: TradeDirection;
  onSelectTimeframe: (timeframe: UnifiedChartTimeframe) => void;
  holdingAvgPrice?: number | null;
  holdingQuantity?: number | null;
  /** 보유의 실제 포지션 방향(계좌 기준). 없으면 분석 모드 방향을 쓴다. */
  holdingSide?: HoldingSide | null;
  /** 보유의 실제 레버리지(양수). 미확인은 null — 적용하지 않는다. */
  holdingLeverage?: number | null;
}) {
  // 평단 손익은 보유의 실제 방향(숏/롱)을 최우선으로 쓰고 레버리지를 곱해 등락률로 보여준다.
  const effectiveHoldingSide: HoldingSide = holdingSide ?? (direction === 'short' ? 'short' : 'long');
  const holdingReturn = holdingReturnPercent({
    side: effectiveHoldingSide,
    averageEntryPrice: holdingAvgPrice,
    price: livePrice ?? summary?.latestClose ?? null,
    leverage: holdingLeverage,
  });
  const holdingPnlPercent = holdingReturn.leveragedPercent;
  const holdingLeverageApplied = holdingReturn.leverageApplied;
  const directionColor = (tone: 'ok' | 'warn' | 'error' | 'idle') =>
    (tone === 'ok' ? PIXEL.green : tone === 'error' ? PIXEL.red : tone === 'warn' ? PIXEL.gold : PIXEL.text);
  const changeTone = summary == null || summary.changePercent == null
    ? PIXEL.textMuted
    : summary.changePercent >= 0 ? PIXEL.green : PIXEL.red;
  // 장 마감 때문에 봉이 오래된 경우를 '오래된 데이터'로 오해하지 않게 구분한다.
  const staleBecauseClosed = session.open === false && (dataStatus === 'stale' || dataStatus === 'delayed');
  const statusLabelText = staleBecauseClosed
    ? '장 마감 기준'
    : chartDataStatusLabel(dataStatus);
  return (
    <div data-testid="office-chart-analysis" style={{ minWidth: 0 }}>
      <PixelPanel
        title={direction === 'short' ? `실시간분석(숏 전용) · ${laneLabel}(${timeframeTitleLabel(timeframe)})` : `실시간분석 · ${laneLabel}(${timeframeTitleLabel(timeframe)})`}
        right={summary
          ? (
            <PixelChip tone={direction === 'short' ? directionSignalTone(summary.signal, 'short') : SIGNAL_TONE[summary.signal]}>
              {direction === 'short'
                ? `숏 신호 ${directionSignalLabel(summary.signal, 'short')}`
                : `신호 ${SIGNAL_LABEL[summary.signal]}`}
            </PixelChip>
          )
          : <PixelChip tone="idle">분석 없음</PixelChip>}
      >
        {!summary ? (
          <p style={{ margin: 0, fontFamily: PIXEL_MONO, fontSize: 10.5, lineHeight: 1.7, color: PIXEL.textMuted }}>
            {chartLoading
              ? '차트 데이터를 확인하는 중입니다.'
              : chartFailed
                ? '차트 연결 오류로 분석을 만들 수 없습니다.'
                : '캔들이 2개 미만이라 분석을 만들지 않습니다. 심볼과 시간봉을 확인하세요.'}
          </p>
        ) : (
          <>
            <div data-testid="analysis-status-box" style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'center', alignItems: 'baseline', gap: 8, padding: '6px 8px', border: `1px solid ${PIXEL.line}`, background: PIXEL.bg, textAlign: 'center', fontFamily: PIXEL_MONO, fontSize: 10.5, color: PIXEL.textMuted }}>
              <span style={{ color: PIXEL.text }}>{formatAssetLabel(displayName, symbol)}</span>
              {/* 현재가 — 실시간 시세가 있으면 그 값을 쓰고, 없을 때만 마지막 봉 종가를 쓴다. */}
              <span style={{ fontVariantNumeric: 'tabular-nums' }}>현재가 {formatChartPrice(livePrice ?? summary.latestClose, market)}</span>
              <span>{TIMEFRAME_LABELS[timeframe]}</span>
              {/* 데이터 부족·정상 문구는 쓰지 않는다 — 실제 값이 있는 항목만 보여준다. */}
              {staleBecauseClosed || (dataStatus !== 'ok' && dataStatus !== 'insufficient') ? <span>{statusLabelText}</span> : null}
              <span>갱신 <span style={{ color: PIXEL.text }}>{lastUpdatedLabel}</span></span>
              {holdingAvgPrice != null ? (
                <span style={{ fontVariantNumeric: 'tabular-nums' }}>
                  {effectiveHoldingSide === 'short' ? '숏 평단' : '롱 평단'} <span style={{ color: PIXEL.text }}>{formatChartPrice(holdingAvgPrice, market)}</span>
                  {holdingPnlPercent != null ? (
                    <span style={{ color: holdingPnlPercent >= 0 ? PIXEL.green : PIXEL.red }}>
                      {' '}({formatChartPercent(holdingPnlPercent)})
                    </span>
                  ) : null}
                  {holdingLeverageApplied ? <span style={{ color: PIXEL.gold }}> ×{holdingLeverage}</span> : null}
                  {holdingQuantity != null ? <span> · 수량 {holdingQuantity}</span> : null}
                </span>
              ) : null}
              <span style={{ flexBasis: '100%', color: changeTone, fontVariantNumeric: 'tabular-nums' }}>
                직전 봉 대비 {formatChartPercent(summary.changePercent)}
              </span>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 6, marginTop: 8 }}>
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
              {/* 완료 봉 칸은 뺐다 — 그 자리에 현재가를 둔다(대표 지시). */}
              <Tile label="현재가" value={formatChartPrice(livePrice ?? summary.latestClose, market)} note={TIMEFRAME_LABELS[timeframe]} />
              <Tile label="지지 참고" value={formatChartPrice(summary.support, market)} note="최근 저점 기준" />
              <Tile label="저항 참고" value={formatChartPrice(summary.resistance, market)} note="최근 고점 기준" />
            </div>

            <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'center', alignItems: 'center', gap: 8, marginTop: 8, padding: '6px 8px', border: `1px solid ${PIXEL.line}`, background: PIXEL.bg, textAlign: 'center', fontFamily: PIXEL_MONO, fontSize: 10.5, color: PIXEL.textMuted }}>
              {summary.rsi14 != null ? <span>RSI14 <span style={{ color: PIXEL.text }}>{summary.rsi14.toFixed(1)}</span></span> : null}
              {summary.macdHistogram != null ? <span>MACD hist <span style={{ color: summary.macdHistogram >= 0 ? PIXEL.green : PIXEL.red }}>{signedText(summary.macdHistogram)}</span></span> : null}
              {!volumeRatioMissing && summary.volumeRatio20 != null ? <span>거래량(20) <span style={{ color: PIXEL.text }}>{ratioText(summary.volumeRatio20)}</span></span> : null}
            </div>

            {/* 타임프레임별 분석 — 실제로 계산된 봉이 있는 시간봉만 보여준다(없는 칸은 만들지 않는다). */}
            {multiTimeframe.some((row) => row.summary != null) ? (
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 6, marginTop: 8 }}>
              {multiTimeframe.filter((row) => row.summary != null).map((row) => (
                // 칸 안을 반으로 나눈다 — 왼쪽은 봉·추세/신호, 오른쪽은 RSI·완료봉. 모든 칸이 같은 폭·같은 정렬을 쓴다.
                <button
                  key={row.key}
                  type="button"
                  data-testid={`mtf-cell-${row.key}`}
                  aria-pressed={row.key === timeframe}
                  onClick={() => onSelectTimeframe(row.key as UnifiedChartTimeframe)}
                  style={{
                    minWidth: 0, width: '100%', padding: '7px 8px', cursor: 'pointer', textAlign: 'center',
                    border: `1px solid ${row.key === timeframe ? PIXEL.gold : PIXEL.line}`,
                    background: row.key === timeframe ? PIXEL.panelAlt : PIXEL.bg,
                    color: 'inherit', font: 'inherit',
                  }}
                >
                  <p style={{ margin: 0, textAlign: 'center', fontFamily: PIXEL_MONO, fontSize: 9.5, color: PIXEL.textMuted }}>{row.label}</p>
                  <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)', alignItems: 'center', marginTop: 2 }}>
                    <p style={{ margin: 0, textAlign: 'center', fontFamily: PIXEL_MONO, fontSize: 12, fontWeight: 700, color: row.summary!.trend === '상승' ? PIXEL.green : row.summary!.trend === '하락' ? PIXEL.red : PIXEL.text, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {row.summary!.trend + ' · ' + SIGNAL_LABEL[row.summary!.signal]}
                    </p>
                    <p style={{ margin: 0, paddingLeft: 6, borderLeft: `1px solid ${PIXEL.line}`, textAlign: 'center', fontFamily: PIXEL_MONO, fontSize: 9, color: PIXEL.textMuted, fontVariantNumeric: 'tabular-nums', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {'RSI ' + (row.summary!.rsi14 == null ? '—' : row.summary!.rsi14.toFixed(1)) + ' · ' + formatChartPrice(row.summary!.latestClose, market)}
                    </p>
                  </div>
                </button>
              ))}
            </div>
            ) : null}

            {/* 종목 분석 — 값이 있는 항목만 계산값 그대로 인용한다(추측·추임새 없음). */}
            {expertReads.length > 0 ? (
              <ul data-testid="chart-detail-analysis" style={{ listStyle: 'none', margin: '8px 0 0', padding: 0, border: `1px solid ${PIXEL.line}`, background: PIXEL.bg }}>
                {expertReads.map((read) => (
                  <li key={read.key} style={{ padding: '6px 8px', borderBottom: `1px solid ${PIXEL.line}`, textAlign: 'center', fontFamily: PIXEL_MONO, fontSize: 10.5, lineHeight: 1.65 }}>
                    {/* 제목(라벨)은 위, 값·설명은 아래 — 중앙 정렬. */}
                    <p style={{ margin: 0, fontFamily: PIXEL_MONO, fontSize: 9.5, letterSpacing: '0.04em', color: PIXEL.textMuted }}>{read.label}</p>
                    <p style={{ margin: '2px 0 0', minWidth: 0, wordBreak: 'break-word', overflowWrap: 'anywhere' }}>
                      <span style={{ color: read.tone === 'ok' ? PIXEL.green : read.tone === 'error' ? PIXEL.red : read.tone === 'warn' ? PIXEL.gold : PIXEL.text, fontWeight: 700, marginRight: 8 }}>{read.value}</span>
                      <span style={{ color: PIXEL.textMuted }}><ReadText text={read.read} /></span>
                    </p>
                  </li>
                ))}
              </ul>
            ) : null}

          </>
        )}
      </PixelPanel>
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
    <div style={{ minWidth: 0, padding: '7px 8px', border: `1px solid ${PIXEL.line}`, background: PIXEL.bg, textAlign: 'center' }}>
      <p style={{ margin: 0, textAlign: 'center', fontFamily: PIXEL_MONO, fontSize: 9.5, letterSpacing: '0.04em', color: PIXEL.textMuted }}>{label}</p>
      <p style={{ margin: '2px 0 0', textAlign: 'center', fontFamily: PIXEL_MONO, fontSize: 13, fontWeight: 700, color: tone ?? PIXEL.text, fontVariantNumeric: 'tabular-nums', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        {value}
      </p>
      <p style={{ margin: '1px 0 0', textAlign: 'center', fontFamily: PIXEL_MONO, fontSize: 9, color: PIXEL.textMuted, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{note}</p>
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
  }[];
};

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
    capitalUsdt: number;
    maxSlots: number;
    leverageMin: number;
    leverageMax: number;
    tpMarginPct: number;
    slMarginPct: number;
    maxHoldMinutes: number;
    requiredMarginUsdt: number;
  };
  pipeline?: GridPipelineView | null;
  sessionResetAt?: string | null;
  modes?: { paper: GridModeView; live: GridModeView };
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

const AGENT_ROSTER: Array<{ key: keyof GridPipelineView; name: string; role: string }> = [
  { key: 'taro_json', name: 'TARO', role: '기술적 분석' },
  { key: 'diana_json', name: 'DIANA', role: '기본적 분석' },
  { key: 'nova_json', name: 'NOVA', role: '뉴스' },
  { key: 'vibe_json', name: 'VIBE', role: '센티먼트' },
  { key: 'bull_json', name: 'BULL', role: '매수 논거' },
  { key: 'bear_json', name: 'BEAR', role: '매도 반박' },
  { key: 'bull2_json', name: 'BULL 재반박', role: '재반박' },
  { key: 'ace_json', name: 'ACE', role: '수석 트레이더 판정' },
  { key: 'risky_json', name: 'RISKY', role: '공격 리스크' },
  { key: 'safe_json', name: 'SAFE', role: '보수 리스크' },
  { key: 'neutral_json', name: 'NEUTRAL', role: '중립 리스크' },
  { key: 'pm_json', name: 'PM', role: '최종 승인' },
];

function agentSummaryText(value: AgentOpinionJson): string {
  if (!value || typeof value !== 'object') return '응답 없음';
  const pick = (key: string) => {
    const raw = (value as Record<string, unknown>)[key];
    return typeof raw === 'string' ? raw : typeof raw === 'number' ? String(raw) : null;
  };
  return pick('interpretation') ?? pick('argument') ?? pick('rationale') ?? pick('observation') ?? pick('claim') ?? pick('decision') ?? pick('bias') ?? JSON.stringify(value).slice(0, 120);
}

function agentBiasTone(value: AgentOpinionJson): string {
  const bias = String((value as Record<string, unknown> | null)?.bias ?? (value as Record<string, unknown> | null)?.decision ?? '').toUpperCase();
  if (bias.includes('BULL') || bias === 'BUY' || bias === 'APPROVE') return PIXEL.green;
  if (bias.includes('BEAR') || bias === 'SELL' || bias === 'REJECT') return PIXEL.red;
  return PIXEL.gold;
}

/** 트레이딩 탭 수동 주문 — 롱 매수 / 숏 매도 / 청산(코인선물, 1회 2만원 이하, 10배 고정). */
function ManualOrderPanel({ symbol, onOrdered }: { symbol: string; onOrdered: () => void }) {
  const [mode, setMode] = useState<'paper' | 'live'>('paper');
  const [amountKrw, setAmountKrw] = useState('20000');
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const [openPositions, setOpenPositions] = useState<Array<{ id: string; mode: 'paper' | 'live'; symbol: string; side: 'long' | 'short'; entryPrice: number; quantity: number }>>([]);

  const statusQuery = useQuery({
    queryKey: ['futures-web-grid', 'manual-status'],
    queryFn: async () => {
      const response = await authorizedFetch('/api/grid-auto-trade/status', { cache: 'no-store' });
      const payload = await response.json().catch(() => null) as GridStatusView | null;
      if (!response.ok || !payload?.ok) throw new Error(payload?.error ?? 'STATUS_FAILED');
      return payload;
    },
    staleTime: 4_000,
    refetchInterval: 8_000,
    retry: 1,
  });
  const liveEnabled = statusQuery.data?.live?.enabled === true;
  const liveReason = statusQuery.data?.live?.blockReason ?? null;

  const loadManualPositions = async () => {
    try {
      const response = await authorizedFetch('/api/grid-auto-trade/trades?limit=10', { cache: 'no-store' });
      if (!response.ok) return;
      const payload = await response.json() as { manualPositions?: typeof openPositions };
      setOpenPositions(Array.isArray(payload.manualPositions) ? payload.manualPositions : []);
    } catch { /* 표시만 생략 */ }
  };
  useEffect(() => {
    void loadManualPositions();
  }, []);
  useEffect(() => {
    if (mode === 'live' && !liveEnabled) setMode('paper');
  }, [mode, liveEnabled]);

  async function submit(side: 'long' | 'short', action: 'open' | 'close', modeOverride?: 'paper' | 'live') {
    if (busy) return;
    const targetMode = modeOverride ?? mode;
    setBusy(`${action}:${side}`);
    setNotice('');
    try {
      const response = await authorizedFetch('/api/grid-auto-trade/manual-order', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ symbol, side, action, mode: targetMode, amountKrw: Number(amountKrw) || 20000 }),
      });
      const payload = await response.json().catch(() => null) as { ok?: boolean; error?: string; trade?: GridTradeRow } | null;
      if (!response.ok || !payload?.ok) {
        setNotice(`주문 실패: ${payload?.error ?? `HTTP ${response.status}`}`);
        return;
      }
      const trade = payload.trade;
      const verb = action === 'close'
        ? `청산${trade?.pnlUsdt != null ? ` · 손익 ${trade.pnlUsdt >= 0 ? '+' : ''}${trade.pnlUsdt.toFixed(2)} USDT` : ''}`
        : side === 'long' ? '롱 매수' : '숏 매도';
      setNotice(`${targetMode === 'live' ? '실거래' : '모의'} ${side === 'long' ? '롱' : '숏'} ${verb} 체결${trade?.price ? ` @ ${trade.price}` : ''}`);
      await loadManualPositions();
      onOrdered();
      void statusQuery.refetch();
    } catch {
      setNotice('주문 요청을 보내지 못했습니다.');
    } finally {
      setBusy(null);
    }
  }

  const buttonStyle = (color: string, disabled = false) => ({
    padding: '6px 12px', minWidth: 84, cursor: disabled ? 'not-allowed' : 'pointer', borderRadius: 6,
    fontFamily: PIXEL_SANS, fontSize: 11.5, fontWeight: 800, color: disabled ? PIXEL.textMuted : color,
    border: `1px solid ${disabled ? PIXEL.line : color}`, background: 'transparent', opacity: disabled ? 0.55 : 1,
  });
  const openHere = openPositions.filter((row) => row.symbol.toUpperCase().replace(/[^A-Z0-9]/g, '') === symbol.toUpperCase().replace(/[^A-Z0-9]/g, ''));

  return (
    <section data-testid="manual-order-panel" style={{ marginTop: 8, border: `1px solid ${PIXEL.line}`, background: PIXEL.shell, padding: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8, flexWrap: 'wrap' }}>
        <strong style={{ fontFamily: PIXEL_SANS, fontSize: 12, fontWeight: 800, color: PIXEL.text }}>수동 주문 · {symbol}</strong>
        <span style={{ fontFamily: PIXEL_MONO, fontSize: 9.5, color: PIXEL.textMuted }}>10배 고정 · 1회 2만원 이하 · 체결 시 차트에 자동 표시</span>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6, flexWrap: 'wrap' }}>
        <button type="button" data-testid="manual-mode-paper" onClick={() => setMode('paper')} style={{ ...buttonStyle(PIXEL.gold), border: `1px solid ${mode === 'paper' ? PIXEL.gold : PIXEL.line}`, background: mode === 'paper' ? PIXEL.panelAlt : 'transparent' }}>모의</button>
        <button type="button" data-testid="manual-mode-live" disabled={!liveEnabled} title={liveEnabled ? '' : (liveReason ?? '실거래 차단')} onClick={() => setMode('live')} style={{ ...buttonStyle(PIXEL.green, !liveEnabled), border: `1px solid ${mode === 'live' ? PIXEL.green : PIXEL.line}`, background: mode === 'live' ? PIXEL.panelAlt : 'transparent' }}>실거래{liveEnabled ? '' : ' 차단'}</button>
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontFamily: PIXEL_MONO, fontSize: 10, color: PIXEL.textMuted }}>
          금액(원)
          <input
            data-testid="manual-amount"
            type="number"
            min={5000}
            max={20000}
            step={1000}
            value={amountKrw}
            onChange={(event) => setAmountKrw(event.target.value)}
            style={{ width: 84, padding: '4px 6px', border: `1px solid ${PIXEL.line}`, background: PIXEL.bg, color: PIXEL.text, fontFamily: PIXEL_MONO, fontSize: 10.5 }}
          />
        </label>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8, flexWrap: 'wrap' }}>
        <button type="button" data-testid="manual-buy-long" disabled={busy !== null} onClick={() => void submit('long', 'open')} style={buttonStyle(PIXEL.green)}>{busy === 'open:long' ? '전송 중…' : '롱 매수'}</button>
        <button type="button" data-testid="manual-sell-short" disabled={busy !== null} onClick={() => void submit('short', 'open')} style={buttonStyle(PIXEL.red)}>{busy === 'open:short' ? '전송 중…' : '숏 매도'}</button>
      </div>
      {openHere.length > 0 ? (
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6, flexWrap: 'wrap' }}>
          <span style={{ fontFamily: PIXEL_MONO, fontSize: 9.5, color: PIXEL.textMuted }}>수동 보유 {openHere.length}건</span>
          {openHere.map((row) => (
            <button
              key={row.id}
              type="button"
              data-testid={`manual-close-${row.mode}-${row.side}`}
              disabled={busy !== null}
              onClick={() => { setMode(row.mode); void submit(row.side, 'close', row.mode); }}
              style={buttonStyle(row.side === 'long' ? PIXEL.green : PIXEL.red)}
            >
              {row.mode === 'live' ? '실' : '모'} {row.side === 'long' ? '롱' : '숏'} 청산 @ {row.entryPrice}
            </button>
          ))}
        </div>
      ) : null}
      {notice ? <p data-testid="manual-order-notice" role="status" style={{ margin: 0, textAlign: 'center', fontFamily: PIXEL_MONO, fontSize: 10, color: PIXEL.text }}>{notice}</p> : null}
    </section>
  );
}

function FuturesGridPositions({ symbol, onAnalyzed }: { symbol: string; onAnalyzed?: () => void }) {
  const gridQuery = useQuery({
    queryKey: ['futures-web-grid', 'status'],
    queryFn: async () => {
      const response = await authorizedFetch('/api/grid-auto-trade/status');
      const payload = await response.json().catch(() => null) as GridStatusView | null;
      if (!response.ok || !payload?.ok) {
        throw new Error(payload?.message ?? payload?.error ?? '보유 포지션을 불러오지 못했습니다.');
      }
      return payload;
    },
    // 실시간 현황 — 5초마다 자동 갱신한다.
    refetchInterval: 5_000,
    retry: false,
  });
  const [analysisBusy, setAnalysisBusy] = useState(false);
  const [analysisNotice, setAnalysisNotice] = useState('');
  const [analysisRun, setAnalysisRun] = useState<GridPipelineView | null>(null);

  async function runPreciseAnalysis() {
    if (analysisBusy) return;
    setAnalysisBusy(true);
    setAnalysisNotice('');
    try {
      const response = await authorizedFetch('/api/grid-auto-trade/analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ symbol: symbol || gridQuery.data?.config?.symbol || 'ETHUSDT' }),
      });
      const payload = await response.json().catch(() => null) as { ok?: boolean; error?: string; run?: GridPipelineView } | null;
      if (!response.ok || !payload?.ok || !payload.run) {
        setAnalysisNotice(`정밀 분석 실패: ${payload?.error ?? `HTTP ${response.status}`}`);
        return;
      }
      setAnalysisRun(payload.run);
      setAnalysisNotice(`정밀 분석 완료 · ${payload.run.final_decision}${payload.run.confidence != null ? ` ${payload.run.confidence}%` : ''} (${payload.run.status})`);
      onAnalyzed?.();
      void gridQuery.refetch();
    } catch {
      setAnalysisNotice('정밀 분석 요청을 보내지 못했습니다.');
    } finally {
      setAnalysisBusy(false);
    }
  }
  const status = gridQuery.data ?? null;
  const fmtUsdt = (value: number | null | undefined) => value == null || !Number.isFinite(value) ? '—' : `${value >= 0 ? '' : '-'}${Math.abs(value).toFixed(2)} USDT`;
  const fmtPct = (value: number | null | undefined) => value == null || !Number.isFinite(value) ? '—' : `${value >= 0 ? '+' : ''}${value.toFixed(2)}%`;
  const fmtNum = (value: number | null | undefined, digits = 2) => value == null || !Number.isFinite(value) ? '—' : value.toLocaleString('ko-KR', { maximumFractionDigits: digits, minimumFractionDigits: digits });
  const clock = (iso: string | null | undefined) => {
    if (!iso) return '—';
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return '—';
    return new Date(ms).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  };

  const StatCell = ({ label, value, tone }: { label: string; value: string; tone?: string }) => (
    <div style={{ border: `1px solid ${PIXEL.line}`, background: PIXEL.panelAlt, padding: '4px 5px', textAlign: 'center', minWidth: 0 }}>
      <p style={{ margin: 0, fontFamily: PIXEL_MONO, fontSize: 8.5, letterSpacing: '0.03em', color: PIXEL.textMuted, whiteSpace: 'nowrap' }}>{label}</p>
      <p style={{ margin: '1px 0 0', fontFamily: PIXEL_MONO, fontSize: 10.5, fontWeight: 700, color: tone ?? PIXEL.text, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{value}</p>
    </div>
  );

  const renderSide = (mode: 'live' | 'paper') => {
    const view = status?.modes?.[mode];
    const summary = view?.summary;
    const label = mode === 'live' ? '실거래' : '모의매매';
    const positions = view?.positions ?? [];
    const paused = Boolean(status?.engine?.paused);
    const statusLabel = mode === 'live'
      ? (status?.live?.enabled ? '실거래 ON' : `실거래 차단 · ${status?.live?.blockReason ?? '사유 없음'}`)
      : (status ? (paused ? '일시정지' : '실시간 작동 중') : '조회 중');
    const statusTone = mode === 'live'
      ? (status?.live?.enabled ? PIXEL.green : PIXEL.gold)
      : (paused ? PIXEL.gold : PIXEL.green);
    const unrealizedTone = (summary?.unrealizedPnlUsdt ?? 0) > 0 ? PIXEL.green : (summary?.unrealizedPnlUsdt ?? 0) < 0 ? PIXEL.red : PIXEL.text;
    const session = view?.session;
    const realizedValue = session ? session.realizedPnlUsdt : summary?.realizedPnlTodayUsdt;
    const tradesValue = session ? session.tradesCount : summary?.tradesToday;
    const realizedTone = (realizedValue ?? 0) > 0 ? PIXEL.green : (realizedValue ?? 0) < 0 ? PIXEL.red : PIXEL.text;
    return (
      <div data-testid={`grid-positions-${mode}`} style={{ minWidth: 0, border: `1px solid ${PIXEL.line}`, background: PIXEL.bg, padding: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
        <div style={{ display: 'flex', alignItems: 'baseline', gap: 6, justifyContent: 'center', flexWrap: 'wrap', textAlign: 'center' }}>
          <strong style={{ fontFamily: PIXEL_MONO, fontSize: 11, color: PIXEL.gold }}>{label} 실시간 현황</strong>
          <span data-testid={`grid-status-${mode}`} style={{ fontFamily: PIXEL_MONO, fontSize: 9.5, color: statusTone }}>
            {statusLabel}
          </span>
        </div>
        {summary ? (
          <div data-testid={`grid-summary-${mode}`} style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 4 }}>
            <StatCell label="운용자산" value={fmtUsdt(summary.equityUsdt)} />
            <StatCell label="사용 증거금" value={fmtUsdt(summary.usedMarginUsdt)} />
            <StatCell label="증거금 비율" value={summary.marginRatioPercent == null ? '—' : `${fmtNum(summary.marginRatioPercent)}%`} />
            <StatCell label="미실현 손익" value={fmtUsdt(summary.unrealizedPnlUsdt)} tone={unrealizedTone} />
            <StatCell label="세션 실현 손익" value={fmtUsdt(realizedValue)} tone={realizedTone} />
            <StatCell label="세션 거래" value={`${tradesValue ?? 0}건`} />
          </div>
        ) : null}
        {summary && (summary.consecutiveLosses != null && summary.consecutiveLosses > 0) ? (
          <p style={{ margin: 0, textAlign: 'center', fontFamily: PIXEL_MONO, fontSize: 9.5, color: PIXEL.gold }}>
            연속 손실 {summary.consecutiveLosses}회{summary.cooldownUntil ? ` · 쿨다운 ${clock(summary.cooldownUntil)}까지` : ''}
          </p>
        ) : null}
        {positions.length === 0 ? (
          <p data-testid={`grid-positions-${mode}-empty`} style={{ margin: 0, textAlign: 'center', fontFamily: PIXEL_MONO, fontSize: 10, color: PIXEL.textMuted }}>
            보유 포지션 없음
          </p>
        ) : positions.map((position) => (
          <div key={position.id} data-testid={`grid-position-${mode}-${position.symbol}`} style={{ padding: '6px 8px', border: `1px solid ${PIXEL.line}`, background: PIXEL.panelAlt, fontFamily: PIXEL_MONO, fontSize: 10, lineHeight: 1.7, color: PIXEL.text, textAlign: 'center' }}>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', justifyContent: 'center', alignItems: 'center' }}>
              <strong>{position.symbol}</strong>
              <span style={{ color: position.side === 'long' ? PIXEL.green : PIXEL.red }}>{position.side === 'long' ? '롱' : '숏'} ×{position.leverage}</span>
              <span>칸 {position.slots}/{position.maxSlots}</span>
              <span>평단 {position.averageEntryPrice}</span>
              <span style={{ color: (position.pnlPercent ?? 0) >= 0 ? PIXEL.green : PIXEL.red }}>{fmtPct(position.pnlPercent)} · {fmtUsdt(position.pnlUsdt)}</span>
            </div>
            <div style={{ color: PIXEL.textMuted, textAlign: 'center' }}>
              익절 {position.takeProfitPrice == null ? '—' : position.takeProfitPrice} · 손절 {position.stopLossPrice == null ? '—' : position.stopLossPrice} · 남은 시간 {position.minutesToTimeStop == null ? '—' : `${position.minutesToTimeStop}분`}
            </div>
          </div>
        ))}
      </div>
    );
  };

  const pipeline = status?.pipeline ?? null;
  const activeRun = analysisRun ?? pipeline;
  return (
    <section data-testid="grid-positions-panel" style={{ minWidth: 0, border: `1px solid ${PIXEL.line}`, background: PIXEL.shell, padding: 8, display: 'flex', flexDirection: 'column', gap: 8 }}>
      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 2, textAlign: 'center' }}>
        <span style={{ fontFamily: PIXEL_SANS, fontSize: 12, fontWeight: 800, color: PIXEL.text }}>보유포지션 · 실시간 현황</span>
        <span style={{ fontFamily: PIXEL_MONO, fontSize: 10, color: PIXEL.textMuted }}>
          {status?.config ? `${status.config.symbol} · AI 판단 기반` : '조회 중'}
          {status?.lastPrice != null ? ` · 현재가 ${fmtNum(status.lastPrice)}` : ''}
          {status?.engine?.paused ? ' · 일시정지' : status ? ' · 작동 중' : ''}
          {status?.at ? ` · 갱신 ${clock(status.at)}` : ''}
        </span>
        {status?.sessionResetAt ? (
          <span style={{ fontFamily: PIXEL_MONO, fontSize: 9, color: PIXEL.textMuted }}>
            세션 리셋 {clock(status.sessionResetAt)} — 정지 후 다시 시작하면 실적·차트 마커가 초기화됩니다
          </span>
        ) : null}
        {pipeline ? (
          <span style={{ fontFamily: PIXEL_MONO, fontSize: 9.5, color: PIXEL.textMuted }}>
            AI 판정 {pipeline.final_decision}
            {pipeline.confidence != null ? ` · 확신도 ${pipeline.confidence}%` : ''}
            {pipeline.completed_at ? ` · ${clock(pipeline.completed_at)}` : ''}
          </span>
        ) : null}
      </div>
      {gridQuery.isError && !status ? (
        <p style={{ margin: 0, textAlign: 'center', fontFamily: PIXEL_MONO, fontSize: 10, color: PIXEL.red }}>실시간 현황을 불러오지 못했습니다.</p>
      ) : (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: 8 }}>
          {renderSide('live')}
          {renderSide('paper')}
        </div>
      )}

      {/* 13명 AI 에이전트 — 저앱(PIXEL TRADING FLOOR)처럼 임의 종목 정밀 분석과 에이전트별 의견을 보여준다. */}
      <div data-testid="agent13-panel" style={{ border: `1px solid ${PIXEL.line}`, background: PIXEL.bg, padding: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8, flexWrap: 'wrap' }}>
          <strong style={{ fontFamily: PIXEL_SANS, fontSize: 11.5, fontWeight: 800, color: PIXEL.text }}>13인 AI 에이전트 정밀 분석</strong>
          <span style={{ fontFamily: PIXEL_MONO, fontSize: 9.5, color: PIXEL.textMuted }}>
            {activeRun?.symbol ?? symbol} · TARO·DIANA·NOVA·VIBE → BULL·BEAR → ACE → RISKY·SAFE·NEUTRAL → PM
          </span>
          <PixelButton data-testid="agent13-analyze" disabled={analysisBusy} onClick={() => void runPreciseAnalysis()}>
            {analysisBusy ? '분석 중…' : '정밀 분석'}
          </PixelButton>
        </div>
        {analysisNotice ? (
          <p data-testid="agent13-notice" role="status" style={{ margin: 0, textAlign: 'center', fontFamily: PIXEL_MONO, fontSize: 10, color: PIXEL.text }}>{analysisNotice}</p>
        ) : null}
        {activeRun ? (
          <>
            <p style={{ margin: 0, textAlign: 'center', fontFamily: PIXEL_MONO, fontSize: 10, color: PIXEL.text }}>
              최종 판정 <strong style={{ color: activeRun.final_decision === 'BUY' ? PIXEL.green : activeRun.final_decision === 'SELL' ? PIXEL.red : PIXEL.gold }}>{activeRun.final_decision}</strong>
              {activeRun.confidence != null ? ` · 확신도 ${activeRun.confidence}%` : ''}
              {activeRun.status ? ` · ${activeRun.status}` : ''}
              {activeRun.entry_price != null ? ` · 진입 ${fmtNum(activeRun.entry_price)}` : ''}
              {activeRun.stop_loss != null ? ` · 손절 ${fmtNum(activeRun.stop_loss)}` : ''}
              {activeRun.take_profit != null ? ` · 목표 ${fmtNum(activeRun.take_profit)}` : ''}
            </p>
            {activeRun.rationale ? (
              <p style={{ margin: 0, textAlign: 'center', fontFamily: PIXEL_MONO, fontSize: 9.5, color: PIXEL.textMuted, lineHeight: 1.6 }}>{activeRun.rationale}</p>
            ) : null}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: 4 }}>
              {AGENT_ROSTER.map((agent) => {
                const value = activeRun[agent.key] as AgentOpinionJson;
                return (
                  <div key={agent.key} data-testid={`agent13-${String(agent.key)}`} style={{ border: `1px solid ${PIXEL.line}`, background: PIXEL.panelAlt, padding: '5px 7px', fontFamily: PIXEL_MONO, fontSize: 9.5, lineHeight: 1.55 }}>
                    <div style={{ display: 'flex', alignItems: 'baseline', gap: 6 }}>
                      <strong style={{ color: agentBiasTone(value) }}>{agent.name}</strong>
                      <span style={{ color: PIXEL.textMuted }}>{agent.role}</span>
                    </div>
                    <p style={{ margin: '2px 0 0', color: PIXEL.text, wordBreak: 'keep-all' }}>{value ? agentSummaryText(value) : '아직 의견 없음'}</p>
                  </div>
                );
              })}
            </div>
          </>
        ) : (
          <p style={{ margin: 0, textAlign: 'center', fontFamily: PIXEL_MONO, fontSize: 10, color: PIXEL.textMuted }}>
            아직 판정 기록이 없습니다. ‘정밀 분석’을 누르면 13명 에이전트가 이 종목을 분석합니다.
          </p>
        )}
      </div>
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
