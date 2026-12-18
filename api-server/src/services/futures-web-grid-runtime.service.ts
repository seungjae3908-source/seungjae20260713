/**
 * 코인선물 거미줄 엔진 런타임 — 모의투자와 실거래를 같은 신호로 동시에 돌린다.
 *
 * - 모의(paper): 엔진 표(paper_positions/paper_trades)에 가상 체결을 기록한다. API 주문 없음.
 * - 실거래(live): 같은 신호를 빗겟 선물 API로 보낸다. 자격증명·스위치가 없으면 '차단'으로 기록하고
 *   모의는 계속 진행한다(실거래 실패가 모의를 멈추지 않는다).
 * - 긴급정지: 자동 진입 포지션(이 엔진이 연 포지션)만 청산한다. 수동 포지션은 건드리지 않는다.
 * - 일시정지: 미체결 주문 취소만 수행한다(엔진은 시장가만 사용하므로 미체결이 없으면 아무 것도 취소하지 않는다).
 */
import { createHmac } from 'node:crypto';
import {
  DEFAULT_WEB_GRID_CONFIG,
  WEB_GRID_WARNINGS,
  emptyRiskState,
  estimateLiquidationPrice,
  evaluateEntryRisk,
  evaluateExit,
  evaluateGridAdd,
  exitPrices,
  applyGridAdd,
  kstDayKey,
  leverageForVolatility,
  marginRatioPercent,
  minutesUntilTimeStop,
  openGridPosition,
  positionMarginPnlPercent,
  positionMarginPnlUsdt,
  realizedPnlUsdt,
  registerTradeOutcome,
  requiredMarginForTrade,
  rollRiskDay,
  slotMargins,
  type GridPosition,
  type WebGridConfig,
  type WebGridMode,
  type WebGridRiskState,
  type WebGridSide,
} from './futures-web-grid-engine';
import {
  buildPastReview,
  createDefaultPipelineAiCaller,
  pipelineSignalFresh,
  readPipelineRuns,
  runAgentPipeline,
  runsToday,
  PIPELINE_MAX_RUNS_PER_DAY,
  type AgentContext,
  type AgentPipelineRun,
  type PipelineResult,
} from './futures-web-grid-agent-pipeline';
import { getCryptoCommunityUpdates } from './crypto-news.service';
import { sendWebGridPaperTradeTelegram } from './futures-web-grid-telegram.service';
import { decideWebGridPositionWithAi, isWebGridAiDecisionFresh, type WebGridAiDecision } from './futures-web-grid-ai.service';
import {
  appendTrade,
  readEngineConfig,
  readEngineState,
  readPositions,
  readRiskTables,
  readSessionState,
  readSpiderGridState,
  readTrades,
  webGridDataDir,
  writeEngineState,
  writePositions,
  writeRiskTables,
  writeSessionState,
  writeSpiderGridState,
  type SpiderGridStateRow,
  type WebGridEngineState,
  type WebGridRiskTables,
  type WebGridTrade,
} from './futures-web-grid-store';

export type WebGridCandle = { openTimeMs: number; open: number; high: number; low: number; close: number; volume: number };

export type WebGridSignal = {
  side: WebGridSide;
  atMs: number;
  source: string;
  id: string;
};

export type WebGridMarketSnapshot = {
  symbol: string;
  price: number;
  atrPct: number | null;
  change24hPct: number | null;
  candles: WebGridCandle[];
};

export type WebGridLiveOrder = {
  symbol: string;
  side: WebGridSide;
  action: 'open' | 'add' | 'close';
  quantity: number;
  leverage: number;
  reduceOnly: boolean;
};

export type WebGridLiveExecutor = (order: WebGridLiveOrder) => Promise<{ ok: boolean; orderId?: string | null; error?: string | null }>;

export type WebGridTickEvent = {
  mode: WebGridMode;
  action: 'open' | 'add' | 'close';
  symbol: string;
  side: WebGridSide;
  price: number;
  quantity: number;
  marginUsdt: number;
  leverage: number;
  slot: number;
  reason: string | null;
  pnlUsdt: number | null;
};

export type WebGridTickResult = {
  at: string;
  status: 'OK' | 'NO_PRICE';
  events: WebGridTickEvent[];
  signal: { side: WebGridSide; source: string; ageMinutes: number } | null;
  pipeline: { id: string; decision: string; confidence: number | null; status: string; source: string } | null;
  leverage: number | null;
  actions: string[];
  paper: WebGridModeSummary;
  live: WebGridModeSummary & { liveEnabled: boolean; liveBlockReason: string | null };
};

export type WebGridModeSummary = {
  equityUsdt: number;
  usedMarginUsdt: number;
  openPositions: number;
  realizedPnlTodayUsdt: number;
  consecutiveLosses: number;
  cooldownUntil: string | null;
  tradesToday: number;
};

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

export function webGridConfigFromEnv(env: NodeJS.ProcessEnv = process.env): WebGridConfig {
  const num = (key: string, fallback: number) => {
    const raw = env[key];
    if (raw == null || raw.trim() === '') return fallback;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
  };
  return {
    ...DEFAULT_WEB_GRID_CONFIG,
    symbol: env.FUTURES_WEB_GRID_SYMBOL?.trim() || DEFAULT_WEB_GRID_CONFIG.symbol,
    capitalUsdt: num('FUTURES_WEB_GRID_CAPITAL_USDT', DEFAULT_WEB_GRID_CONFIG.capitalUsdt),
    maxPositions: Math.max(1, Math.round(num('FUTURES_WEB_GRID_MAX_POSITIONS', DEFAULT_WEB_GRID_CONFIG.maxPositions))),
  };
}

/**
 * 엔진 운용자본: 환경변수 기본값 대신 환경설정에서 입력한 코인선물 투입자본을
 * 환율로 환산해 저장한 engine_config.capitalUsdt 가 있으면 그 값을 쓴다.
 * 저장값이 없거나 환율을 못 읽어 비어 있으면 env 기본값으로 조용히 폴백한다(0 으로 지어내지 않음).
 */
export function webGridConfigWithStoredCapital(
  env: NodeJS.ProcessEnv = process.env,
  dir: string = webGridDataDir(),
): WebGridConfig {
  const base = webGridConfigFromEnv(env);
  const stored = readEngineConfig(dir);
  if (stored.capitalUsdt != null && Number.isFinite(stored.capitalUsdt) && stored.capitalUsdt > 0) {
    return { ...base, capitalUsdt: stored.capitalUsdt };
  }
  return base;
}

/** 규칙 신호: 5분 완료봉 EMA20/EMA60 정렬 + RSI14 과열 제외. AI 판정이 없어도 규칙만으로 진행한다. */
export function webGridRuleSignal(candles: WebGridCandle[]): { side: WebGridSide; reason: string } | null {
  const closed = candles.slice(0, -1).slice(-120);
  if (closed.length < 60) return null;
  const closes = closed.map((candle) => candle.close);
  const ema = (period: number) => {
    const k = 2 / (period + 1);
    let value = closes[0];
    for (let i = 1; i < closes.length; i += 1) value = closes[i] * k + value * (1 - k);
    return value;
  };
  const ema20 = ema(20);
  const ema60 = ema(60);
  // RSI14 (Wilder 단순화)
  let gains = 0;
  let losses = 0;
  for (let i = closes.length - 14; i < closes.length; i += 1) {
    const change = closes[i] - closes[i - 1];
    if (change >= 0) gains += change;
    else losses -= change;
  }
  const rs = losses === 0 ? Number.POSITIVE_INFINITY : gains / losses;
  const rsi = losses === 0 ? 100 : 100 - 100 / (1 + rs);
  if (ema20 > ema60 && rsi < 70) return { side: 'long', reason: `EMA20>EMA60 · RSI ${rsi.toFixed(1)}` };
  if (ema20 < ema60 && rsi > 30) return { side: 'short', reason: `EMA20<EMA60 · RSI ${rsi.toFixed(1)}` };
  return null;
}

export function atrPercentFromCandles(candles: WebGridCandle[], period = 14): number | null {
  const closed = candles.slice(0, -1);
  if (closed.length < period + 1) return null;
  const recent = closed.slice(-period - 1);
  let sum = 0;
  for (let i = 1; i < recent.length; i += 1) {
    const prevClose = recent[i - 1].close;
    const tr = Math.max(
      recent[i].high - recent[i].low,
      Math.abs(recent[i].high - prevClose),
      Math.abs(recent[i].low - prevClose),
    );
    sum += tr;
  }
  const atr = sum / period;
  const lastClose = recent[recent.length - 1].close;
  if (!(lastClose > 0) || !(atr > 0)) return null;
  return (atr / lastClose) * 100;
}

const BITGET_BASE = 'https://api.bitget.com';

export async function readBitgetWebGridMarket(symbol: string, fetchImpl: typeof fetch = fetch): Promise<WebGridMarketSnapshot | null> {
  const response = await fetchImpl(
    `${BITGET_BASE}/api/v2/mix/market/candles?symbol=${encodeURIComponent(symbol)}&productType=USDT-FUTURES&granularity=5m&limit=200`,
  );
  if (!response.ok) return null;
  const body = await response.json() as { data?: unknown };
  if (!Array.isArray(body.data)) return null;
  const candles: WebGridCandle[] = [];
  for (const row of body.data) {
    if (!Array.isArray(row) || row.length < 6) continue;
    const openTimeMs = Number(row[0]);
    const open = Number(row[1]);
    const high = Number(row[2]);
    const low = Number(row[3]);
    const close = Number(row[4]);
    const volume = Number(row[5]);
    if (![openTimeMs, open, high, low, close].every((value) => Number.isFinite(value))) continue;
    candles.push({ openTimeMs, open, high, low, close, volume: Number.isFinite(volume) ? volume : 0 });
  }
  if (candles.length === 0) return null;
  candles.sort((a, b) => a.openTimeMs - b.openTimeMs);
  const price = candles[candles.length - 1].close;
  const dayAgoIndex = candles.findIndex((candle) => candle.openTimeMs >= candles[candles.length - 1].openTimeMs - 24 * 60 * 60_000);
  const base = dayAgoIndex >= 0 ? candles[dayAgoIndex].open : candles[0].open;
  const change24hPct = base > 0 ? ((price - base) / base) * 100 : null;
  return {
    symbol,
    price,
    atrPct: atrPercentFromCandles(candles),
    change24hPct,
    candles,
  };
}

function bitgetSignedHeaders(apiKey: string, apiSecret: string, passphrase: string, method: string, requestPath: string, body: string) {
  const timestamp = String(Date.now());
  const prehash = `${timestamp}${method}${requestPath}${body}`;
  const sign = createHmac('sha256', apiSecret).update(prehash).digest('base64');
  return {
    'ACCESS-KEY': apiKey,
    'ACCESS-SIGN': sign,
    'ACCESS-TIMESTAMP': timestamp,
    'ACCESS-PASSPHRASE': passphrase,
    'Content-Type': 'application/json',
    locale: 'en-US',
  };
}

/** 빗겟 선물 시장가 주문 실행기(자격증명이 있을 때만 생성). */
export function createBitgetWebGridExecutor(input: {
  apiKey: string;
  apiSecret: string;
  passphrase: string;
  fetchImpl?: typeof fetch;
  /** 거래소/정책 레버리지 상한. 초과 주문은 보내지 않는다. */
  maxLeverage?: number;
}): WebGridLiveExecutor {
  const fetchImpl = input.fetchImpl ?? fetch;
  const maxLeverage = input.maxLeverage && input.maxLeverage > 0 ? input.maxLeverage : 50;
  return async (order) => {
    if (!Number.isFinite(order.leverage) || order.leverage > maxLeverage) {
      return { ok: false, error: `LEVERAGE_LIMIT:${maxLeverage}` };
    }
    if (order.action !== 'close') {
      // 실주문 전에 거래소 계좌의 레버리지를 주문 배율로 맞춘다(엔진 기본 10배 고정, 최대 50배 허용).
      const levPath = '/api/v2/mix/account/set-leverage';
      const levBody = JSON.stringify({
        symbol: order.symbol,
        productType: 'USDT-FUTURES',
        marginCoin: 'USDT',
        leverage: String(order.leverage),
      });
      try {
        const levResponse = await fetchImpl(`${BITGET_BASE}${levPath}`, {
          method: 'POST',
          headers: bitgetSignedHeaders(input.apiKey, input.apiSecret, input.passphrase, 'POST', levPath, levBody),
          body: levBody,
        });
        const levPayload = await levResponse.json() as { code?: string; msg?: string };
        if (levPayload.code !== '00000') {
          return { ok: false, error: `SET_LEVERAGE_FAILED:${levPayload.code ?? 'UNKNOWN'}:${levPayload.msg ?? ''}`.slice(0, 160) };
        }
      } catch (error) {
        return { ok: false, error: `SET_LEVERAGE_FAILED:${error instanceof Error ? error.message.slice(0, 120) : 'NETWORK_ERROR'}` };
      }
    }
    const requestPath = '/api/v2/mix/order/place-order';
    const tradeSide = order.side === 'long'
      ? (order.action === 'close' ? 'sell' : 'buy')
      : (order.action === 'close' ? 'buy' : 'sell');
    const body = JSON.stringify({
      symbol: order.symbol,
      productType: 'USDT-FUTURES',
      marginMode: 'isolated',
      marginCoin: 'USDT',
      size: String(order.quantity),
      price: '',
      side: tradeSide,
      orderType: 'market',
      // one_way_mode 기준: 포지션 방향을 side로 표현한다(양방향 모드에서는 holdSide 사용).
      reduceOnly: order.reduceOnly ? 'YES' : 'NO',
      clientOid: `webgrid-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
    });
    try {
      const response = await fetchImpl(`${BITGET_BASE}${requestPath}`, {
        method: 'POST',
        headers: bitgetSignedHeaders(input.apiKey, input.apiSecret, input.passphrase, 'POST', requestPath, body),
        body,
      });
      const payload = await response.json() as { code?: string; msg?: string; data?: { orderId?: string } };
      if (payload.code === '00000') return { ok: true, orderId: payload.data?.orderId ?? null };
      return { ok: false, error: `${payload.code ?? 'UNKNOWN'}:${payload.msg ?? ''}`.slice(0, 160) };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message.slice(0, 160) : 'NETWORK_ERROR' };
    }
  };
}

export function liveExecutorFromEnv(env: NodeJS.ProcessEnv = process.env): { executor: WebGridLiveExecutor | null; reason: string | null } {
  // 실거래는 기본 차단(fail-closed). 세 스위치가 모두 명시적으로 켜져야만 주문기를 만든다.
  if (env.FUTURES_WEB_GRID_LIVE === 'false') return { executor: null, reason: 'LIVE_DISABLED_BY_SWITCH' };
  if (env.FUTURES_WEB_GRID_LIVE !== 'true') return { executor: null, reason: 'LIVE_NOT_APPROVED' };
  if (env.BITGET_FUTURES_LIVE_ORDER_ENABLED !== 'true') return { executor: null, reason: 'FUTURES_LIVE_ORDER_DISABLED' };
  const apiKey = env.BITGET_API_KEY?.trim();
  // 서버 env 는 BITGET_SECRET_KEY / BITGET_PASSPHRASE 를 쓴다(과거 이름도 함께 허용).
  const apiSecret = (env.BITGET_API_SECRET ?? env.BITGET_SECRET_KEY)?.trim();
  const passphrase = (env.BITGET_API_PASSPHRASE ?? env.BITGET_PASSPHRASE)?.trim();
  if (!apiKey || !apiSecret || !passphrase) return { executor: null, reason: 'BITGET_CREDENTIALS_NOT_CONFIGURED' };
  // 대표 정책(2026-12-18): 거미줄 엔진 레버리지 최대 50배 허용.
  const parsedMax = Number(env.FUTURES_LIVE_MAX_LEVERAGE);
  const maxLeverage = Number.isFinite(parsedMax) && parsedMax > 0 ? Math.min(parsedMax, 50) : 50;
  return { executor: createBitgetWebGridExecutor({ apiKey, apiSecret, passphrase, maxLeverage }), reason: null };
}

function tradesToday(trades: WebGridTrade[], day: string): number {
  const startMs = Date.parse(`${day}T00:00:00+09:00`);
  return trades.filter((trade) => Date.parse(trade.at) >= startMs).length;
}

function riskFor(tables: WebGridRiskTables | null, mode: WebGridMode, nowMs: number, capitalUsdt: number): WebGridRiskState {
  const base = tables?.[mode];
  if (!base) return emptyRiskState(nowMs, capitalUsdt, kstDayKey(nowMs));
  return rollRiskDay(base, nowMs, capitalUsdt);
}

function summarizePositions(
  positions: GridPosition[],
  price: number,
  risk: WebGridRiskState,
  trades: WebGridTrade[],
  nowMs: number,
): { equityUsdt: number; usedMarginUsdt: number; openPositions: number; unrealizedPnlUsdt: number } {
  const open = positions.filter((row) => row.status === 'open');
  const usedMargin = open.reduce((sum, row) => sum + row.marginUsdt, 0);
  const unrealized = open.reduce((sum, row) => sum + (positionMarginPnlUsdt(row, price) ?? 0), 0);
  return {
    equityUsdt: risk.dayStartEquityUsdt + risk.realizedPnlTodayUsdt + unrealized,
    usedMarginUsdt: usedMargin,
    openPositions: open.length,
    unrealizedPnlUsdt: unrealized,
  };
}

export type WebGridMarketProvider = (symbol: string) => Promise<WebGridMarketSnapshot | null>;

/** 한 번의 틱: 청산 → 추가칸 → 신규진입 순서. 모의와 실거래에 같은 신호를 적용한다. */
export async function runFuturesWebGridTick(input: {
  nowMs?: number;
  config?: WebGridConfig;
  readMarket?: WebGridMarketProvider;
  liveExecutor?: WebGridLiveExecutor | null;
  liveBlockReason?: string | null;
  dataDir?: string;
  /** AI 파이프라인이 완료한 신호(완료 후 5분 이내에만 사용). 없으면 규칙 신호로 폴백. */
  pipelineSignal?: { side: WebGridSide; atMs: number; signalId: string; source: string; decision: string; confidence: number | null; pipelineStatus: string } | null;
  /** 보유 포지션 관리 AI 판단(TTL 10분): 추가칸은 action=ADD일 때만, 청산은 CLOSE/방향 반전일 때. */
  aiManage?: WebGridAiDecision | null;
}): Promise<WebGridTickResult> {
  const nowMs = input.nowMs ?? Date.now();
  const dir = input.dataDir ?? webGridDataDir();
  const config = input.config ?? webGridConfigWithStoredCapital(process.env, dir);
  const readMarket = input.readMarket ?? ((symbol: string) => readBitgetWebGridMarket(symbol));
  const market = await readMarket(config.symbol).catch(() => null);
  const at = new Date(nowMs).toISOString();
  const actions: string[] = [];
  const events: WebGridTickEvent[] = [];
  // 일시정지·긴급정지 상태면 신규 진입·추가 칸을 막는다(기존 포지션 청산은 계속).
  const engineState = readEngineState(dir);
  const entriesHalted = engineState.paused;
  const aiFresh = input.aiManage && isWebGridAiDecisionFresh(input.aiManage, nowMs) ? input.aiManage : null;

  const tradesByMode: Record<WebGridMode, WebGridTrade[]> = {
    paper: readTrades('paper', dir),
    live: readTrades('live', dir),
  };
  const riskTables = readRiskTables(dir) ?? {
    paper: emptyRiskState(nowMs, config.capitalUsdt, kstDayKey(nowMs)),
    live: emptyRiskState(nowMs, config.capitalUsdt, kstDayKey(nowMs)),
  };
  const risk: Record<WebGridMode, WebGridRiskState> = {
    paper: riskFor(riskTables, 'paper', nowMs, config.capitalUsdt),
    live: riskFor(riskTables, 'live', nowMs, config.capitalUsdt),
  };
  const positionsByMode: Record<WebGridMode, GridPosition[]> = {
    paper: readPositions('paper', dir),
    live: readPositions('live', dir),
  };

  if (!market || !finite(market.price) || market.price <= 0) {
    const summaries = (['paper', 'live'] as const).map((mode) => ({
      equityUsdt: risk[mode].dayStartEquityUsdt + risk[mode].realizedPnlTodayUsdt,
      usedMarginUsdt: positionsByMode[mode].filter((row) => row.status === 'open').reduce((sum, row) => sum + row.marginUsdt, 0),
      openPositions: positionsByMode[mode].filter((row) => row.status === 'open').length,
      realizedPnlTodayUsdt: risk[mode].realizedPnlTodayUsdt,
      consecutiveLosses: risk[mode].consecutiveLosses,
      cooldownUntil: risk[mode].cooldownUntil,
      tradesToday: tradesToday(tradesByMode[mode], risk[mode].day),
    }));
    return {
      at,
      status: 'NO_PRICE',
      events,
      signal: null,
      pipeline: null,
      leverage: null,
      actions,
      paper: summaries[0],
      live: { ...summaries[1], liveEnabled: Boolean(input.liveExecutor), liveBlockReason: input.liveBlockReason ?? null },
    };
  }

  const price = market.price;
  const executedModes = new Set<WebGridMode>();

  for (const mode of ['paper', 'live'] as const) {
    const positions = positionsByMode[mode];
    const executor = mode === 'live' ? input.liveExecutor ?? null : null;
    // 실거래 실행기가 없으면 실거래 표는 건드리지 않는다(가상 청산·가상 진입 금지).
    if (mode === 'live' && !executor) {
      if (input.liveBlockReason) actions.push(`live:blocked:${input.liveBlockReason}`);
      continue;
    }

    // 1) 청산 — 익절(+10% 증거금) / 손절(-13%) / 시간청산(6시간)
    for (const position of positions) {
      if (position.status !== 'open') continue;
      const verdict = evaluateExit({ position, price, nowMs, config });
      // 하드 손절·익절·시간청산이 우선. 그 외에는 AI가 CLOSE 또는 반대 방향(확신도 70+)을 내면 조기 청산.
      let exitReason: string | null = verdict.exit ? verdict.reason : null;
      if (!exitReason && aiFresh && aiFresh.confidence >= 70) {
        if (position.side !== aiFresh.side) exitReason = 'ai_reversal';
        else if (aiFresh.action === 'CLOSE') exitReason = 'ai_close';
      }
      if (!exitReason) continue;
      if (mode === 'live' && executor) {
        const result = await executor({
          symbol: position.symbol, side: position.side, action: 'close',
          quantity: position.quantity, leverage: position.leverage, reduceOnly: true,
        });
        if (!result.ok) {
          actions.push(`live:close_failed:${position.id}:${result.error ?? 'UNKNOWN'}`);
          continue;
        }
      }
      const pnl = realizedPnlUsdt({ position, exitPrice: price, config });
      position.status = 'closed';
      if (pnl != null) {
        risk[mode] = registerTradeOutcome({ risk: risk[mode], pnlUsdt: pnl, nowMs, config });
      }
      const trade: WebGridTrade = {
        id: `${position.id}-close-${nowMs}`, at, mode, symbol: position.symbol, side: position.side,
        action: 'close', price, quantity: position.quantity, marginUsdt: position.marginUsdt,
        leverage: position.leverage, slot: position.entries.length, reason: exitReason,
        pnlUsdt: pnl,
      };
      tradesByMode[mode].push(trade);
      appendTrade(trade, dir);
      events.push({
        mode, action: 'close', symbol: position.symbol, side: position.side, price,
        quantity: position.quantity, marginUsdt: position.marginUsdt, leverage: position.leverage,
        slot: position.entries.length, reason: exitReason, pnlUsdt: pnl,
      });
      actions.push(`${mode}:close:${exitReason}:${pnl == null ? '—' : `${pnl.toFixed(2)}USDT`}`);
    }

    // 2) AI 확인 추가 칸 — 추가칸은 AI가 같은 방향 ADD(확신도 70+)를 냈을 때만.
    for (const position of positions) {
      if (position.status !== 'open') continue;
      if (entriesHalted) continue;
      if (!aiFresh || aiFresh.side !== position.side || aiFresh.action !== 'ADD' || aiFresh.confidence < 70) continue;
      const add = evaluateGridAdd({ position, price, nowMs, config });
      if (!add.add || add.marginUsdt == null || add.quantity == null) continue;
      if (mode === 'live' && executor) {
        const result = await executor({
          symbol: position.symbol, side: position.side, action: 'add',
          quantity: add.quantity, leverage: position.leverage, reduceOnly: false,
        });
        if (!result.ok) {
          actions.push(`live:add_failed:${position.id}:${result.error ?? 'UNKNOWN'}`);
          continue;
        }
      }
      const updated = applyGridAdd({ position, price, marginUsdt: add.marginUsdt, quantity: add.quantity, nowMs });
      Object.assign(position, updated);
      const trade: WebGridTrade = {
        id: `${position.id}-add-${updated.entries.length}-${nowMs}`, at, mode, symbol: position.symbol,
        side: position.side, action: 'add', price, quantity: add.quantity, marginUsdt: add.marginUsdt,
        leverage: position.leverage, slot: updated.entries.length, reason: `AI_GRID_ADD:${aiFresh.confidence}`, pnlUsdt: null,
      };
      tradesByMode[mode].push(trade);
      appendTrade(trade, dir);
      events.push({
        mode, action: 'add', symbol: position.symbol, side: position.side, price,
        quantity: add.quantity, marginUsdt: add.marginUsdt, leverage: position.leverage,
        slot: updated.entries.length, reason: `AI_GRID_ADD:${aiFresh.confidence}`, pnlUsdt: null,
      });
      if (mode === 'paper') executedModes.add(mode);
      actions.push(`${mode}:add:${updated.entries.length}/${config.maxSlots}@${price}`);
    }

    // 3) 신규 진입 — AI 파이프라인 신호(TTL 5분) 우선, 없으면 규칙 신호 폴백 + ATR 배율
    const openCount = positions.filter((row) => row.status === 'open').length;
    // 신규 진입은 AI 파이프라인 신호만 사용한다(규칙 지표 단독 진입 금지).
    const pipelineFresh = input.pipelineSignal && input.pipelineSignal.pipelineStatus === 'signal'
      && input.pipelineSignal.source !== 'pipeline:rule_fallback'
      && nowMs - input.pipelineSignal.atMs <= 5 * 60_000
      ? input.pipelineSignal : null;
    const signal = pipelineFresh
      ? { side: pipelineFresh.side, reason: `${pipelineFresh.source} (${pipelineFresh.decision} ${pipelineFresh.confidence ?? '—'}%)`, signalAtMs: pipelineFresh.atMs, signalId: pipelineFresh.signalId }
      : null;
    const leverage = leverageForVolatility(market.atrPct, config);
    // 백테스트 근거: 저변동성(ATR% < 0.5) 구간은 비용 대비 기대값이 음수 → 신규 진입 보류.
    const entryAtrOk = !(config.entryAtrMinPct > 0)
      || (market.atrPct != null && Number.isFinite(market.atrPct) && market.atrPct >= config.entryAtrMinPct);
    if (entriesHalted) {
      if (mode === 'paper') actions.push(`paper:entries_halted:${engineState.emergencyStoppedAt ? 'EMERGENCY_STOP' : 'PAUSED'}`);
    } else if (signal && leverage != null && !entryAtrOk) {
      if (mode === 'paper') {
        const atrLabel = market.atrPct == null ? 'NA' : market.atrPct.toFixed(2);
        actions.push(`paper:entry_blocked:ATR_BELOW_MIN:${atrLabel}<${config.entryAtrMinPct}`);
      }
    } else if (signal && leverage != null && openCount < config.maxPositions) {
      const symbolOpen = positions.some((row) => row.symbol === config.symbol && row.status === 'open');
      if (!symbolOpen) {
        const margins = slotMargins(config);
        const summary = summarizePositions(positions, price, risk[mode], tradesByMode[mode], nowMs);
        const gate = evaluateEntryRisk({
          config, risk: risk[mode], nowMs, side: signal.side,
          equityUsdt: summary.equityUsdt, usedMarginUsdt: summary.usedMarginUsdt,
          openPositions: openCount, newMarginUsdt: margins[0],
          signalAt: new Date(signal.signalAtMs).toISOString(), btcChange24hPct: market.change24hPct,
        });
        if (gate.allowed) {
          const opened = openGridPosition({
            mode, symbol: config.symbol, side: signal.side, price, leverage, config,
            nowMs, signalId: signal.signalId, signalAt: new Date(signal.signalAtMs).toISOString(),
          });
          if (opened.position) {
            let liveOk = true;
            if (mode === 'live') {
              if (!executor) {
                liveOk = false;
              } else {
                const result = await executor({
                  symbol: config.symbol, side: signal.side, action: 'open',
                  quantity: opened.position.quantity, leverage, reduceOnly: false,
                });
                if (!result.ok) {
                  liveOk = false;
                  actions.push(`live:open_failed:${result.error ?? 'UNKNOWN'}`);
                }
              }
            }
            if (liveOk) {
              positions.push(opened.position);
              const trade: WebGridTrade = {
                id: `${opened.position.id}-open`, at, mode, symbol: config.symbol, side: signal.side,
                action: 'open', price, quantity: opened.position.quantity, marginUsdt: opened.position.marginUsdt,
                leverage, slot: 1, reason: `SIGNAL:${signal.reason}`, pnlUsdt: null,
              };
              tradesByMode[mode].push(trade);
              appendTrade(trade, dir);
              events.push({
                mode, action: 'open', symbol: config.symbol, side: signal.side, price,
                quantity: opened.position.quantity, marginUsdt: opened.position.marginUsdt,
                leverage, slot: 1, reason: signal.reason, pnlUsdt: null,
              });
              actions.push(`${mode}:open:${signal.side}@${price} x${leverage}`);
            }
          } else if (opened.reason) {
            actions.push(`${mode}:open_blocked:${opened.reason}`);
          }
        } else if (mode === 'paper') {
          actions.push(`paper:entry_blocked:${gate.reasons.join(',')}`);
        }
      }
    }
  }

  writePositions('paper', positionsByMode.paper, dir);
  writePositions('live', positionsByMode.live, dir);
  writeRiskTables({ paper: risk.paper, live: risk.live }, dir);

  // 거미줄 상태 표
  const gridRows: SpiderGridStateRow[] = [];
  for (const mode of ['paper', 'live'] as const) {
    const openPosition = positionsByMode[mode].find((row) => row.status === 'open' && row.symbol === config.symbol);
    gridRows.push({
      mode, symbol: config.symbol,
      slots: openPosition ? openPosition.entries.length : 0,
      maxSlots: config.maxSlots,
      averageEntryPrice: openPosition?.averageEntryPrice ?? null,
      lastEntryAt: openPosition?.lastEntryAt ?? null,
      updatedAt: at,
    });
  }
  writeSpiderGridState(gridRows, dir);

  const summaries = (['paper', 'live'] as const).map((mode) => {
    const summary = summarizePositions(positionsByMode[mode], price, risk[mode], tradesByMode[mode], nowMs);
    return {
      equityUsdt: summary.equityUsdt,
      usedMarginUsdt: summary.usedMarginUsdt,
      openPositions: summary.openPositions,
      realizedPnlTodayUsdt: risk[mode].realizedPnlTodayUsdt,
      consecutiveLosses: risk[mode].consecutiveLosses,
      cooldownUntil: risk[mode].cooldownUntil,
      tradesToday: tradesToday(tradesByMode[mode], risk[mode].day),
    };
  });
  const finalPipelineFresh = input.pipelineSignal && nowMs - input.pipelineSignal.atMs <= 5 * 60_000 ? input.pipelineSignal : null;
  const finalRule = webGridRuleSignal(market.candles);
  return {
    at,
    status: 'OK',
    events,
    signal: finalPipelineFresh
      ? { side: finalPipelineFresh.side, source: finalPipelineFresh.source, ageMinutes: Math.max(0, Math.round((nowMs - finalPipelineFresh.atMs) / 60_000)) }
      : finalRule ? { side: finalRule.side, source: 'rule:EMA20/60+RSI14', ageMinutes: 0 } : null,
    pipeline: input.pipelineSignal
      ? { id: input.pipelineSignal.signalId, decision: input.pipelineSignal.decision, confidence: input.pipelineSignal.confidence, status: input.pipelineSignal.pipelineStatus, source: input.pipelineSignal.source }
      : null,
    leverage: leverageForVolatility(market.atrPct, config),
    actions,
    paper: summaries[0],
    live: { ...summaries[1], liveEnabled: Boolean(input.liveExecutor), liveBlockReason: input.liveBlockReason ?? null },
  };
}

export type WebGridStatus = {
  at: string;
  config: { symbol: string; capitalUsdt: number; maxPositions: number; maxSlots: number; leverageMin: number; leverageMax: number; tpMarginPct: number; slMarginPct: number; maxHoldMinutes: number; riskPerTradePct: number; dailyLossLimitPct: number; requiredMarginUsdt: number; slotMarginsUsdt: number[] };
  warnings: readonly string[];
  live: { enabled: boolean; blockReason: string | null };
  engine: WebGridEngineState;
  lastPrice: number | null;
  lastTick: WebGridTickResult | null;
  /** 최근 AI 파이프라인 판정(에이전트 브리핑 포함) — 카드 UI용 */
  pipeline: AgentPipelineRun | null;
  pipelineRunsToday: number;
  /** 자동매매 정지 시각 — 이 시각 이후 기록만 현재 세션으로 집계/표시한다. */
  sessionResetAt: string | null;
  modes: Record<WebGridMode, {
    summary: WebGridModeSummary & { equityUsdt: number; usedMarginUsdt: number; marginRatioPercent: number | null; unrealizedPnlUsdt: number };
    /** 현재 세션(정지 이후 재시작 기준) 실적 — 정지 후 다시 시작하면 0부터 새로 쌓인다. */
    session: { resetAt: string | null; realizedPnlUsdt: number; tradesCount: number; wins: number; losses: number };
    positions: {
      id: string; symbol: string; side: WebGridSide; leverage: number; averageEntryPrice: number;
      quantity: number; marginUsdt: number; slots: number; maxSlots: number;
      pnlPercent: number | null; pnlUsdt: number | null; liquidationPrice: number | null;
      takeProfitPrice: number | null; stopLossPrice: number | null;
      minutesToTimeStop: number | null; timeStopAt: string; openedAt: string; lastEntryAt: string;
    }[];
  }>;
};

export function readWebGridStatus(input: { price?: number | null; config?: WebGridConfig; lastTick?: WebGridTickResult | null; nowMs?: number; dataDir?: string; liveBlockReason?: string | null; liveEnabled?: boolean } = {}): WebGridStatus {
  const dir = input.dataDir ?? webGridDataDir();
  const config = input.config ?? webGridConfigWithStoredCapital(process.env, dir);
  const nowMs = input.nowMs ?? Date.now();
  const riskTables = readRiskTables(dir);
  const price = finite(input.price) ? input.price : null;
  const allRuns = readPipelineRuns(dir);
  const pipeline = allRuns.length > 0 ? allRuns[allRuns.length - 1] : null;
  const sessionResetAt = readSessionState(dir).resetAt;
  const resetMs = sessionResetAt ? Date.parse(sessionResetAt) : Number.NaN;
  const modes = {} as WebGridStatus['modes'];
  for (const mode of ['paper', 'live'] as const) {
    const positions = readPositions(mode, dir);
    const open = positions.filter((row) => row.status === 'open');
    const risk = riskFor(riskTables, mode, nowMs, config.capitalUsdt);
    const trades = readTrades(mode, dir);
    const summary = summarizePositions(positions, price ?? 0, risk, trades, nowMs);
    const sessionTrades = trades.filter((trade) => {
      if (trade.action !== 'close') return false;
      const atMs = Date.parse(trade.at);
      return Number.isFinite(atMs) && (!Number.isFinite(resetMs) || atMs >= resetMs);
    });
    const sessionRealized = sessionTrades.reduce((sum, trade) => sum + (trade.pnlUsdt ?? 0), 0);
    modes[mode] = {
      session: {
        resetAt: sessionResetAt,
        realizedPnlUsdt: Math.round(sessionRealized * 100) / 100,
        tradesCount: sessionTrades.length,
        wins: sessionTrades.filter((trade) => (trade.pnlUsdt ?? 0) > 0).length,
        losses: sessionTrades.filter((trade) => (trade.pnlUsdt ?? 0) < 0).length,
      },
      summary: {
        equityUsdt: summary.equityUsdt,
        usedMarginUsdt: summary.usedMarginUsdt,
        openPositions: summary.openPositions,
        realizedPnlTodayUsdt: risk.realizedPnlTodayUsdt,
        consecutiveLosses: risk.consecutiveLosses,
        cooldownUntil: risk.cooldownUntil,
        tradesToday: tradesToday(trades, risk.day),
        marginRatioPercent: marginRatioPercent(summary.usedMarginUsdt, summary.equityUsdt),
        unrealizedPnlUsdt: summary.unrealizedPnlUsdt,
      },
      positions: open.map((position) => {
        const prices = exitPrices(position, config);
        return {
          id: position.id,
          symbol: position.symbol,
          side: position.side,
          leverage: position.leverage,
          averageEntryPrice: position.averageEntryPrice,
          quantity: position.quantity,
          marginUsdt: position.marginUsdt,
          slots: position.entries.length,
          maxSlots: config.maxSlots,
          pnlPercent: price == null ? null : positionMarginPnlPercent(position, price),
          pnlUsdt: price == null ? null : positionMarginPnlUsdt(position, price),
          liquidationPrice: estimateLiquidationPrice(position, config),
          takeProfitPrice: prices.takeProfitPrice,
          stopLossPrice: prices.stopLossPrice,
          minutesToTimeStop: minutesUntilTimeStop(position, nowMs),
          timeStopAt: position.timeStopAt,
          openedAt: position.openedAt,
          lastEntryAt: position.lastEntryAt,
        };
      }),
    };
  }
  return {
    at: new Date(nowMs).toISOString(),
    config: {
      symbol: config.symbol,
      capitalUsdt: config.capitalUsdt,
      maxPositions: config.maxPositions,
      maxSlots: config.maxSlots,
      leverageMin: config.leverageMin,
      leverageMax: config.leverageMax,
      tpMarginPct: config.tpMarginPct,
      slMarginPct: config.slMarginPct,
      maxHoldMinutes: config.maxHoldMinutes,
      riskPerTradePct: config.riskPerTradePct,
      dailyLossLimitPct: config.dailyLossLimitPct,
      requiredMarginUsdt: requiredMarginForTrade(config),
      slotMarginsUsdt: slotMargins(config),
    },
    warnings: WEB_GRID_WARNINGS,
    live: { enabled: input.liveEnabled ?? Boolean(liveExecutorFromEnv().executor), blockReason: input.liveBlockReason ?? liveExecutorFromEnv().reason },
    engine: readEngineState(dir),
    lastPrice: price,
    lastTick: input.lastTick ?? null,
    pipeline: pipeline ?? null,
    pipelineRunsToday: runsToday(allRuns, nowMs),
    sessionResetAt,
    modes,
  };
}

/** 파이프라인 문맥용 지표 계산(완료봉만). 값이 없으면 null — 지어내지 않는다. */
export function indicatorsFromCandles(candles: WebGridCandle[]) {
  const closed = candles.slice(0, -1);
  if (closed.length < 60) {
    return { ema20: null, ema60: null, rsi14: null, macdHistogram: null, atrPct: atrPercentFromCandles(candles), trend: null, high52w: null, low52w: null };
  }
  const closes = closed.map((candle) => candle.close);
  const emaSeries = (period: number) => {
    const k = 2 / (period + 1);
    let value = closes[0];
    for (let i = 1; i < closes.length; i += 1) value = closes[i] * k + value * (1 - k);
    return value;
  };
  const ema20 = emaSeries(20);
  const ema60 = emaSeries(60);
  const ema12 = emaSeries(12);
  const ema26 = emaSeries(26);
  let gains = 0;
  let losses = 0;
  for (let i = closes.length - 14; i < closes.length; i += 1) {
    const change = closes[i] - closes[i - 1];
    if (change >= 0) gains += change;
    else losses -= change;
  }
  const rsi14 = losses === 0 ? 100 : 100 - 100 / (1 + gains / losses);
  const window = closed.slice(-288); // 24시간(5분봉)
  const high24h = Math.max(...window.map((candle) => candle.high));
  const low24h = Math.min(...window.map((candle) => candle.low));
  return {
    ema20, ema60, rsi14,
    macdHistogram: (ema12 - ema26),
    atrPct: atrPercentFromCandles(candles),
    trend: ema20 > ema60 ? 'up' as const : ema20 < ema60 ? 'down' as const : 'flat' as const,
    high52w: high24h,
    low52w: low24h,
  };
}

/**
 * 정밀 분석(수동 1회) — 트레이딩 탭에서 고른 종목으로 13명 에이전트 파이프라인을 즉시 실행한다.
 * 실패해도 예외를 던지지 않고 { ok:false, error } 를 돌려준다(지어낸 판정 금지).
 */
export async function runWebGridAnalysisOnDemand(input: {
  symbol?: string | null;
  nowMs?: number;
  dir?: string;
} = {}): Promise<{ ok: true; run: PipelineResult['run']; result: PipelineResult } | { ok: false; error: string }> {
  const dir = input.dir ?? webGridDataDir();
  const rawSymbol = (input.symbol ?? '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  const config = webGridConfigWithStoredCapital(process.env, dir);
  const symbol = rawSymbol || config.symbol;
  if (!/^[A-Z0-9]{3,20}$/.test(symbol)) return { ok: false, error: 'SYMBOL_INVALID' };
  const market = await readBitgetWebGridMarket(symbol).catch(() => null);
  if (!market) return { ok: false, error: 'MARKET_UNAVAILABLE' };
  const nowMs = input.nowMs ?? Date.now();
  const indicators = indicatorsFromCandles(market.candles);
  let news: AgentContext['news'] = [];
  try {
    const community = await Promise.race([
      getCryptoCommunityUpdates(symbol),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 8_000)),
    ]);
    news = (community?.items ?? []).slice(0, 5).map((item) => ({ title: item.title, source: item.source ?? 'unknown', publishedAt: item.publishedAt ?? '' }));
  } catch { news = []; }
  const rule = webGridRuleSignal(market.candles);
  const runs = readPipelineRuns(dir);
  const ctx: AgentContext = {
    symbol,
    price: market.price,
    atrPct: market.atrPct,
    change24hPct: market.change24hPct,
    indicators,
    fundamentals: null,
    news,
    sentiment: { fearGreedIndex: null, label: null },
    pastReview: buildPastReview(runs, symbol, market.price),
    ruleFallback: rule ? { side: rule.side, reason: rule.reason } : null,
  };
  try {
    const result = await runAgentPipeline({ ctx, callAi: createDefaultPipelineAiCaller(), nowMs, existingRuns: runs });
    return { ok: true, run: result.run, result };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message.slice(0, 120) : 'PIPELINE_FAILED' };
  }
}

let runtimeState: { lastTick: WebGridTickResult | null; lastPrice: number | null } = { lastTick: null, lastPrice: null };
let workerTimer: NodeJS.Timeout | null = null;

/** 일시정지/재개 — 재개 시 긴급정지도 함께 해제한다. */
export function setFuturesWebGridPaused(paused: boolean, input: { dir?: string; nowMs?: number; reason?: string | null } = {}) {
  const dir = input.dir ?? webGridDataDir();
  const nowMs = input.nowMs ?? Date.now();
  const current = readEngineState(dir);
  // 정지 시점을 세션 리셋 기준으로 기록한다(재시작 후 대시보드·차트 마커는 이 시각 이후만 표시).
  if (paused) writeSessionState({ resetAt: new Date(nowMs).toISOString() }, dir);
  const next: WebGridEngineState = paused
    ? {
        paused: true,
        pausedAt: current.pausedAt ?? new Date(nowMs).toISOString(),
        emergencyStoppedAt: current.emergencyStoppedAt,
        emergencyReason: input.reason ?? current.emergencyReason,
      }
    : { paused: false, pausedAt: null, emergencyStoppedAt: null, emergencyReason: null };
  writeEngineState(next, dir);
  return next;
}

/** 긴급정지 — 이 엔진이 연 포지션만 현재가로 청산하고 신규 진입을 막는다(수동 포지션 불간섭). */
export async function emergencyStopFuturesWebGrid(input: {
  dir?: string;
  nowMs?: number;
  reason?: string;
  config?: WebGridConfig;
  readMarket?: WebGridMarketProvider;
  liveExecutor?: WebGridLiveExecutor | null;
} = {}): Promise<{ ok: boolean; reason: string | null; closed: { paper: number; live: number }; failedLive: string[]; state: WebGridEngineState; events: WebGridTickEvent[] }> {
  const dir = input.dir ?? webGridDataDir();
  const nowMs = input.nowMs ?? Date.now();
  const config = input.config ?? webGridConfigWithStoredCapital(process.env, dir);
  const at = new Date(nowMs).toISOString();
  // 긴급정지도 세션 종료로 기록한다(해제·재시작 후 대시보드·마커 리셋).
  writeSessionState({ resetAt: at }, dir);
  const readMarket = input.readMarket ?? ((symbol: string) => readBitgetWebGridMarket(symbol));
  const { executor } = input.liveExecutor !== undefined
    ? { executor: input.liveExecutor }
    : liveExecutorFromEnv();
  const market = await readMarket(config.symbol).catch(() => null);
  const price = market && finite(market.price) && market.price > 0 ? market.price : null;
  const closed = { paper: 0, live: 0 };
  const failedLive: string[] = [];
  const events: WebGridTickEvent[] = [];
  if (price != null) {
    const riskTables = readRiskTables(dir) ?? {
      paper: emptyRiskState(nowMs, config.capitalUsdt, kstDayKey(nowMs)),
      live: emptyRiskState(nowMs, config.capitalUsdt, kstDayKey(nowMs)),
    };
    const risk: Record<WebGridMode, WebGridRiskState> = {
      paper: riskFor(riskTables, 'paper', nowMs, config.capitalUsdt),
      live: riskFor(riskTables, 'live', nowMs, config.capitalUsdt),
    };
    for (const mode of ['paper', 'live'] as const) {
      const positions = readPositions(mode, dir);
      for (const position of positions) {
        if (position.status !== 'open') continue;
        if (mode === 'live') {
          if (!executor) { failedLive.push(`${position.id}:LIVE_EXECUTOR_UNAVAILABLE`); continue; }
          const result = await executor({
            symbol: position.symbol, side: position.side, action: 'close',
            quantity: position.quantity, leverage: position.leverage, reduceOnly: true,
          });
          if (!result.ok) { failedLive.push(`${position.id}:${result.error ?? 'UNKNOWN'}`); continue; }
        }
        const pnl = realizedPnlUsdt({ position, exitPrice: price, config });
        position.status = 'closed';
        if (pnl != null) risk[mode] = registerTradeOutcome({ risk: risk[mode], pnlUsdt: pnl, nowMs, config });
        appendTrade({
          id: `${position.id}-emergency-${nowMs}`, at, mode, symbol: position.symbol, side: position.side,
          action: 'close', price, quantity: position.quantity, marginUsdt: position.marginUsdt,
          leverage: position.leverage, slot: position.entries.length, reason: 'EMERGENCY_STOP', pnlUsdt: pnl,
        }, dir);
        events.push({
          mode, action: 'close', symbol: position.symbol, side: position.side, price,
          quantity: position.quantity, marginUsdt: position.marginUsdt, leverage: position.leverage,
          slot: position.entries.length, reason: 'EMERGENCY_STOP', pnlUsdt: pnl,
        });
        closed[mode] += 1;
      }
      writePositions(mode, positions, dir);
    }
    writeRiskTables({ paper: risk.paper, live: risk.live }, dir);
  }
  const state = setFuturesWebGridPaused(true, { dir, nowMs, reason: input.reason ?? 'EMERGENCY_STOP' });
  const nextState: WebGridEngineState = { ...state, emergencyStoppedAt: at, emergencyReason: input.reason ?? 'EMERGENCY_STOP' };
  writeEngineState(nextState, dir);
  return {
    ok: price != null && failedLive.length === 0,
    reason: price == null ? 'PRICE_UNAVAILABLE' : failedLive.length > 0 ? 'LIVE_CLOSE_FAILED' : null,
    closed,
    failedLive,
    state: nextState,
    events,
  };
}
let lastPipelineAtMs = 0;
let lastAiManageAtMs = 0;
let activeAiManage: WebGridAiDecision | null = null;
let activePipelineSignal: { side: WebGridSide; atMs: number; signalId: string; source: string; decision: string; confidence: number | null; pipelineStatus: string } | null = null;

export function readWebGridRuntimeState() {
  return runtimeState;
}

export function startFuturesWebGridWorker(): { stop(): void } | null {
  if (process.env.FUTURES_WEB_GRID_ENABLED === 'false') return null;
  if (workerTimer) return { stop: () => { if (workerTimer) clearInterval(workerTimer); workerTimer = null; } };
  const startupConfig = webGridConfigWithStoredCapital();
  const { executor, reason } = liveExecutorFromEnv();
  let running = false;
  let pipelineRunning = false;
  let aiManageRunning = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      // 환경설정 금액 연동(engine_config)을 매 틱 다시 읽어 재시작 없이 반영한다.
      const config = webGridConfigWithStoredCapital();
      const { executor: liveExecutor, reason: liveBlockReason } = liveExecutorFromEnv();
      const market = await readBitgetWebGridMarket(config.symbol).catch(() => null);
      const nowMs = Date.now();
      if (market) runtimeState.lastPrice = market.price;
      const halted = readEngineState().paused;
      // AI >= 13명 파이프라인: 5분마다, 포지션이 없고 일일 상한(20회) 미만일 때 백그라운드로 1회 실행.
      // (틱을 막지 않는다 — AI 호출이 느려도 30초 매매 루프는 계속 돈다.)
      if (!halted && market && nowMs - lastPipelineAtMs >= 5 * 60_000 && !pipelineRunning) {
        const runs = readPipelineRuns();
        const anyOpen = (['paper', 'live'] as const).some((mode) => readPositions(mode).some((row) => row.status === 'open'));
        if (!anyOpen && runsToday(runs, nowMs) < PIPELINE_MAX_RUNS_PER_DAY) {
          lastPipelineAtMs = nowMs;
          pipelineRunning = true;
          const startedMarket = market;
          void (async () => {
            try {
              const indicators = indicatorsFromCandles(startedMarket.candles);
              let news: AgentContext['news'] = [];
              try {
                const community = await Promise.race([
                  getCryptoCommunityUpdates(config.symbol),
                  new Promise<null>((resolve) => setTimeout(() => resolve(null), 8_000)),
                ]);
                news = (community?.items ?? []).slice(0, 5).map((item) => ({ title: item.title, source: item.source ?? 'unknown', publishedAt: item.publishedAt ?? '' }));
              } catch { news = []; }
              const rule = webGridRuleSignal(startedMarket.candles);
              const ctx: AgentContext = {
                symbol: config.symbol,
                price: startedMarket.price,
                atrPct: startedMarket.atrPct,
                change24hPct: startedMarket.change24hPct,
                indicators,
                fundamentals: null,
                news,
                sentiment: { fearGreedIndex: null, label: null },
                pastReview: buildPastReview(runs, config.symbol, startedMarket.price),
                ruleFallback: rule ? { side: rule.side, reason: rule.reason } : null,
              };
              const pipeline = await runAgentPipeline({ ctx, callAi: createDefaultPipelineAiCaller(), nowMs, existingRuns: runs });
              const run = pipeline.run;
              const doneMs = Date.now();
              console.log('[futures-web-grid] pipeline', JSON.stringify({ id: run.id, status: run.status, decision: run.final_decision, confidence: run.confidence, orderSide: pipeline.orderSide, reject: pipeline.rejectReason, aiResponses: pipeline.aiResponses, aiFailures: pipeline.aiFailures }));
              if (pipeline.orderSide && run.status === 'signal' && pipelineSignalFresh(run, doneMs)) {
                activePipelineSignal = {
                  side: pipeline.orderSide, atMs: doneMs, signalId: run.id,
                  source: 'pipeline:ai13',
                  decision: run.final_decision, confidence: run.confidence, pipelineStatus: run.status,
                };
              }
            } catch (error) {
              console.error('[futures-web-grid] pipeline failed', error instanceof Error ? error.message : 'UNKNOWN');
            } finally {
              pipelineRunning = false;
            }
          })();
        }
      }
      // 보유 포지션 관리 AI 판단 — 5분마다 백그라운드 단일 호출(추가칸·조기청산). 실패 시 추가칸 없음·하드 손절/익절만.
      if (!halted && market && !aiManageRunning) {
        const openPositions = [
          ...readPositions('paper').filter((row) => row.status === 'open'),
          ...readPositions('live').filter((row) => row.status === 'open'),
        ];
        const target = openPositions[0];
        if (target && nowMs - lastAiManageAtMs >= 5 * 60_000) {
          lastAiManageAtMs = nowMs;
          aiManageRunning = true;
          const startedMarket = market;
          const startedAtMs = nowMs;
          void (async () => {
            try {
              const indicators = indicatorsFromCandles(startedMarket.candles);
              const decision = await decideWebGridPositionWithAi({
                symbol: config.symbol,
                position: {
                  side: target.side, averageEntryPrice: target.averageEntryPrice, price: startedMarket.price,
                  pnlPercent: positionMarginPnlPercent(target, startedMarket.price) ?? 0,
                  leverage: target.leverage, slots: target.entries.length, maxSlots: config.maxSlots,
                  ageMinutes: Math.max(0, Math.round((startedAtMs - Date.parse(target.openedAt)) / 60_000)),
                },
                atrPct: startedMarket.atrPct, change24hPct: startedMarket.change24hPct,
                indicators: {
                  ema20: indicators.ema20, ema60: indicators.ema60, rsi14: indicators.rsi14,
                  macdHistogram: indicators.macdHistogram, trend: indicators.trend,
                },
                recentCandles: startedMarket.candles.slice(-8).map((candle) => ({ close: candle.close })),
                nowMs: Date.now(),
              });
              if (decision) {
                activeAiManage = decision;
                console.log('[futures-web-grid] ai-manage', JSON.stringify({ side: decision.side, action: decision.action, confidence: decision.confidence, source: decision.source, reason: decision.reason }));
              } else {
                console.warn('[futures-web-grid] ai-manage failed — 추가칸 보류');
              }
            } catch (error) {
              console.warn('[futures-web-grid] ai-manage error', error instanceof Error ? error.message : 'UNKNOWN');
            } finally {
              aiManageRunning = false;
            }
          })();
        }
      }
      const pipelineSignal = activePipelineSignal && nowMs - activePipelineSignal.atMs <= 5 * 60_000 ? activePipelineSignal : null;
      const result = await runFuturesWebGridTick({
        config, liveExecutor, liveBlockReason, nowMs,
        readMarket: async () => market,
        pipelineSignal,
        aiManage: activeAiManage,
      });
      runtimeState.lastTick = result;
      if (result.actions.length > 0) {
        console.log('[futures-web-grid]', JSON.stringify({ at: result.at, actions: result.actions, leverage: result.leverage }));
      }
      // 모의 진입·청산 결과를 지정 텔레그램 방으로 보낸다(실패해도 매매 루프는 계속).
      if (result.events.some((event) => event.mode === 'paper')) {
        try {
          const notified = await sendWebGridPaperTradeTelegram(result.events, { atIso: result.at });
          if (notified.sent > 0) console.log('[futures-web-grid] telegram sent', JSON.stringify({ sent: notified.sent, failed: notified.failed }));
          if (!notified.ok) console.warn('[futures-web-grid] telegram notify failed', notified.error);
        } catch (error) {
          console.warn('[futures-web-grid] telegram notify error', error instanceof Error ? error.message : 'UNKNOWN');
        }
      }
    } catch (error) {
      console.error('[futures-web-grid] tick failed', error instanceof Error ? error.message : 'UNKNOWN');
    } finally {
      running = false;
    }
  };
  void tick();
  workerTimer = setInterval(() => { void tick(); }, 30_000);
  console.log('[futures-web-grid] worker started', JSON.stringify({ symbol: startupConfig.symbol, capitalUsdt: startupConfig.capitalUsdt, live: executor ? 'configured' : reason }));
  return { stop: () => { if (workerTimer) clearInterval(workerTimer); workerTimer = null; } };
}
