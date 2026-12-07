/**
 * PIXEL FLOOR — 트레이딩 탭 본문.
 *
 * 위에서부터: 4시장 선택 → 차트 → 대시보드 → 자동매매 간단 설정.
 *
 * 정직 규칙:
 * - 차트는 서버가 준 완료/진행 봉을 그대로 그린다(임시 캔들 생성 없음).
 * - 자동매매 설정은 /api/trade-automation/status 의 실제 정책을 읽고 저장한다.
 * - 서버 상태를 못 읽으면 0 이나 '정상'이 아니라 '확인 불가'로 쓴다.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { TradeAutomationStatus } from '@/components/trade-automation-settings';
import { AUTO_RUN_STATE_LABELS, resolveAutoRun } from '@/components/auto-trading-run-control';
import { PriceChart } from '@/components/charts';
import { PixelButton, PixelChip, PixelPanel, PixelTabs } from '@/components/pixel/ui';
import { authorizedFetch } from '@/lib/auth-fetch';
import {
  chartDataStatus,
  chartDataStatusLabel,
  formatChartPercent,
  formatChartPrice,
  latestCandleSourceTimeMs,
  type ChartDataStatus,
} from '@/lib/chart-display';
import { summarizeChartForBoard, type ChartBoardSignal, type ChartBoardSummary } from '@/lib/chart-summary';
import {
  DATA_STATUS_TEXT,
  SIGNAL_TEXT,
  analysisAllowed,
  appendFeedLines,
  chartDiffLines,
  contextLine,
  dataStatusLine,
  type AgentFeedDraft,
  type AgentFeedLine,
} from '@/lib/agent-console-feed';
import { explanationSignature, fetchAgentExplanation } from '@/lib/agent-console-ai';
import { bollingerSeries, computeChartIndicators } from '@/lib/chart-indicator-engine';
import {
  deriveUnifiedSearchOutcome,
  fetchUnifiedAssetSuggestions,
  type UnifiedAssetSuggestion,
} from '@/lib/unified-asset-search';
import { PIXEL, PIXEL_MONO, PIXEL_SANS, DEPARTMENTS, clockText, wonText, type FloorLine, type RoomId } from '@/lib/pixel-floor';
import type { AnalysisMarket } from '@/lib/analysis-selection';
import {
  MARKET_LANES,
  marketLaneForChartMarket,
  type MarketLane,
  type MarketLaneId,
  type MarketPolicyKey,
} from '@/lib/market-lanes';
import {
  fetchUnifiedChartData,
  normalizeUnifiedSymbol,
  type UnifiedChartTimeframe,
} from '@/lib/unified-chart-data';

type LaneId = MarketLaneId;
type MarketKey = MarketPolicyKey;
type Exchange = 'bitget' | 'upbit' | 'kiwoom' | 'toss';

type Lane = MarketLane & { symbol: string; name: string };

const LANES: readonly Lane[] = MARKET_LANES.map((lane) => ({
  ...lane,
  symbol: lane.defaultSymbol,
  name: lane.defaultName,
}));

const POLICY_MARKETS: readonly { key: MarketKey; label: string }[] = [
  { key: 'domestic_stock', label: '국내주식' },
  { key: 'us_stock', label: '미국주식' },
  { key: 'crypto_spot', label: '코인현물' },
  { key: 'crypto_futures', label: '코인선물' },
];

const CHART_TIMEFRAMES: readonly UnifiedChartTimeframe[] = ['1m', '5m', '15m', '1H', '4H', '1D'];

const TIMEFRAME_LABELS: Record<UnifiedChartTimeframe, string> = {
  '1m': '1분',
  '3m': '3분',
  '5m': '5분',
  '15m': '15분',
  '30m': '30분',
  '1H': '1시간',
  '4H': '4시간',
  '1D': '일봉',
};

const STATUS_TONE: Record<ChartDataStatus, 'ok' | 'warn' | 'error' | 'idle'> = {
  ok: 'ok',
  delayed: 'warn',
  stale: 'warn',
  insufficient: 'idle',
  unavailable: 'error',
};

const EMPTY_MARKETS: Record<MarketKey, boolean> = {
  domestic_stock: false,
  us_stock: false,
  crypto_spot: false,
  crypto_futures: false,
};

const SIGNAL_LABEL: Record<ChartBoardSignal, string> = { WATCH: '관찰', HOLD: '유지', EXIT: '이탈' };
const SIGNAL_TONE: Record<ChartBoardSignal, 'ok' | 'warn' | 'idle'> = { WATCH: 'idle', HOLD: 'ok', EXIT: 'warn' };
const PATTERN_STATUS_LABEL: Record<'candidate' | 'confirmed' | 'invalidated', string> = {
  candidate: '형성 중',
  confirmed: '확인됨',
  invalidated: '무효',
};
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
  const text = Math.abs(value) < 1 ? value.toFixed(digits) : value.toFixed(2);
  return value > 0 ? `+${text}` : text;
}

function ratioText(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—';
  return `${value.toFixed(2)}배`;
}

export function TradingConsole({
  variant = 'trading',
  onOpenAutoTrading,
  onOpenFullChart,
  middleSlot,
  baseConsoleLines,
}: {
  variant?: 'trading' | 'office';
  onOpenAutoTrading: () => void;
  onOpenFullChart: (input: {
    market: AnalysisMarket;
    ticker: string;
    displayName: string;
    timeframe: UnifiedChartTimeframe;
  }) => void;
  /** 사무실 탭에서 차트와 차트 분석 사이에 들어가는 블록(평면도). */
  middleSlot?: ReactNode;
  /** 연구소 탭 서버 상태 줄(리서치·자동매매·리스크·주문). */
  baseConsoleLines?: FloorLine[];
}) {
  const [laneId, setLaneId] = useState<LaneId>('KR');
  const [timeframe, setTimeframe] = useState<UnifiedChartTimeframe>('1H');
  const [symbols, setSymbols] = useState<Record<LaneId, { symbol: string; name: string }>>(() => ({
    KR: { symbol: laneById('KR').symbol, name: laneById('KR').name },
    US: { symbol: laneById('US').symbol, name: laneById('US').name },
    SPOT: { symbol: laneById('SPOT').symbol, name: laneById('SPOT').name },
    FUTURES: { symbol: laneById('FUTURES').symbol, name: laneById('FUTURES').name },
  }));
  const [symbolInput, setSymbolInput] = useState(laneById('KR').symbol);
  const [symbolError, setSymbolError] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchText, setSearchText] = useState('');
  const lane = laneById(laneId);
  const market = lane.market;
  const currentSymbol = symbols[laneId];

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
    staleTime: 15_000,
    refetchInterval: timeframe === '1D' ? 30_000 : 15_000,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
    retry: 1,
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
    staleTime: 10_000,
    refetchInterval: 30_000,
    refetchOnWindowFocus: true,
    retry: 1,
  });

  const status = statusQuery.data ?? null;
  const policy = status?.policy ?? null;
  const autoRun = resolveAutoRun(status);
  const runState = autoRun?.state ?? null;
  const running = autoRun?.running === true;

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
  // 차트 요약 — 캔들이 2개 미만이면 null (가짜 분석 금지).
  const summary = useMemo(() => summarizeChartForBoard(candles), [candles]);
  const latest = candles.at(-1) ?? null;
  const previous = candles.at(-2) ?? null;
  // 공급자가 아직 채우지 않은 마지막 봉(시·고·저·종가 동일 + 거래량 0)은 거래량 0 이 아니라 '미제공'으로 본다.
  const latestVolumeMissing = latest != null && latest.volume === 0
    && latest.open === latest.close && latest.high === latest.low;
  const changePercent = latest && previous && previous.close > 0
    ? ((latest.close - previous.close) / previous.close) * 100
    : null;
  const dataStatus = chartDataStatus(chartQuery.data, chartQuery.isError);
  const latestTime = latestCandleSourceTimeMs(chartQuery.data);
  const sourceTime = latest?.sourceTime ?? (latestTime == null ? null : new Date(latestTime).toISOString());

  // --- 차트 지표 토글 -------------------------------------------------------
  const [showMas, setShowMas] = useState(true);
  const [showBollinger, setShowBollinger] = useState(true);
  const [showVolume, setShowVolume] = useState(true);
  const indicatorResult = useMemo(
    () => (showBollinger && candles.length > 0 ? computeChartIndicators(candles) : null),
    [candles, showBollinger],
  );
  const bollinger = useMemo(
    () => (indicatorResult ? bollingerSeries(indicatorResult) : undefined),
    [indicatorResult],
  );

  // --- 에이전트 콘솔 피드 ---------------------------------------------------
  const [feedLines, setFeedLines] = useState<AgentFeedLine[]>([]);
  const [feedFilter, setFeedFilter] = useState<'all' | '분석' | '점검'>('all');
  const [feedOpen, setFeedOpen] = useState(true);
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
  const feedContextKey = `${market}|${currentSymbol.symbol}|${timeframe}`;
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
      push([contextLine({
        displayName: currentSymbol.name,
        symbol: currentSymbol.symbol,
        timeframeLabel: TIMEFRAME_LABELS[timeframe],
      })]);
    }

    if (previousStatusRef.current !== dataStatus) {
      const line = dataStatusLine(previousStatusRef.current, dataStatus);
      previousStatusRef.current = dataStatus;
      if (line) push([line]);
    }

    if (!analysisAllowed(dataStatus)) {
      previousSummaryRef.current = summary;
      return;
    }

    push(chartDiffLines(previousSummaryRef.current, summary));
    previousSummaryRef.current = summary;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [feedContextKey, summary, dataStatus, currentSymbol.name, currentSymbol.symbol, timeframe]);

  // LLM 해설 — 이벤트(서명 변화)에서만 한 콜. 실패하면 규칙 기반 줄로 대체한다.
  const aiSignature = variant === 'office' && summary && analysisAllowed(dataStatus)
    ? explanationSignature({
        market,
        symbol: currentSymbol.symbol,
        timeframe,
        lastCandleTime: latest?.time ?? latestTime,
        summary,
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
          dept: 'chart',
          kind: '분석',
          text,
          tone: 'idle',
        }));
        setFeedLines((current) => appendFeedLines(current, drafts, now, nextFeedId));
        return;
      }
      if (result.failure.code === 'AI_CONSOLE_COOLDOWN' || result.failure.code === 'AI_CONSOLE_ABORTED') return;
      setAiState({ status: 'error', provider: null, model: null, message: result.failure.message });
      setFeedLines((current) => appendFeedLines(current, [{
        dept: 'chart',
        kind: '점검',
        text: `AI 해설 불가 · ${result.failure.message} — 규칙 기반 로그로 계속`,
        tone: 'warn',
      }], now, nextFeedId));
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
      <PixelPanel
        title={`차트 · ${lane.label}`}
        right={<PixelChip tone={STATUS_TONE[dataStatus]}>{chartDataStatusLabel(dataStatus)}</PixelChip>}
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
          <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
            {CHART_TIMEFRAMES.map((item) => {
              const selected = item === timeframe;
              return (
                <button
                  key={item}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => setTimeframe(item)}
                  style={{
                    minHeight: 26,
                    padding: '0 8px',
                    border: `1px solid ${selected ? PIXEL.gold : PIXEL.line}`,
                    background: selected ? PIXEL.panelAlt : PIXEL.bg,
                    color: selected ? PIXEL.gold : PIXEL.textMuted,
                    fontFamily: PIXEL_SANS,
                    fontSize: 11,
                    cursor: 'pointer',
                  }}
                >
                  {TIMEFRAME_LABELS[item]}
                </button>
              );
            })}
            <span aria-hidden="true" style={{ width: 1, alignSelf: 'stretch', margin: '2px 2px', background: PIXEL.line }} />
            {([
              { id: 'ma', label: 'MA', on: showMas, toggle: () => setShowMas((value) => !value) },
              { id: 'bollinger', label: '볼린저', on: showBollinger, toggle: () => setShowBollinger((value) => !value) },
              { id: 'volume', label: '거래량', on: showVolume, toggle: () => setShowVolume((value) => !value) },
            ] as const).map((item) => (
              <button
                key={item.id}
                type="button"
                aria-pressed={item.on}
                onClick={item.toggle}
                data-testid={`chart-indicator-${item.id}`}
                style={{
                  minHeight: 26,
                  padding: '0 8px',
                  border: `1px solid ${item.on ? PIXEL.blue : PIXEL.line}`,
                  background: item.on ? 'rgba(77,157,255,0.10)' : PIXEL.bg,
                  color: item.on ? PIXEL.blue : PIXEL.textMuted,
                  fontFamily: PIXEL_SANS,
                  fontSize: 11,
                  cursor: 'pointer',
                }}
              >
                {item.label}
              </button>
            ))}
            <span style={{ marginLeft: 'auto', alignSelf: 'center', fontFamily: PIXEL_MONO, fontSize: 10, color: PIXEL.textMuted }}>
              {chartQuery.data?.provider ?? '공급자 확인 중'}
            </span>
          </div>
        </div>

        <div style={{ minHeight: 300, padding: 4, background: PIXEL.bg }}>
          {chartQuery.isLoading ? (
            <ChartNotice text="차트 불러오는 중" tone="idle" />
          ) : chartQuery.isError ? (
            <ChartNotice
              text={chartQuery.error instanceof Error ? chartQuery.error.message : '차트 데이터를 불러오지 못했습니다.'}
              tone="error"
              action={<PixelButton onClick={() => void chartQuery.refetch()}>다시 시도</PixelButton>}
            />
          ) : candles.length === 0 ? (
            <ChartNotice text="표시할 캔들이 없습니다. 심볼과 시간봉을 확인하세요." tone="idle" />
          ) : (
            <PriceChart
              candles={candles}
              visibleMas={showMas ? undefined : []}
              bollinger={showBollinger ? bollinger : undefined}
              showVolume={showVolume}
            />
          )}
        </div>

        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, padding: '6px 8px', borderTop: `1px solid ${PIXEL.line}`, fontFamily: PIXEL_MONO, fontSize: 10.5, color: PIXEL.textMuted }}>
          <span style={{ color: PIXEL.text }}>{currentSymbol.name} · {currentSymbol.symbol}</span>
          <span>{formatChartPrice(latest?.close, market)}</span>
          <span style={{ color: changePercent == null ? PIXEL.textMuted : changePercent >= 0 ? PIXEL.green : PIXEL.red }}>
            직전 봉 대비 {formatChartPercent(changePercent)}
          </span>
          <span style={{ marginLeft: 'auto' }}>{sourceTime ? `최근 봉 ${clockText(sourceTime)}` : '최근 봉 —'}</span>
          <button
            type="button"
            onClick={() => onOpenFullChart({
              market,
              ticker: currentSymbol.symbol,
              displayName: currentSymbol.name,
              timeframe,
            })}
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
      </PixelPanel>

      {/* 사무실 탭: 차트 아래에 평면도가 들어온다 */}
      {variant === 'office' ? middleSlot : null}

      {/* 대시보드 · 자동매매 간단 설정은 트레이딩 탭 전용 */}
      {variant === 'trading' ? (
        <>
          {/* 대시보드 */}
          <PixelPanel title="대시보드" right={<PixelChip tone={statusQuery.isError ? 'error' : 'idle'}>{statusQuery.isError ? '상태 확인 불가' : '실시간 읽기'}</PixelChip>}>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 6 }}>
              <Tile label="현재가" value={formatChartPrice(latest?.close, market)} note={lane.label} />
              <Tile
                label="등락"
                value={formatChartPercent(changePercent)}
                note="직전 봉 종가 대비"
                tone={changePercent == null ? undefined : changePercent >= 0 ? PIXEL.green : PIXEL.red}
              />
              <Tile
                label="최근 봉 거래량"
                value={latestVolumeMissing ? '—' : volumeText(latest?.volume)}
                note={latestVolumeMissing ? '최근 봉 거래량 미제공' : TIMEFRAME_LABELS[timeframe]}
              />
              <Tile label="데이터 상태" value={chartDataStatusLabel(dataStatus)} note={chartQuery.data?.provider ?? '공급자 미확인'} />
              <Tile label="자동매매" value={autoStateText} note={statusQuery.isError ? '상태 확인 불가' : running ? '자동 실행 중' : '자동 실행 정지 상태'} />
              <Tile
                label="오늘 주문"
                value={typeof activity?.todayOrders === 'number' ? `${activity.todayOrders}건` : '—'}
                note={typeof activity?.todayFilledOrders === 'number' ? `체결 ${activity.todayFilledOrders}건` : '기록 없음'}
              />
              <Tile label="총 자본" value={wonText(policy?.totalCapitalKrw ?? null)} note="자동매매 기준 자본" />
              <Tile
                label="일일 손실한도"
                value={typeof policy?.dailyLossLimitPercent === 'number' ? `-${policy.dailyLossLimitPercent}%` : '—'}
                note={autoRun?.lossLimit.autoStopped ? '한도 도달로 자동정지' : '도달 시 신규 주문 차단'}
                tone={autoRun?.lossLimit.autoStopped ? PIXEL.red : undefined}
              />
            </div>
            <p style={{ margin: '8px 0 0', fontFamily: PIXEL_MONO, fontSize: 10, lineHeight: 1.6, color: PIXEL.textMuted }}>
              차트는 공개 시세만 읽습니다. 주문·취소 API 는 이 화면에서 호출하지 않습니다.
            </p>
          </PixelPanel>

          {/* 자동매매 간단 설정 */}
          <PixelPanel
            title="자동매매 설정"
            right={<PixelChip tone={runState === 'RUNNING' ? 'ok' : runState === 'KILL_SWITCH' || runState === 'GLOBAL_STOP' ? 'error' : 'warn'}>{marketSwitchState}</PixelChip>}
          >
            <p style={{ margin: '0 0 8px', fontFamily: PIXEL_MONO, fontSize: 10.5, lineHeight: 1.7, color: PIXEL.textMuted }}>
              시장을 켜면 그 시장의 신호를 자동매매 대상으로 저장합니다. 실제 실거래 여부는 서버 실거래 스위치가 정합니다.
            </p>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 6 }}>
              {POLICY_MARKETS.map((item) => {
                const on = draftMarkets[item.key];
                return (
                  <button
                    key={item.key}
                    type="button"
                    aria-pressed={on}
                    disabled={switchDisabled}
                    onClick={() => toggleDraftMarket(item.key)}
                    data-testid={`trading-setting-market-${item.key}`}
                    style={{
                      minHeight: 40,
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 6,
                      padding: '0 10px',
                      border: `1px solid ${on ? PIXEL.green : PIXEL.line}`,
                      background: on ? 'rgba(48,194,92,0.12)' : PIXEL.bg,
                      color: on ? PIXEL.green : PIXEL.textMuted,
                      fontFamily: PIXEL_SANS,
                      fontSize: 12,
                      cursor: switchDisabled ? 'not-allowed' : 'pointer',
                      opacity: switchDisabled ? 0.5 : 1,
                    }}
                  >
                    <span>{item.label}</span>
                    <span style={{ fontFamily: PIXEL_MONO, fontSize: 10 }}>{on ? 'ON' : 'OFF'}</span>
                  </button>
                );
              })}
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 8, flexWrap: 'wrap' }}>
              <label htmlFor="trading-daily-loss" style={{ fontFamily: PIXEL_SANS, fontSize: 12, color: PIXEL.text }}>일일 손실한도</label>
              <input
                id="trading-daily-loss"
                type="number"
                min={0.1}
                max={5}
                step={0.1}
                value={draftLoss}
                disabled={!policy || saving}
                onChange={(event) => changeDraftLoss(event.target.value)}
                style={{
                  width: 76,
                  height: 32,
                  padding: '0 8px',
                  border: `1px solid ${PIXEL.line}`,
                  background: PIXEL.bg,
                  color: PIXEL.text,
                  fontFamily: PIXEL_MONO,
                  fontSize: 12,
                }}
              />
              <span style={{ fontFamily: PIXEL_MONO, fontSize: 11, color: PIXEL.textMuted }}>% (0.1 ~ 5)</span>
              <div style={{ marginLeft: 'auto', display: 'flex', gap: 6 }}>
                <PixelButton tone="green" disabled={!dirty || saving || !policy} onClick={() => setConfirmSave(true)}>
                  {saving ? '저장 중' : '저장'}
                </PixelButton>
              </div>
            </div>

            {confirmSave ? (
              <div role="alert" style={{ marginTop: 8, padding: 8, border: `1px solid ${PIXEL.gold}`, background: 'rgba(213,167,43,0.08)' }}>
                <p style={{ margin: 0, fontFamily: PIXEL_MONO, fontSize: 10.5, lineHeight: 1.7, color: PIXEL.text }}>
                  자동매매 설정을 저장합니다. 켠 시장은 자동 실행이 작동할 때 신호를 자동 처리합니다. 계속할까요?
                </p>
                <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
                  <PixelButton tone="gold" disabled={saving} onClick={() => void savePolicy()}>확인하고 저장</PixelButton>
                  <PixelButton onClick={() => setConfirmSave(false)}>취소</PixelButton>
                </div>
              </div>
            ) : null}

            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 8, alignItems: 'center' }}>
              <PixelButton
                tone={running ? 'red' : 'gold'}
                disabled={runBusy || !policy || statusQuery.isLoading}
                onClick={() => void toggleRun()}
                title={running ? '자동 실행 정지' : '자동 실행 작동'}
              >
                {runBusy ? '처리 중' : running ? '자동 실행 정지' : '자동 실행 작동'}
              </PixelButton>
              <PixelButton onClick={onOpenAutoTrading}>전체 설정 열기</PixelButton>
            </div>

            {notice ? (
              <p role="status" style={{ margin: '8px 0 0', padding: 8, border: `1px solid ${PIXEL.line}`, background: PIXEL.panelAlt, fontFamily: PIXEL_MONO, fontSize: 10.5, lineHeight: 1.7, color: PIXEL.text }}>
                {notice}
              </p>
            ) : null}
            {policy?.emergencyStopped || policy?.newEntriesStopped ? (
              <p style={{ margin: '6px 0 0', fontFamily: PIXEL_MONO, fontSize: 10, color: PIXEL.red }}>
                즉시정지 상태입니다. 자동매매 화면에서 재개 준비 후 저장할 수 있습니다.
              </p>
            ) : null}
          </PixelPanel>
        </>
      ) : null}

      {/* 연구소 탭: 평면도 아래에 차트 분석 → 에이전트 콘솔 */}
      {variant === 'office' ? (
        <>
          <ChartAnalysisPanel
            summary={summary}
            market={market}
            laneLabel={lane.label}
            displayName={currentSymbol.name}
            symbol={currentSymbol.symbol}
            timeframe={timeframe}
            dataStatus={dataStatus}
            chartFailed={chartQuery.isError}
            volumeRatioMissing={latestVolumeMissing}
            onOpenFullChart={() => onOpenFullChart({
              market,
              ticker: currentSymbol.symbol,
              displayName: currentSymbol.name,
              timeframe,
            })}
          />
          <LiveAgentConsole
            lines={feedLines}
            baseLines={baseConsoleLines ?? []}
            filter={feedFilter}
            onFilterChange={setFeedFilter}
            open={feedOpen}
            onToggle={() => setFeedOpen((value) => !value)}
            contextLabel={`${currentSymbol.name} ${currentSymbol.symbol} · ${TIMEFRAME_LABELS[timeframe]}`}
            ai={aiState}
            summary={summary}
            dataStatus={dataStatus}
          />
        </>
      ) : null}
    </div>
  );
}

/**
 * AGENT CONSOLE — 선택 종목 기준으로 실제 변화만 쌓는다.
 * 최신 줄이 위로 오고, 서버 상태 줄(리서치·자동매매·리스크·주문)은 아래에 둔다.
 */
function LiveAgentConsole({
  lines,
  baseLines,
  filter,
  onFilterChange,
  open,
  onToggle,
  contextLabel,
  ai,
  summary,
  dataStatus,
}: {
  lines: AgentFeedLine[];
  baseLines: FloorLine[];
  filter: 'all' | '분석' | '점검';
  onFilterChange: (next: 'all' | '분석' | '점검') => void;
  open: boolean;
  onToggle: () => void;
  contextLabel: string;
  ai: { status: 'idle' | 'loading' | 'ok' | 'error'; provider: string | null; model: string | null; message: string | null };
  summary: ChartBoardSummary | null;
  dataStatus: ChartDataStatus;
}) {
  const who = (room: RoomId) => DEPARTMENTS.find((item) => item.id === room)?.who ?? room;
  const visible = lines.filter((line) => filter === 'all' || line.kind === filter);
  const newestFirst = [...visible].reverse();

  const verdict = dataStatus === 'unavailable'
    ? '분석 보류'
    : dataStatus === 'insufficient'
      ? '데이터 부족'
      : dataStatus === 'stale'
        ? '데이터 지연'
        : summary == null
          ? '판정 대기'
          : summary.signal === 'HOLD'
            ? '유지 판정'
            : summary.signal === 'EXIT'
              ? '이탈 판정'
              : '판정 대기';
  const verdictTone: 'ok' | 'warn' | 'error' | 'idle' = dataStatus === 'unavailable'
    ? 'error'
    : dataStatus === 'stale' || dataStatus === 'insufficient'
      ? 'warn'
      : summary?.signal === 'HOLD'
        ? 'ok'
        : summary?.signal === 'EXIT'
          ? 'error'
          : 'idle';

  const aiBadge = ai.status === 'ok'
    ? `AI ${ai.provider ?? '공급자'}${ai.model ? ` · ${ai.model}` : ''}${ai.message === '캐시 재사용' ? ' · 캐시' : ''}`
    : ai.status === 'loading'
      ? 'AI 해설 요청 중'
      : ai.status === 'error'
        ? `AI 해설 불가${ai.message ? ` · ${ai.message}` : ''}`
        : '규칙 기반';

  return (
    <div data-testid="agent-console" style={{ minWidth: 0 }}>
      <PixelPanel
        title="Agent Console"
        right={(
          <span style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
            {(['all', '분석', '점검'] as const).map((item) => (
              <button
                key={item}
                type="button"
                aria-pressed={filter === item}
                onClick={() => onFilterChange(item)}
                style={{
                  minHeight: 22,
                  padding: '0 7px',
                  border: `1px solid ${filter === item ? PIXEL.gold : PIXEL.line}`,
                  background: filter === item ? PIXEL.panelAlt : PIXEL.bg,
                  color: filter === item ? PIXEL.gold : PIXEL.textMuted,
                  fontFamily: PIXEL_SANS,
                  fontSize: 10,
                  cursor: 'pointer',
                }}
              >
                {item === 'all' ? '전체' : item}
              </button>
            ))}
            <button
              type="button"
              aria-expanded={open}
              onClick={onToggle}
              style={{
                minHeight: 22,
                padding: '0 7px',
                border: `1px solid ${PIXEL.line}`,
                background: PIXEL.bg,
                color: PIXEL.textMuted,
                fontFamily: PIXEL_SANS,
                fontSize: 10,
                cursor: 'pointer',
              }}
            >
              {open ? '접기' : '펼치기'}
            </button>
          </span>
        )}
        bodyStyle={{ padding: 0 }}
      >
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center', padding: '5px 8px', borderBottom: `1px solid ${PIXEL.line}`, fontFamily: PIXEL_MONO, fontSize: 10, color: PIXEL.textMuted }}>
          <PixelChip tone={verdictTone}>{verdict}</PixelChip>
          <span style={{ color: PIXEL.text }}>{contextLabel}</span>
          <span>{DATA_STATUS_TEXT[dataStatus]}</span>
          <span style={{ marginLeft: 'auto' }} title="Gemini 우선 → Groq 폴백, 실패 시 규칙 기반 로그">{aiBadge}</span>
        </div>

        {open ? (
          <div style={{ maxHeight: 240, overflowY: 'auto' }}>
            {newestFirst.length === 0 && baseLines.length === 0 ? (
              <p style={{ margin: 0, padding: '10px 12px', fontFamily: PIXEL_MONO, fontSize: 10.5, color: PIXEL.textMuted }}>
                아직 기록이 없습니다. 차트가 갱신되면 여기에 쌓입니다.
              </p>
            ) : (
              <ul style={{ listStyle: 'none', margin: 0, padding: '4px 0' }}>
                {newestFirst.map((line) => (
                  <li
                    key={line.id}
                    style={{
                      display: 'flex',
                      gap: 8,
                      alignItems: 'baseline',
                      padding: '4px 10px',
                      fontFamily: PIXEL_MONO,
                      fontSize: 10.5,
                      lineHeight: 1.6,
                      color: line.tone === 'ok' ? PIXEL.green : line.tone === 'warn' ? PIXEL.gold : line.tone === 'error' ? PIXEL.red : PIXEL.text,
                    }}
                  >
                    <span aria-hidden="true">{line.kind === '분석' ? '▸' : '·'}</span>
                    <span style={{ color: PIXEL.textMuted, flexShrink: 0, width: 44 }}>{who(line.dept)}</span>
                    <span style={{ color: PIXEL.textMuted, flexShrink: 0, width: 38, textAlign: 'right' }}>
                      {line.at == null ? '상태' : clockText(new Date(line.at).toISOString())}
                    </span>
                    <span style={{ minWidth: 0, wordBreak: 'break-word' }}>{line.text}</span>
                  </li>
                ))}
                {baseLines.map((line, index) => (
                  <li
                    key={`base-${line.room}-${index}`}
                    style={{
                      display: 'flex',
                      gap: 8,
                      alignItems: 'baseline',
                      padding: '4px 10px',
                      fontFamily: PIXEL_MONO,
                      fontSize: 10.5,
                      lineHeight: 1.6,
                      opacity: 0.85,
                      color: line.tone === 'ok' ? PIXEL.green : line.tone === 'warn' ? PIXEL.gold : line.tone === 'error' ? PIXEL.red : PIXEL.textMuted,
                    }}
                  >
                    <span aria-hidden="true">·</span>
                    <span style={{ color: PIXEL.textMuted, flexShrink: 0, width: 44 }}>{who(line.room)}</span>
                    <span style={{ color: PIXEL.textMuted, flexShrink: 0, width: 38, textAlign: 'right' }}>상태</span>
                    <span style={{ minWidth: 0, wordBreak: 'break-word' }}>{line.text}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        ) : null}
      </PixelPanel>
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
  volumeRatioMissing,
  onOpenFullChart,
}: {
  summary: ChartBoardSummary | null;
  market: AnalysisMarket;
  laneLabel: string;
  displayName: string;
  symbol: string;
  timeframe: UnifiedChartTimeframe;
  dataStatus: ChartDataStatus;
  chartFailed: boolean;
  volumeRatioMissing: boolean;
  onOpenFullChart: () => void;
}) {
  const changeTone = summary == null || summary.changePercent == null
    ? PIXEL.textMuted
    : summary.changePercent >= 0 ? PIXEL.green : PIXEL.red;
  return (
    <div data-testid="office-chart-analysis" style={{ minWidth: 0 }}>
      <PixelPanel
        title={`차트 분석 · ${laneLabel}`}
        right={summary
          ? <PixelChip tone={SIGNAL_TONE[summary.signal]}>{`신호 ${SIGNAL_LABEL[summary.signal]}`}</PixelChip>
          : <PixelChip tone="idle">분석 없음</PixelChip>}
      >
        {!summary ? (
          <p style={{ margin: 0, fontFamily: PIXEL_MONO, fontSize: 10.5, lineHeight: 1.7, color: PIXEL.textMuted }}>
            {chartFailed
              ? '차트 연결 오류로 분석을 만들 수 없습니다.'
              : '캔들이 2개 미만이라 분석을 만들지 않습니다. 심볼과 시간봉을 확인하세요.'}
          </p>
        ) : (
          <>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'baseline', fontFamily: PIXEL_MONO, fontSize: 10.5, color: PIXEL.textMuted }}>
              <span style={{ color: PIXEL.text }}>{displayName} · {symbol}</span>
              <span>{formatChartPrice(summary.latestClose, market)}</span>
              <span style={{ color: changeTone }}>직전 봉 대비 {formatChartPercent(summary.changePercent)}</span>
              <span>{TIMEFRAME_LABELS[timeframe]}</span>
              <span style={{ marginLeft: 'auto' }}>{chartDataStatusLabel(dataStatus)}</span>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 6, marginTop: 8 }}>
              <Tile
                label="추세"
                value={summary.trend}
                note="파동·이동평균 기준"
                tone={summary.trend === '상승' ? PIXEL.green : summary.trend === '하락' ? PIXEL.red : undefined}
              />
              <Tile
                label="방향"
                value={summary.bias === 'bullish' ? '상승 우위' : summary.bias === 'bearish' ? '하락 우위' : '중립'}
                note="추세에서 파생"
                tone={summary.bias === 'bullish' ? PIXEL.green : summary.bias === 'bearish' ? PIXEL.red : undefined}
              />
              <Tile label="신호" value={SIGNAL_LABEL[summary.signal]} note={`${summary.signal} · 규칙 기반`} />
              <Tile label="완료 봉" value={`${summary.closedCandles}개`} note={TIMEFRAME_LABELS[timeframe]} />
              <Tile label="지지 참고" value={formatChartPrice(summary.support, market)} note="최근 저점 기준" />
              <Tile label="저항 참고" value={formatChartPrice(summary.resistance, market)} note="최근 고점 기준" />
              <Tile label="목표 참고" value={formatChartPrice(summary.targetReference, market)} note="도달 보장 아님" />
              <Tile label="무효화 참고" value={formatChartPrice(summary.invalidationReference, market)} note="이탈 시 신호 무효" />
            </div>

            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 8, padding: '6px 8px', border: `1px solid ${PIXEL.line}`, background: PIXEL.bg, fontFamily: PIXEL_MONO, fontSize: 10.5, color: PIXEL.textMuted }}>
              <span>RSI14 <span style={{ color: PIXEL.text }}>{summary.rsi14 == null ? '—' : summary.rsi14.toFixed(1)}</span></span>
              <span>MACD hist <span style={{ color: summary.macdHistogram == null ? PIXEL.text : summary.macdHistogram >= 0 ? PIXEL.green : PIXEL.red }}>{signedText(summary.macdHistogram)}</span></span>
              <span>
                거래량(20){' '}
                <span
                  style={{ color: PIXEL.text }}
                  title={volumeRatioMissing ? '최근 봉 거래량이 제공되지 않아 계산하지 않습니다.' : undefined}
                >
                  {volumeRatioMissing ? '—' : ratioText(summary.volumeRatio20)}
                </span>
              </span>
              <span>
                패턴 <span style={{ color: PIXEL.text }}>
                  {summary.pattern
                    ? `${summary.pattern.label} · ${PATTERN_STATUS_LABEL[summary.pattern.status]} · ${summary.pattern.bias === 'bullish' ? '상승' : '하락'}`
                    : '없음'}
                </span>
              </span>
            </div>

            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', marginTop: 8 }}>
              <PixelButton tone="gold" onClick={onOpenFullChart}>전체 분석 열기</PixelButton>
              <span style={{ fontFamily: PIXEL_MONO, fontSize: 9.5, lineHeight: 1.6, color: PIXEL.textMuted }}>
                규칙 기반 참고값이며 주문 지시가 아닙니다. 지지·저항은 최근 캔들 기준입니다.
              </span>
            </div>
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
    <div style={{ minWidth: 0, padding: '7px 8px', border: `1px solid ${PIXEL.line}`, background: PIXEL.bg }}>
      <p style={{ margin: 0, fontFamily: PIXEL_MONO, fontSize: 9.5, letterSpacing: '0.04em', color: PIXEL.textMuted }}>{label}</p>
      <p style={{ margin: '2px 0 0', fontFamily: PIXEL_MONO, fontSize: 13, fontWeight: 700, color: tone ?? PIXEL.text, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        {value}
      </p>
      <p style={{ margin: '1px 0 0', fontFamily: PIXEL_MONO, fontSize: 9, color: PIXEL.textMuted, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{note}</p>
    </div>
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
