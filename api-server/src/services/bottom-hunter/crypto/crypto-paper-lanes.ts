/**
 * Bottom Hunter CRYPTO ULTIMATE — 모의매매 레인(확장).
 *
 * 기존 TYPE A/B 엔진·데이터·지표·비용 설정을 재사용하고, 독립된 모의매매 레인 3개를 기록한다.
 *  - 레인 A: 기존 TYPE A(바닥 반전형) 신호·모의 청산 결과를 그대로 편입한다(조건 변경 금지).
 *  - 레인 B(돌파): 1H 확정봉 종가 > 직전 20봉 고점, 거래량 >= 직전 20봉 평균 3배,
 *                  코인·BTC 모두 4H 확정 종가 > EMA50 이고 EMA50 상승.
 *                  손절 = 진입 − 4×ATR14(1H), 트레일링 = 보유 중 최고가 − 4×ATR14.
 *  - 레인 C(바닥반전): 최근 6개 4H 확정봉 안에 (120봉 신저가 / RSI14<30 / 거래량 2배)가
 *                  각각 다른 봉이어도 모두 있었고, 직전 봉 고가를 넘는 양봉이 나오면 진입.
 *                  손절 = 6봉 저점 − 0.5×ATR14, 목표 = 3R, 최대 30봉(4H).
 *
 * 공통 계약:
 *  - 확정봉만 사용(closedCandles), 진입은 신호 다음 봉 시가, 같은 봉에서 손절·목표 동시 도달 시 손절 우선.
 *  - 비용: 설정 taker 수수료(양측) + 호가 스냅샷 추정 슬리피지(없으면 null 로 두고 비용 미반영 표시), 선물은 펀딩비.
 *  - 데이터가 없으면 null(0 으로 채우지 않는다).
 *  - 중복 진입 금지(동일 레인·시장·종목에 열린 포지션/대기 진입이 있으면 신호는 SKIPPED 로 기록).
 *  - 상태는 state.json(원자적 저장)에 남겨 재시작 후에도 이어서 처리한다(멱등).
 *  - 실주문·주문 API 호출 없음(executionAuthority=NONE).
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  CRYPTO_MARKET_CONFIG, CRYPTO_TF_MS, type CryptoMarket, type CryptoTimeframe,
} from './crypto-config';
import {
  appendJsonlLine, closedCandles, cryptoDerivativesPath, readCryptoCandles, readCryptoFlows,
  readCryptoOrderbooks, readJsonFile, readJsonlRecords, writeJsonAtomic,
  type CryptoCandle, type CryptoDerivativesSnapshot, type CryptoFlowBar, type CryptoOrderbookFile,
} from './crypto-data';
import { atrValues, ema, rsiValues } from './crypto-indicators';
import { fundingBoundaryTimes, readClosedTrades } from './crypto-paper';
import { readCryptoSignals } from './crypto-scan';

export type PaperLaneId = 'A' | 'B' | 'C';
export const PAPER_LANES_SCHEMA_VERSION = 'cu-paper-lanes-v1';
export const PAPER_LANE_PARAMS_VERSION = 'PL-2026-12-27';
export const PAPER_LANE_IDS: readonly PaperLaneId[] = ['A', 'B', 'C'];
export const PAPER_LANE_LABELS: Record<PaperLaneId, string> = {
  A: 'A · 기존 TYPE A (바닥 반전, 조건 고정)',
  B: 'B · 돌파 (1H 고점 돌파 + 코인·BTC 4H EMA50)',
  C: 'C · 바닥반전 (4H 신저가·RSI14<30·거래량 2배 후 양봉)',
};
export const PAPER_LANE_SAMPLE_MIN_SIGNALS = 200;
export const PAPER_LANE_SAMPLE_MIN_ENTRY_DAYS = 60;
export const PAPER_LANE_VERIFICATION_NOTE = '검증 전';

/** 값 고정(파라미터 최적화 금지). 변경 시 PAPER_LANE_PARAMS_VERSION 을 올린다. */
export const PAPER_LANE_PARAMS = {
  B: {
    timeframe: '60m' as CryptoTimeframe,
    breakoutLookback: 20,
    volumeMultiple: 3,
    htfTimeframe: '4H' as CryptoTimeframe,
    emaPeriod: 50,
    atrPeriod: 14,
    atrStopMult: 4,
  },
  C: {
    timeframe: '4H' as CryptoTimeframe,
    setupWindow: 6,
    newLowLookback: 120,
    rsiPeriod: 14,
    rsiBelow: 30,
    volumeLookback: 20,
    volumeMultiple: 2,
    atrPeriod: 14,
    stopAtrMult: 0.5,
    targetR: 3,
    maxHoldBars: 30,
  },
} as const;

export interface LaneBtcTrend {
  close: number;
  ema50: number;
  rising: boolean;
  above: boolean;
}

export interface LaneOrderbookSummary {
  best_bid: number | null;
  best_ask: number | null;
  spread_bps: number | null;
  est_buy_slippage_bps: number | null;
  est_sell_slippage_bps: number | null;
  snapshot_at: number | null;
}

export interface LaneSignalRecord {
  signal_id: string;
  strategy: PaperLaneId;
  strategy_version: string;
  market: CryptoMarket;
  symbol: string;
  timeframe: CryptoTimeframe;
  signal_bar_time: number;
  signal_time: string;
  entry_time: string | null;
  entry_price: number | null;
  stop_price: number | null;
  target_price: number | null;
  exit_time: string | null;
  exit_price: number | null;
  exit_reason: string | null;
  volume_multiple: number | null;
  btc_trend: LaneBtcTrend | null;
  funding_rate: number | null;
  buy_fill_volume: number | null;
  sell_fill_volume: number | null;
  orderbook: LaneOrderbookSummary | null;
  result_r: number | null;
  status: 'SIGNAL' | 'ENTERED' | 'CLOSED' | 'SKIPPED';
  skip_reason: string | null;
  data_missing: string[];
  execution_authority: 'NONE';
  source: 'LANE_ENGINE' | 'TYPE_A_LEDGER';
}

export interface LanePendingEntry {
  signal_id: string;
  strategy: PaperLaneId;
  market: CryptoMarket;
  symbol: string;
  entry_bar_time: number;
  stop_price: number; // 레인 B: 4ATR(진입가 기준으로 진입 시 재계산), 레인 C: 확정 손절가
  target_price: number | null;
  atr: number;
  fee_rate: number;
  slippage_bps_entry: number | null;
  slippage_bps_exit: number | null;
}

export interface LaneOpenPosition {
  signal_id: string;
  strategy: PaperLaneId;
  market: CryptoMarket;
  symbol: string;
  entry_bar_time: number;
  entry_price: number; // 슬리피지 반영 체결가
  raw_entry_price: number;
  stop_price: number;
  initial_stop: number;
  target_price: number | null;
  atr: number;
  highest_high: number;
  highest_high_bar_time: number;
  bars_held: number;
  fee_rate: number;
  slippage_bps_entry: number | null;
  slippage_bps_exit: number | null;
  costs_complete: boolean;
  last_bar_time: number;
}

export interface LaneClosedTrade {
  trade_id: string;
  signal_id: string;
  strategy: PaperLaneId;
  market: CryptoMarket;
  symbol: string;
  entry_time: number;
  exit_time: number;
  entry_price: number;
  exit_price: number;
  stop_price: number;
  target_price: number | null;
  exit_reason: string;
  bars_held: number;
  risk_per_unit: number;
  gross_pnl_per_unit: number;
  fee_cost_per_unit: number;
  funding_cost_per_unit: number;
  net_pnl_per_unit: number;
  result_r: number;
  costs_complete: boolean;
  data_missing: string[];
  execution_authority: 'NONE';
}

interface LaneEngineState {
  last_processed_bar: Record<string, number>;
  pending: LanePendingEntry[];
  positions: LaneOpenPosition[];
}

export interface LaneLedgerState {
  schema_version: string;
  params_version: string;
  updated_at: string;
  engine: { B: LaneEngineState; C: LaneEngineState };
  signals: LaneSignalRecord[];
  trades: LaneClosedTrade[];
  ingested_type_a_signal_ids: string[];
  execution_authority: 'NONE';
}

export interface LaneAdvanceResult {
  processedBars: number;
  signalsCreated: number;
  entries: number;
  exits: number;
  skippedSignals: number;
  openPositions: number;
  typeASignalsIngested: number;
}

function round(v: number, d = 8): number { const f = 10 ** d; return Math.round(v * f) / f; }
function avg(values: readonly number[]): number | null {
  if (!values.length) return null;
  return values.reduce((s, v) => s + v, 0) / values.length;
}
function iso(ms: number): string { return new Date(ms).toISOString(); }
function kstDate(ms: number): string {
  return new Date(ms + 9 * 3600_000).toISOString().slice(0, 10);
}
function kstIso(ms: number): string {
  return new Date(ms + 9 * 3600_000).toISOString().replace('Z', '+09:00');
}

export function laneDir(stateDir: string): string { return path.join(stateDir, 'paper', 'lanes'); }
export function laneStatePath(stateDir: string): string { return path.join(laneDir(stateDir), 'state.json'); }
export function laneSignalsPath(stateDir: string): string { return path.join(laneDir(stateDir), 'signals.jsonl'); }
export function laneTradesPath(stateDir: string): string { return path.join(laneDir(stateDir), 'trades.jsonl'); }
export function laneJournalPath(stateDir: string): string { return path.join(laneDir(stateDir), 'journal.jsonl'); }

function emptyEngine(): LaneEngineState {
  return { last_processed_bar: {}, pending: [], positions: [] };
}

export function emptyLaneLedger(nowMs: number): LaneLedgerState {
  return {
    schema_version: PAPER_LANES_SCHEMA_VERSION,
    params_version: PAPER_LANE_PARAMS_VERSION,
    updated_at: iso(nowMs),
    engine: { B: emptyEngine(), C: emptyEngine() },
    signals: [],
    trades: [],
    ingested_type_a_signal_ids: [],
    execution_authority: 'NONE',
  };
}

export async function readLaneLedger(stateDir: string): Promise<LaneLedgerState | null> {
  const state = await readJsonFile<LaneLedgerState>(laneStatePath(stateDir));
  if (!state) return null;
  const base = emptyLaneLedger(0);
  return {
    ...base, ...state,
    engine: {
      B: { ...emptyEngine(), ...(state.engine?.B ?? {}) },
      C: { ...emptyEngine(), ...(state.engine?.C ?? {}) },
    },
    signals: state.signals ?? [],
    trades: state.trades ?? [],
    ingested_type_a_signal_ids: state.ingested_type_a_signal_ids ?? [],
  };
}

/** 확정봉만 남긴다(미확정·미래 봉 차단). */
function closedRows(rows: readonly CryptoCandle[], timeframe: CryptoTimeframe, asOfMs: number): CryptoCandle[] {
  return closedCandles(rows, timeframe, asOfMs);
}

function buildTrendSeries(rows: readonly CryptoCandle[], period = 50): Array<LaneBtcTrend | null> {
  const emaSeries = ema(rows.map((r) => r.close), period);
  return rows.map((row, i) => {
    const cur = emaSeries[i];
    const prev = i > 0 ? emaSeries[i - 1] : null;
    if (typeof cur !== 'number' || typeof prev !== 'number') return null;
    return { close: row.close, ema50: cur, rising: cur > prev, above: row.close > cur };
  });
}

function trendAsOf(rows: readonly CryptoCandle[], trends: ReadonlyArray<LaneBtcTrend | null>, asOfMs: number, tf: CryptoTimeframe): LaneBtcTrend | null {
  const tfMs = CRYPTO_TF_MS[tf];
  let found: LaneBtcTrend | null = null;
  for (let i = 0; i < rows.length; i += 1) {
    if (rows[i].time + tfMs <= asOfMs) found = trends[i]; else break;
  }
  return found;
}

interface AuxContext {
  dataRoot: string;
  orderbook: CryptoOrderbookFile | null;
  flowCache: Map<string, CryptoFlowBar[]>;
  derivCache: Map<string, CryptoDerivativesSnapshot[]>;
  btcTrend: Map<CryptoMarket, { rows: CryptoCandle[]; trends: Array<LaneBtcTrend | null> }>;
}

async function buildAuxContext(dataRoot: string, nowMs: number): Promise<AuxContext> {
  const orderbook = await readCryptoOrderbooks(dataRoot);
  const btcTrend = new Map<CryptoMarket, { rows: CryptoCandle[]; trends: Array<LaneBtcTrend | null> }>();
  for (const [market, symbol] of [['SPOT', 'KRW-BTC'], ['FUTURES', 'BTCUSDT']] as const) {
    const rows = closedRows(await readCryptoCandles(dataRoot, market, symbol, '4H'), '4H', nowMs);
    btcTrend.set(market, { rows, trends: buildTrendSeries(rows, PAPER_LANE_PARAMS.B.emaPeriod) });
  }
  return { dataRoot, orderbook, flowCache: new Map(), derivCache: new Map(), btcTrend };
}

async function flowsFor(ctx: AuxContext, market: CryptoMarket, symbol: string): Promise<CryptoFlowBar[]> {
  const key = `${market}:${symbol}`;
  const cached = ctx.flowCache.get(key);
  if (cached) return cached;
  const flows = await readCryptoFlows(ctx.dataRoot, market, symbol);
  ctx.flowCache.set(key, flows);
  return flows;
}

async function derivativesFor(ctx: AuxContext, market: CryptoMarket, symbol: string): Promise<CryptoDerivativesSnapshot[]> {
  if (market !== 'FUTURES') return [];
  const key = `${market}:${symbol}`;
  const cached = ctx.derivCache.get(key);
  if (cached) return cached;
  const { records } = await readJsonlRecords<CryptoDerivativesSnapshot>(cryptoDerivativesPath(ctx.dataRoot, market, symbol));
  const sorted = records.filter((r) => Number.isFinite(r?.at)).sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
  ctx.derivCache.set(key, sorted);
  return sorted;
}

function orderbookFor(ctx: AuxContext, market: CryptoMarket, symbol: string): LaneOrderbookSummary | null {
  const entry = ctx.orderbook?.entries?.[market]?.[symbol];
  if (!entry) return null;
  return {
    best_bid: typeof entry.bestBid === 'number' ? entry.bestBid : null,
    best_ask: typeof entry.bestAsk === 'number' ? entry.bestAsk : null,
    spread_bps: typeof entry.spreadBps === 'number' ? entry.spreadBps : null,
    est_buy_slippage_bps: typeof entry.estBuySlippageBps === 'number' ? entry.estBuySlippageBps : null,
    est_sell_slippage_bps: typeof entry.estSellSlippageBps === 'number' ? entry.estSellSlippageBps : null,
    snapshot_at: Number.isFinite(entry.at) ? entry.at : null,
  };
}

async function collectAuxFields(
  ctx: AuxContext, market: CryptoMarket, symbol: string, timeframe: CryptoTimeframe,
  bar: CryptoCandle, volumeMultiple: number | null, signalAsOfMs: number,
): Promise<Pick<LaneSignalRecord, 'volume_multiple' | 'btc_trend' | 'funding_rate' | 'buy_fill_volume' | 'sell_fill_volume' | 'orderbook' | 'data_missing'>> {
  const dataMissing: string[] = [];
  const btc = ctx.btcTrend.get(market);
  const btcTrend = btc ? trendAsOf(btc.rows, btc.trends, signalAsOfMs, '4H') : null;
  if (btcTrend === null) dataMissing.push('btc_trend');

  // 펀딩비: 선물만 존재. 신호 시점까지 공개된 스냅샷(at <= 신호 확정 시각)만 사용한다.
  let fundingRate: number | null = null;
  if (market === 'FUTURES') {
    const records = await derivativesFor(ctx, market, symbol);
    const asOf = records.filter((r) => (r.at ?? 0) <= signalAsOfMs && typeof r.fundingRate === 'number');
    const last = asOf[asOf.length - 1];
    fundingRate = last && typeof last.fundingRate === 'number' ? last.fundingRate : null;
  }

  // 매수·매도 체결량: 신호 봉 구간의 FULL coverage flow 봉만 합산한다. 없으면 null.
  let buyFill: number | null = null;
  let sellFill: number | null = null;
  {
    const flows = await flowsFor(ctx, market, symbol);
    const tfMs = CRYPTO_TF_MS[timeframe];
    const inWindow = flows.filter((f) => f.coverage === 'FULL' && f.barTime >= bar.time && f.barTime < bar.time + tfMs);
    if (inWindow.length > 0) {
      buyFill = round(inWindow.reduce((s, f) => s + f.buyVolume, 0), 8);
      sellFill = round(inWindow.reduce((s, f) => s + f.sellVolume, 0), 8);
    } else {
      dataMissing.push('buy_sell_fill_volume');
    }
  }

  // 호가: 기록 시점에 확보된 최신 스냅샷(없으면 null). 스냅샷 시각을 함께 남긴다.
  const orderbook = orderbookFor(ctx, market, symbol);
  if (orderbook === null) dataMissing.push('orderbook');
  if (volumeMultiple === null) dataMissing.push('volume_multiple');

  return {
    volume_multiple: volumeMultiple === null ? null : round(volumeMultiple, 4),
    btc_trend: btcTrend === null ? null : {
      close: round(btcTrend.close, 6), ema50: round(btcTrend.ema50, 6),
      rising: btcTrend.rising, above: btcTrend.above,
    },
    funding_rate: fundingRate,
    buy_fill_volume: buyFill,
    sell_fill_volume: sellFill,
    orderbook,
    data_missing: dataMissing,
  };
}

function updateSignal(ledger: LaneLedgerState, signalId: string, patch: Partial<LaneSignalRecord>): LaneSignalRecord | null {
  const idx = ledger.signals.findIndex((s) => s.signal_id === signalId);
  if (idx < 0) return null;
  const next = { ...ledger.signals[idx], ...patch };
  ledger.signals[idx] = next;
  return next;
}

function hasOpenOrPending(engine: LaneEngineState, market: CryptoMarket, symbol: string): boolean {
  return engine.positions.some((p) => p.market === market && p.symbol === symbol)
    || engine.pending.some((p) => p.market === market && p.symbol === symbol);
}

async function closePosition(input: {
  ledger: LaneLedgerState; engine: LaneEngineState; position: LaneOpenPosition;
  rawExitPrice: number; exitBar: CryptoCandle; exitReason: string; stateDir: string;
  ctx: AuxContext; nowMs: number;
}): Promise<LaneClosedTrade> {
  const { ledger, engine, position, exitBar, exitReason, stateDir, ctx } = input;
  const market = position.market;
  const feeRate = position.fee_rate;
  const slipExit = position.slippage_bps_exit;
  const exitPrice = slipExit === null ? input.rawExitPrice : input.rawExitPrice * (1 - slipExit / 10_000);
  const dataMissing: string[] = [];
  let costsComplete = position.costs_complete;

  // 선물 펀딩비: 보유 구간의 8시간 경계마다 최신 공개 펀딩비율을 적용한다(기존 paper 엔진과 동일 규칙).
  let fundingCostPerUnit = 0;
  const tf = PAPER_LANE_PARAMS[position.strategy === 'B' ? 'B' : 'C'].timeframe;
  const exitTime = input.exitReason === 'TIME_STOP' ? exitBar.time + CRYPTO_TF_MS[tf] : exitBar.time;
  if (market === 'FUTURES') {
    const boundaries = fundingBoundaryTimes(position.entry_bar_time + 1, exitTime, 8);
    if (boundaries.length > 0) {
      const records = await derivativesFor(ctx, market, position.symbol);
      const rateRecord = records[records.length - 1];
      const rate = rateRecord && typeof rateRecord.fundingRate === 'number' ? rateRecord.fundingRate : null;
      if (rate === null) {
        dataMissing.push('funding_rate');
        costsComplete = false;
      } else {
        fundingCostPerUnit = rate * position.entry_price * boundaries.length;
      }
    }
  }

  const gross = exitPrice - position.entry_price;
  const feeCost = (position.entry_price + exitPrice) * feeRate;
  const net = gross - feeCost - fundingCostPerUnit;
  const risk = position.entry_price - position.initial_stop;
  const resultR = risk > 0 ? net / risk : 0;

  const trade: LaneClosedTrade = {
    trade_id: `pl-trade:${position.signal_id}`,
    signal_id: position.signal_id,
    strategy: position.strategy,
    market,
    symbol: position.symbol,
    entry_time: position.entry_bar_time,
    exit_time: exitTime,
    entry_price: round(position.entry_price, 8),
    exit_price: round(exitPrice, 8),
    stop_price: round(position.stop_price, 8),
    target_price: position.target_price === null ? null : round(position.target_price, 8),
    exit_reason: exitReason,
    bars_held: position.bars_held,
    risk_per_unit: round(risk, 8),
    gross_pnl_per_unit: round(gross, 8),
    fee_cost_per_unit: round(feeCost, 8),
    funding_cost_per_unit: round(fundingCostPerUnit, 8),
    net_pnl_per_unit: round(net, 8),
    result_r: round(resultR, 6),
    costs_complete: costsComplete,
    data_missing: dataMissing,
    execution_authority: 'NONE',
  };

  ledger.trades.push(trade);
  await appendJsonlLine(laneTradesPath(stateDir), trade);

  const updated = updateSignal(ledger, position.signal_id, {
    status: 'CLOSED', entry_time: iso(position.entry_bar_time), entry_price: round(position.entry_price, 8),
    stop_price: round(position.initial_stop, 8), target_price: position.target_price === null ? null : round(position.target_price, 8),
    exit_time: iso(exitTime), exit_price: round(exitPrice, 8), exit_reason: exitReason,
    result_r: trade.result_r,
    data_missing: Array.from(new Set([...(ledger.signals.find((s) => s.signal_id === position.signal_id)?.data_missing ?? []), ...dataMissing])),
  });
  if (updated) await appendJsonlLine(laneSignalsPath(stateDir), updated);

  await appendJsonlLine(laneJournalPath(stateDir), {
    kind: 'LANE_EXIT', at: iso(input.nowMs), strategy: position.strategy, market, symbol: position.symbol,
    signal_id: position.signal_id, exit_reason: exitReason, result_r: trade.result_r,
  });
  engine.positions = engine.positions.filter((p) => p.signal_id !== position.signal_id);
  return trade;
}

function evaluateBar(input: {
  ledger: LaneLedgerState; engine: LaneEngineState; position: LaneOpenPosition; bar: CryptoCandle;
  stateDir: string; ctx: AuxContext; nowMs: number;
}): Promise<LaneClosedTrade | null> | null {
  const { ledger, engine, position, bar, stateDir, ctx, nowMs } = input;
  if (bar.time <= position.last_bar_time && position.bars_held > 0) return null;
  if (position.bars_held === 0) position.bars_held = 1; else position.bars_held += 1;

  if (position.strategy === 'B') {
    // 트레일링: 직전까지의 최고가 − 4×ATR. 이번 봉 시작 시점에는 이전 봉까지의 트레일만 유효하다.
    const stop = position.stop_price;
    if (bar.open <= stop) return closePosition({ ledger, engine, position, rawExitPrice: bar.open, exitBar: bar, exitReason: 'STOP_GAP', stateDir, ctx, nowMs });
    if (bar.low <= stop) {
      return closePosition({
        ledger, engine, position, rawExitPrice: stop, exitBar: bar,
        exitReason: stop > position.initial_stop ? 'TRAILING_STOP' : 'STOP_LOSS', stateDir, ctx, nowMs,
      });
    }
    if (bar.high > position.highest_high) {
      position.highest_high = bar.high;
      position.highest_high_bar_time = bar.time;
      const trail = position.highest_high - PAPER_LANE_PARAMS.B.atrStopMult * position.atr;
      position.stop_price = Math.max(position.stop_price, trail);
    }
    position.last_bar_time = bar.time;
    return null;
  }

  // 레인 C: 손절·목표 동시 도달 시 손절 우선. 갭은 시가 체결.
  const stop = position.stop_price;
  const target = position.target_price;
  if (bar.open <= stop) return closePosition({ ledger, engine, position, rawExitPrice: bar.open, exitBar: bar, exitReason: 'STOP_GAP', stateDir, ctx, nowMs });
  if (bar.low <= stop) return closePosition({ ledger, engine, position, rawExitPrice: stop, exitBar: bar, exitReason: 'STOP_LOSS', stateDir, ctx, nowMs });
  if (target !== null) {
    if (bar.open >= target) return closePosition({ ledger, engine, position, rawExitPrice: bar.open, exitBar: bar, exitReason: 'TARGET_GAP', stateDir, ctx, nowMs });
    if (bar.high >= target) return closePosition({ ledger, engine, position, rawExitPrice: target, exitBar: bar, exitReason: 'TAKE_PROFIT', stateDir, ctx, nowMs });
  }
  position.last_bar_time = bar.time;
  if (position.bars_held >= PAPER_LANE_PARAMS.C.maxHoldBars) {
    return closePosition({ ledger, engine, position, rawExitPrice: bar.close, exitBar: bar, exitReason: 'TIME_STOP', stateDir, ctx, nowMs });
  }
  return null;
}

async function listSymbols(dataRoot: string, market: CryptoMarket, timeframe: CryptoTimeframe): Promise<string[]> {
  const dir = path.join(dataRoot, 'candles', market);
  let names: string[];
  try { names = await fsp.readdir(dir); } catch { return []; }
  const suffix = `_${timeframe}.json`;
  return names.filter((n) => n.endsWith(suffix)).map((n) => n.slice(0, -suffix.length)).sort();
}

interface LaneTickContext {
  ledger: LaneLedgerState;
  ctx: AuxContext;
  stateDir: string;
  nowMs: number;
  result: LaneAdvanceResult;
}

async function processLaneSymbol(input: {
  tick: LaneTickContext; strategy: 'B' | 'C'; market: CryptoMarket; symbol: string;
}): Promise<void> {
  const { tick, strategy, market, symbol } = input;
  const { ledger, ctx, stateDir, nowMs, result } = tick;
  const params = PAPER_LANE_PARAMS[strategy];
  const tf = params.timeframe;
  const tfMs = CRYPTO_TF_MS[tf];
  const engine = ledger.engine[strategy];
  const key = `${market}:${symbol}`;
  const rows = closedRows(await readCryptoCandles(ctx.dataRoot, market, symbol, tf), tf, nowMs);
  if (rows.length < 2) return;

  const minRequired = strategy === 'B'
    ? Math.max(PAPER_LANE_PARAMS.B.breakoutLookback, PAPER_LANE_PARAMS.B.atrPeriod) + 1
    : PAPER_LANE_PARAMS.C.newLowLookback + PAPER_LANE_PARAMS.C.setupWindow + 2;
  if (rows.length < minRequired) return;

  const atrSeries = atrValues(rows, strategy === 'B' ? PAPER_LANE_PARAMS.B.atrPeriod : PAPER_LANE_PARAMS.C.atrPeriod);
  const closes = rows.map((r) => r.close);
  const rsi = strategy === 'C' ? rsiValues(closes, PAPER_LANE_PARAMS.C.rsiPeriod) : [];
  const htfRows = strategy === 'B'
    ? closedRows(await readCryptoCandles(ctx.dataRoot, market, symbol, PAPER_LANE_PARAMS.B.htfTimeframe), PAPER_LANE_PARAMS.B.htfTimeframe, nowMs)
    : [];
  const htfTrends = strategy === 'B' ? buildTrendSeries(htfRows, PAPER_LANE_PARAMS.B.emaPeriod) : [];

  const lastProcessed = engine.last_processed_bar[key] ?? -Infinity;

  for (let j = 0; j < rows.length; j += 1) {
    const bar = rows[j];
    if (bar.time <= lastProcessed) continue;
    // 마지막 봉(진행 중)은 제외된다: closedRows 로 이미 확정봉만 존재한다.
    result.processedBars += 1;

    // 1) 이 봉 시가 진입 대기 처리
    const duePending = engine.pending.filter((p) => p.market === market && p.symbol === symbol && p.entry_bar_time === bar.time);
    if (duePending.length > 0) {
      engine.pending = engine.pending.filter((p) => !duePending.includes(p));
      for (const pending of duePending) {
        if (engine.positions.some((p) => p.market === market && p.symbol === symbol)) {
          const skipped = updateSignal(ledger, pending.signal_id, { status: 'SKIPPED', skip_reason: 'DUPLICATE_OPEN_POSITION' });
          if (skipped) await appendJsonlLine(laneSignalsPath(stateDir), skipped);
          result.skippedSignals += 1;
          continue;
        }
        const rawEntry = bar.open;
        const entryPrice = pending.slippage_bps_entry === null
          ? rawEntry
          : rawEntry * (1 + pending.slippage_bps_entry / 10_000);
        const initialStop = strategy === 'B'
          ? entryPrice - PAPER_LANE_PARAMS.B.atrStopMult * pending.atr
          : pending.stop_price;
        const risk = entryPrice - initialStop;
        if (!(risk > 0) || !(initialStop > 0)) {
          const skipped = updateSignal(ledger, pending.signal_id, { status: 'SKIPPED', skip_reason: 'INVALID_RISK_DISTANCE' });
          if (skipped) await appendJsonlLine(laneSignalsPath(stateDir), skipped);
          result.skippedSignals += 1;
          continue;
        }
        const target = strategy === 'B' ? null : entryPrice + PAPER_LANE_PARAMS.C.targetR * risk;
        const position: LaneOpenPosition = {
          signal_id: pending.signal_id, strategy, market, symbol,
          entry_bar_time: bar.time, entry_price: entryPrice, raw_entry_price: rawEntry,
          stop_price: initialStop, initial_stop: initialStop, target_price: target,
          atr: pending.atr, highest_high: rawEntry, highest_high_bar_time: bar.time,
          bars_held: 0, fee_rate: pending.fee_rate,
          slippage_bps_entry: pending.slippage_bps_entry, slippage_bps_exit: pending.slippage_bps_exit,
          costs_complete: pending.slippage_bps_entry !== null && pending.slippage_bps_exit !== null,
          last_bar_time: bar.time - 1,
        };
        engine.positions.push(position);
        result.entries += 1;
        const entered = updateSignal(ledger, pending.signal_id, {
          status: 'ENTERED', entry_time: iso(bar.time), entry_price: round(entryPrice, 8),
          stop_price: round(initialStop, 8), target_price: target === null ? null : round(target, 8),
        });
        if (entered) await appendJsonlLine(laneSignalsPath(stateDir), entered);
        // 진입 봉 자체에서도 손절·목표를 평가한다.
        const closedOnEntry = evaluateBar({ ledger, engine, position, bar, stateDir, ctx, nowMs });
        if (closedOnEntry) {
          const trade = await closedOnEntry;
          if (trade) result.exits += 1;
          continue;
        }
      }
    }

    // 2) 이 봉에서 보유 포지션 평가(같은 봉에서 새로 진입한 포지션은 위에서 이미 평가됨)
    const openForSymbol = engine.positions.filter((p) => p.market === market && p.symbol === symbol && p.last_bar_time !== bar.time - 1);
    for (const position of openForSymbol) {
      if (position.last_bar_time === bar.time) continue;
      const maybeClosed = evaluateBar({ ledger, engine, position, bar, stateDir, ctx, nowMs });
      if (maybeClosed) {
        const trade = await maybeClosed;
        if (trade) result.exits += 1;
      }
    }

    // 3) 신호 판정(이 봉 종가 기준, 확정봉만 사용)
    if (strategy === 'B') {
      const lookback = PAPER_LANE_PARAMS.B.breakoutLookback;
      if (j < lookback) { engine.last_processed_bar[key] = bar.time; continue; }
      if (j < PAPER_LANE_PARAMS.B.atrPeriod) { engine.last_processed_bar[key] = bar.time; continue; }
      const atr = atrSeries[j];
      if (typeof atr !== 'number' || !(atr > 0)) { engine.last_processed_bar[key] = bar.time; continue; }
      const priorHighs = rows.slice(j - lookback, j).map((r) => r.high);
      const priorVols = rows.slice(j - lookback, j).map((r) => r.volume);
      const priorHigh = Math.max(...priorHighs);
      const volAvg = avg(priorVols);
      const brokeOut = bar.close > priorHigh;
      const volumeOk = volAvg !== null && volAvg > 0 && bar.volume >= PAPER_LANE_PARAMS.B.volumeMultiple * volAvg;
      if (!brokeOut || !volumeOk) { engine.last_processed_bar[key] = bar.time; continue; }
      const signalAsOf = bar.time + tfMs;
      const coinTrend = trendAsOf(htfRows, htfTrends, signalAsOf, PAPER_LANE_PARAMS.B.htfTimeframe);
      const btcSeries = ctx.btcTrend.get(market);
      const btcTrend = btcSeries ? trendAsOf(btcSeries.rows, btcSeries.trends, signalAsOf, PAPER_LANE_PARAMS.B.htfTimeframe) : null;
      const trendOk = coinTrend !== null && coinTrend.above && coinTrend.rising
        && btcTrend !== null && btcTrend.above && btcTrend.rising;
      if (!trendOk) { engine.last_processed_bar[key] = bar.time; continue; }

      const signalId = `PL:B:${market}:${symbol}:${bar.time}`;
      const volumeMultiple = volAvg && volAvg > 0 ? bar.volume / volAvg : null;
      const aux = await collectAuxFields(ctx, market, symbol, tf, bar, volumeMultiple, signalAsOf);
      const duplicate = hasOpenOrPending(engine, market, symbol);
      const signal: LaneSignalRecord = {
        signal_id: signalId, strategy: 'B', strategy_version: `${PAPER_LANE_PARAMS_VERSION}-B`,
        market, symbol, timeframe: tf, signal_bar_time: bar.time, signal_time: kstIso(signalAsOf),
        entry_time: null, entry_price: null, stop_price: null, target_price: null,
        exit_time: null, exit_price: null, exit_reason: null,
        ...aux,
        result_r: null, status: duplicate ? 'SKIPPED' : 'SIGNAL',
        skip_reason: duplicate ? 'DUPLICATE_OPEN_POSITION_OR_PENDING' : null,
        execution_authority: 'NONE', source: 'LANE_ENGINE',
      };
      ledger.signals.push(signal);
      await appendJsonlLine(laneSignalsPath(stateDir), signal);
      result.signalsCreated += 1;
      if (duplicate) {
        result.skippedSignals += 1;
      } else {
        const ob = orderbookFor(ctx, market, symbol);
        engine.pending.push({
          signal_id: signalId, strategy: 'B', market, symbol, entry_bar_time: bar.time + tfMs,
          stop_price: 0, target_price: null, atr, fee_rate: CRYPTO_MARKET_CONFIG[market].takerFeeRate,
          slippage_bps_entry: ob?.est_buy_slippage_bps ?? null,
          slippage_bps_exit: ob?.est_sell_slippage_bps ?? null,
        });
      }
    } else {
      const C = PAPER_LANE_PARAMS.C;
      if (j < C.newLowLookback || j < C.volumeLookback || rsi[j] === null) {
        engine.last_processed_bar[key] = bar.time; continue;
      }
      const triggerOk = bar.close > bar.open && bar.close > rows[j - 1].high;
      if (!triggerOk) { engine.last_processed_bar[key] = bar.time; continue; }

      let sawNewLow = false;
      let sawRsi = false;
      let sawVolume = false;
      for (let t = j - C.setupWindow; t <= j - 1; t += 1) {
        if (t < C.newLowLookback || t < C.volumeLookback || t < 0) continue;
        const priorLow = Math.min(...rows.slice(t - C.newLowLookback, t).map((r) => r.low));
        if (rows[t].low <= priorLow) sawNewLow = true;
        const rsiT = rsi[t];
        if (rsiT !== null && rsiT < C.rsiBelow) sawRsi = true;
        const vAvg = avg(rows.slice(t - C.volumeLookback, t).map((r) => r.volume));
        if (vAvg !== null && vAvg > 0 && rows[t].volume >= C.volumeMultiple * vAvg) sawVolume = true;
      }
      if (!(sawNewLow && sawRsi && sawVolume)) { engine.last_processed_bar[key] = bar.time; continue; }
      const atr = atrSeries[j];
      if (typeof atr !== 'number' || !(atr > 0)) { engine.last_processed_bar[key] = bar.time; continue; }
      const sixLow = Math.min(...rows.slice(j - 5, j + 1).map((r) => r.low));
      const stopPrice = sixLow - C.stopAtrMult * atr;
      const signalAsOf = bar.time + tfMs;
      const vAvgTrigger = avg(rows.slice(j - C.volumeLookback, j).map((r) => r.volume));
      const volumeMultiple = vAvgTrigger && vAvgTrigger > 0 ? bar.volume / vAvgTrigger : null;
      const aux = await collectAuxFields(ctx, market, symbol, tf, bar, volumeMultiple, signalAsOf);
      const signalId = `PL:C:${market}:${symbol}:${bar.time}`;
      const duplicate = hasOpenOrPending(engine, market, symbol);
      const signal: LaneSignalRecord = {
        signal_id: signalId, strategy: 'C', strategy_version: `${PAPER_LANE_PARAMS_VERSION}-C`,
        market, symbol, timeframe: tf, signal_bar_time: bar.time, signal_time: kstIso(signalAsOf),
        entry_time: null, entry_price: null, stop_price: round(stopPrice, 8), target_price: null,
        exit_time: null, exit_price: null, exit_reason: null,
        ...aux,
        result_r: null, status: duplicate ? 'SKIPPED' : 'SIGNAL',
        skip_reason: duplicate ? 'DUPLICATE_OPEN_POSITION_OR_PENDING' : null,
        execution_authority: 'NONE', source: 'LANE_ENGINE',
      };
      ledger.signals.push(signal);
      await appendJsonlLine(laneSignalsPath(stateDir), signal);
      result.signalsCreated += 1;
      if (duplicate) {
        result.skippedSignals += 1;
      } else {
        const ob = orderbookFor(ctx, market, symbol);
        engine.pending.push({
          signal_id: signalId, strategy: 'C', market, symbol, entry_bar_time: bar.time + tfMs,
          stop_price: stopPrice, target_price: null, atr, fee_rate: CRYPTO_MARKET_CONFIG[market].takerFeeRate,
          slippage_bps_entry: ob?.est_buy_slippage_bps ?? null,
          slippage_bps_exit: ob?.est_sell_slippage_bps ?? null,
        });
      }
    }
    engine.last_processed_bar[key] = bar.time;
  }
}

/** 레인 A: 기존 TYPE A 신호 원장·모의 청산 내역을 조건 변경 없이 편입한다. */
async function ingestLaneA(tick: LaneTickContext): Promise<void> {
  const { ledger, ctx, stateDir, result } = tick;
  const { records: signalRecords } = await readCryptoSignals(stateDir);
  const { trades: closedTrades } = await readClosedTrades(stateDir);
  const typeATrades = closedTrades.filter((t) => t.strategy_type === 'TYPE_A');
  const ingested = new Set(ledger.ingested_type_a_signal_ids);
  const tradeBySignal = new Map(typeATrades.map((t) => [t.signal_id, t]));

  for (const s of signalRecords) {
    if (s.strategy_type !== 'TYPE_A') continue;
    if (ingested.has(s.signal_id)) continue;
    ingested.add(s.signal_id);
    const trade = tradeBySignal.get(s.signal_id) ?? null;
    const tf: CryptoTimeframe = '15m';
    let volumeMultiple: number | null = null;
    const candles = await readCryptoCandles(ctx.dataRoot, s.market, s.symbol, tf);
    const closed = closedRows(candles, tf, s.bar_close_time);
    const idx = closed.findIndex((c) => c.time === s.bar_time);
    if (idx >= 20) {
      const vAvg = avg(closed.slice(idx - 20, idx).map((c) => c.volume));
      if (vAvg !== null && vAvg > 0) volumeMultiple = closed[idx].volume / vAvg;
    }
    const bar = idx >= 0 ? closed[idx] : null;
    const signalAsOf = s.bar_close_time;
    const aux = bar
      ? await collectAuxFields(ctx, s.market, s.symbol, tf, bar, volumeMultiple, signalAsOf)
      : {
        volume_multiple: null,
        btc_trend: null,
        funding_rate: null,
        buy_fill_volume: null,
        sell_fill_volume: null,
        orderbook: s.data_completeness?.orderbook ? {
          best_bid: null, best_ask: null,
          spread_bps: s.data_completeness.orderbook.spreadBps ?? null,
          est_buy_slippage_bps: s.data_completeness.orderbook.estBuySlippageBps ?? null,
          est_sell_slippage_bps: null,
          snapshot_at: null,
        } : null,
        data_missing: ['signal_bar_candles_missing', 'btc_trend', 'buy_sell_fill_volume'],
      };

    const record: LaneSignalRecord = {
      signal_id: s.signal_id, strategy: 'A', strategy_version: s.strategy_version,
      market: s.market, symbol: s.symbol, timeframe: tf,
      signal_bar_time: s.bar_time, signal_time: s.bar_time_kst ?? iso(signalAsOf),
      entry_time: trade ? iso(trade.entry_time) : null,
      entry_price: trade ? trade.entry_price : null,
      stop_price: s.invalidation_price ?? null,
      target_price: null,
      exit_time: trade ? iso(trade.exit_time) : null,
      exit_price: trade ? trade.exit_price : null,
      exit_reason: trade ? trade.exit_reason : null,
      ...aux,
      result_r: trade && typeof trade.r_multiple === 'number' ? trade.r_multiple : null,
      status: trade ? 'CLOSED' : 'SIGNAL',
      skip_reason: null,
      execution_authority: 'NONE', source: 'TYPE_A_LEDGER',
    };
    ledger.signals.push(record);
    await appendJsonlLine(laneSignalsPath(stateDir), record);
    result.signalsCreated += 1;
    result.typeASignalsIngested += 1;

    if (trade) {
      const already = ledger.trades.some((t) => t.signal_id === s.signal_id);
      if (!already) {
        const resultR = typeof trade.r_multiple === 'number' ? trade.r_multiple : 0;
        const laneTrade: LaneClosedTrade = {
          trade_id: `pl-trade:${s.signal_id}`, signal_id: s.signal_id, strategy: 'A',
          market: trade.market, symbol: trade.symbol,
          entry_time: trade.entry_time, exit_time: trade.exit_time,
          entry_price: trade.entry_price, exit_price: trade.exit_price,
          stop_price: 0, target_price: null, exit_reason: trade.exit_reason,
          bars_held: Math.max(1, Math.round(trade.holding_minutes / 5)),
          risk_per_unit: 0,
          gross_pnl_per_unit: round(trade.gross_pnl / (trade.qty || 1), 8),
          fee_cost_per_unit: round((trade.fee_entry + trade.fee_exit) / (trade.qty || 1), 8),
          funding_cost_per_unit: round(trade.funding / (trade.qty || 1), 8),
          net_pnl_per_unit: round(trade.net_pnl / (trade.qty || 1), 8),
          result_r: resultR,
          costs_complete: true, data_missing: [], execution_authority: 'NONE',
        };
        ledger.trades.push(laneTrade);
        await appendJsonlLine(laneTradesPath(stateDir), laneTrade);
      }
    }
  }
  ledger.ingested_type_a_signal_ids = [...ingested];
}

/** 모의매매 레인 전진 처리(멱등). 확정봉만 처리하고 상태를 원자적으로 저장한다. */
export async function advancePaperLanes(options: {
  stateDir: string; dataRoot: string; nowMs: number; markets?: readonly CryptoMarket[];
}): Promise<LaneAdvanceResult> {
  const { stateDir, dataRoot, nowMs } = options;
  const markets = options.markets ?? (['SPOT', 'FUTURES'] as const);
  const ledger = (await readLaneLedger(stateDir)) ?? emptyLaneLedger(nowMs);
  const ctx = await buildAuxContext(dataRoot, nowMs);
  const result: LaneAdvanceResult = {
    processedBars: 0, signalsCreated: 0, entries: 0, exits: 0, skippedSignals: 0, openPositions: 0, typeASignalsIngested: 0,
  };
  const tick: LaneTickContext = { ledger, ctx, stateDir, nowMs, result };

  for (const market of markets) {
    // 레인 B: 1H 돌파
    const bSymbols = await listSymbols(dataRoot, market, PAPER_LANE_PARAMS.B.timeframe);
    for (const symbol of bSymbols) {
      await processLaneSymbol({ tick, strategy: 'B', market, symbol });
    }
    // 레인 C: 4H 바닥반전
    const cSymbols = await listSymbols(dataRoot, market, PAPER_LANE_PARAMS.C.timeframe);
    for (const symbol of cSymbols) {
      await processLaneSymbol({ tick, strategy: 'C', market, symbol });
    }
  }

  // 레인 A: 기존 TYPE A 원장 편입(조건 변경 없음)
  await ingestLaneA(tick);

  ledger.updated_at = iso(nowMs);
  await writeJsonAtomic(laneStatePath(stateDir), ledger);
  result.openPositions = ledger.engine.B.positions.length + ledger.engine.C.positions.length;
  return result;
}

export interface LaneStatSummary {
  lane: PaperLaneId;
  label: string;
  signal_count: number;
  trade_count: number;
  win_rate: number | null;
  pf: number | null;
  avg_r: number | null;
  entry_day_count: number;
  sample_insufficient: boolean;
  verification_note: string;
  by_date: { date: string; trades: number; avg_r: number | null }[];
}

export interface LaneReport {
  version: string;
  params_version: string;
  verification_note: string;
  thresholds: { min_signals: number; min_entry_days: number };
  lanes: Record<PaperLaneId, LaneStatSummary>;
  updated_at: string | null;
  execution_authority: 'NONE';
}

export function summarizeLanes(ledger: LaneLedgerState | null): LaneReport {
  const emptyLane = (lane: PaperLaneId): LaneStatSummary => ({
    lane, label: PAPER_LANE_LABELS[lane],
    signal_count: 0, trade_count: 0, win_rate: null, pf: null, avg_r: null,
    entry_day_count: 0, sample_insufficient: true,
    verification_note: PAPER_LANE_VERIFICATION_NOTE, by_date: [],
  });
  const lanes: Record<PaperLaneId, LaneStatSummary> = {
    A: emptyLane('A'), B: emptyLane('B'), C: emptyLane('C'),
  };
  if (!ledger) {
    return {
      version: PAPER_LANES_SCHEMA_VERSION, params_version: PAPER_LANE_PARAMS_VERSION,
      verification_note: PAPER_LANE_VERIFICATION_NOTE,
      thresholds: { min_signals: PAPER_LANE_SAMPLE_MIN_SIGNALS, min_entry_days: PAPER_LANE_SAMPLE_MIN_ENTRY_DAYS },
      lanes, updated_at: null, execution_authority: 'NONE',
    };
  }
  for (const lane of PAPER_LANE_IDS) {
    const signals = ledger.signals.filter((s) => s.strategy === lane);
    const trades = ledger.trades.filter((t) => t.strategy === lane);
    const rs = trades.map((t) => t.result_r).filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
    const wins = rs.filter((r) => r > 0);
    const losses = rs.filter((r) => r <= 0);
    const winRate = rs.length > 0 ? wins.length / rs.length : null;
    const pf = wins.length > 0 && losses.length > 0
      ? wins.reduce((s, v) => s + v, 0) / Math.abs(losses.reduce((s, v) => s + v, 0))
      : null;
    const avgR = rs.length > 0 ? rs.reduce((s, v) => s + v, 0) / rs.length : null;
    const byDateMap = new Map<string, number[]>();
    for (const t of trades) {
      const date = kstDate(t.entry_time);
      const list = byDateMap.get(date) ?? [];
      if (typeof t.result_r === 'number') list.push(t.result_r);
      byDateMap.set(date, list);
    }
    const byDate = [...byDateMap.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([date, values]) => ({
      date, trades: values.length,
      avg_r: values.length ? round(values.reduce((s, v) => s + v, 0) / values.length, 4) : null,
    }));
    const entryDays = new Set(trades.map((t) => kstDate(t.entry_time))).size;
    const sampleInsufficient = signals.length < PAPER_LANE_SAMPLE_MIN_SIGNALS
      || entryDays < PAPER_LANE_SAMPLE_MIN_ENTRY_DAYS;
    lanes[lane] = {
      lane, label: PAPER_LANE_LABELS[lane],
      signal_count: signals.length, trade_count: trades.length,
      win_rate: winRate === null ? null : round(winRate, 4),
      pf: pf === null ? null : round(pf, 4),
      avg_r: avgR === null ? null : round(avgR, 4),
      entry_day_count: entryDays,
      sample_insufficient: sampleInsufficient,
      verification_note: PAPER_LANE_VERIFICATION_NOTE,
      by_date: byDate,
    };
  }
  return {
    version: PAPER_LANES_SCHEMA_VERSION, params_version: PAPER_LANE_PARAMS_VERSION,
    verification_note: PAPER_LANE_VERIFICATION_NOTE,
    thresholds: { min_signals: PAPER_LANE_SAMPLE_MIN_SIGNALS, min_entry_days: PAPER_LANE_SAMPLE_MIN_ENTRY_DAYS },
    lanes, updated_at: ledger.updated_at, execution_authority: 'NONE',
  };
}

export async function buildLaneReport(options: { stateDir: string }): Promise<LaneReport> {
  const ledger = await readLaneLedger(options.stateDir);
  return summarizeLanes(ledger);
}
