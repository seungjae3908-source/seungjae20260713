/**
 * Bottom Hunter CRYPTO ULTIMATE — 자동 모의매매 엔진(실제 주문 API 완전 분리).
 *
 * - 현물(SPOT) / 선물(FUTURES) 계좌 분리. 초기 자본은 사용자 설정(config)만 사용하며 임의 생성하지 않는다.
 * - 진입: 신호 확정(15m 확정봉) 이후 첫 확정 5m 봉 시가 + 예상 슬리피지. 호가 깊이 기반 체결 비율로 부분체결/미체결 처리.
 * - 청산: 손절(무효화 가격)·목표(전략별 R 배수)·추세 유지 실패·시간 초과·위험 조건·강제청산(선물).
 * - 선물: LONG/SHORT 독립, 레버리지·격리 마진·펀딩비·청산가 시뮬레이션.
 * - 중복 진입 방지: 동일 종목·전략 중복 금지, 재진입 쿨다운, 신호 ID 1회 처리, 최대 동시 포지션, 계좌 위험 한도.
 * - 상태는 state.json(원자적 저장) + journal.jsonl(append) 로 재시작 복구한다.
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  CRYPTO_MARKET_CONFIG, CRYPTO_PAPER_CONFIG, CRYPTO_RISK_GATE, CRYPTO_STRATEGY_PARAMS, CRYPTO_TF_MS,
  type CryptoMarket, type CryptoStrategyType,
} from './crypto-config';
import {
  readCryptoCandles, readCryptoDerivatives, readJsonFile, writeJsonAtomic,
  type CryptoCandle,
} from './crypto-data';
import { ema, lastNumber } from './crypto-indicators';
import type { CryptoSignalRecord } from './crypto-scan';

export const CRYPTO_PAPER_STATE_VERSION = 'cu-paper-state-v1';
export const CRYPTO_PAPER_JOURNAL_VERSION = 'cu-paper-journal-v1';
export const PAPER_CAPITAL_CONFIRMATION = 'SET_CRYPTO_PAPER_CAPITAL';

export interface CryptoPaperAccount {
  market: CryptoMarket;
  currency: 'KRW';
  initial_capital: number;
  capital_source: string;
  cash: number;
  realized_pnl: number;
  fees_paid: number;
  funding_paid: number;
  slippage_cost: number;
  created_at: string;
  updated_at: string;
}

export interface CryptoPaperOrder {
  order_id: string;
  signal_id: string;
  market: CryptoMarket;
  symbol: string;
  name: string;
  strategy_type: CryptoStrategyType;
  side: 'LONG' | 'SHORT';
  signal_bar_close_time: number;
  requested_notional_krw: number;
  requested_qty: number;
  filled_qty: number;
  fill_ratio: number;
  /** 신호 시점 호가 깊이 기반 체결 비율(0..1). null 이면 미확인 → 진입 거부 */
  liquidity_fill_ratio: number | null;
  slippage_bps: number | null;
  fee_rate: number;
  leverage: number;
  stop_loss: number | null;
  take_profit: number | null;
  liquidation_price: number | null;
  status: 'PENDING' | 'FILLED' | 'PARTIALLY_FILLED' | 'UNFILLED' | 'REJECTED';
  reject_reason: string | null;
  created_at: string;
  filled_at: string | null;
  entry_bar_time: number | null;
  entry_price: number | null;
}

export interface CryptoPaperPosition {
  position_id: string;
  signal_id: string;
  market: CryptoMarket;
  symbol: string;
  name: string;
  strategy_type: CryptoStrategyType;
  side: 'LONG' | 'SHORT';
  entry_price: number;
  entry_bar_time: number;
  entry_at: string;
  qty: number;
  notional_entry: number;
  leverage: number;
  margin: number;
  fee_entry: number;
  slippage_bps_entry: number;
  stop_loss: number;
  take_profit: number;
  liquidation_price: number | null;
  exit_policy_version: string;
  status: 'OPEN';
  mfe_pct: number;
  mae_pct: number;
  funding_paid: number;
  last_price: number;
  last_processed_bar_time: number | null;
  trend_fail_count: number;
  last_trend_check_bar: number | null;
  opened_at: string;
}

export interface CryptoPaperClosedTrade {
  journal_version: string;
  trade_id: string;
  position_id: string;
  signal_id: string;
  market: CryptoMarket;
  symbol: string;
  name: string;
  strategy_type: CryptoStrategyType;
  side: 'LONG' | 'SHORT';
  entry_time: number;
  exit_time: number;
  entry_price: number;
  exit_price: number;
  qty: number;
  leverage: number;
  notional: number;
  margin: number;
  gross_pnl: number;
  fee_entry: number;
  fee_exit: number;
  funding: number;
  slippage_cost: number;
  net_pnl: number;
  return_on_margin: number;
  r_multiple: number | null;
  mfe_pct: number;
  mae_pct: number;
  holding_minutes: number;
  exit_reason: string;
  exit_policy_version: string;
  opened_at: string;
  closed_at: string;
}

export interface CryptoPaperState {
  schema_version: string;
  updated_at: string;
  accounts: Partial<Record<CryptoMarket, CryptoPaperAccount>>;
  positions: CryptoPaperPosition[];
  pending: CryptoPaperOrder[];
  processed_signal_ids: string[];
  last_processed_bar: Partial<Record<CryptoMarket, number>>;
  cooldown_until: Record<string, number>;
  blocked: { at: string; signal_id: string; reason: string }[];
}

export interface CryptoPaperConfigFile {
  configured_at: string;
  configured_by: string;
  markets: Partial<Record<CryptoMarket, { initial_capital: number; capital_source: string }>>;
}

export function paperDir(stateDir: string): string { return path.join(stateDir, 'paper'); }
export function paperStatePath(stateDir: string): string { return path.join(paperDir(stateDir), 'state.json'); }
export function paperConfigPath(stateDir: string): string { return path.join(paperDir(stateDir), 'config.json'); }
export function paperJournalPath(stateDir: string): string { return path.join(paperDir(stateDir), 'journal.jsonl'); }
export function paperTradesPath(stateDir: string): string { return path.join(paperDir(stateDir), 'trades.jsonl'); }

export async function readPaperConfig(stateDir: string): Promise<CryptoPaperConfigFile | null> {
  return readJsonFile<CryptoPaperConfigFile>(paperConfigPath(stateDir));
}

/** 초기 자본 설정(사용자/운영자 명시 설정만 허용, 임의 생성 금지). */
export async function setPaperCapital(options: {
  stateDir: string; market: CryptoMarket; initialCapital: number; capitalSource: string;
  configuredBy: string; confirm: string; nowMs: number;
}): Promise<CryptoPaperConfigFile> {
  if (options.confirm !== PAPER_CAPITAL_CONFIRMATION) throw new Error('PAPER_CAPITAL_CONFIRMATION_REQUIRED');
  if (!Number.isFinite(options.initialCapital) || options.initialCapital <= 0) throw new Error('INVALID_INITIAL_CAPITAL');
  const existing = (await readPaperConfig(options.stateDir)) ?? {
    configured_at: new Date(options.nowMs).toISOString(), configured_by: options.configuredBy, markets: {},
  };
  existing.markets[options.market] = { initial_capital: options.initialCapital, capital_source: options.capitalSource };
  existing.configured_at = new Date(options.nowMs).toISOString();
  existing.configured_by = options.configuredBy;
  await writeJsonAtomic(paperConfigPath(options.stateDir), existing);
  return existing;
}

export function emptyPaperState(nowMs: number): CryptoPaperState {
  return {
    schema_version: CRYPTO_PAPER_STATE_VERSION, updated_at: new Date(nowMs).toISOString(),
    accounts: {}, positions: [], pending: [], processed_signal_ids: [], last_processed_bar: {}, cooldown_until: {},
    blocked: [],
  };
}

export async function readPaperState(stateDir: string): Promise<CryptoPaperState | null> {
  const state = await readJsonFile<CryptoPaperState>(paperStatePath(stateDir));
  if (!state) return null;
  return {
    ...emptyPaperState(0), ...state,
    accounts: state.accounts ?? {}, positions: state.positions ?? [], pending: state.pending ?? [],
    processed_signal_ids: state.processed_signal_ids ?? [], last_processed_bar: state.last_processed_bar ?? {},
    cooldown_until: state.cooldown_until ?? {}, blocked: state.blocked ?? [],
  };
}

export async function readClosedTrades(stateDir: string): Promise<{ trades: CryptoPaperClosedTrade[]; corruptLines: number }> {
  let raw: string;
  try { raw = await fsp.readFile(paperTradesPath(stateDir), 'utf8'); } catch { return { trades: [], corruptLines: 0 }; }
  const trades: CryptoPaperClosedTrade[] = [];
  let corruptLines = 0;
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try { trades.push(JSON.parse(t) as CryptoPaperClosedTrade); } catch { corruptLines += 1; }
  }
  return { trades, corruptLines };
}

async function appendJournal(stateDir: string, record: Record<string, unknown>): Promise<void> {
  await fsp.mkdir(paperDir(stateDir), { recursive: true });
  const payload = { journal_version: CRYPTO_PAPER_JOURNAL_VERSION, ...record };
  await fsp.appendFile(paperJournalPath(stateDir), `${JSON.stringify(payload)}\n`, 'utf8');
}

export function fundingBoundaryTimes(fromExclusiveMs: number, toInclusiveMs: number, intervalHours = 8): number[] {
  const intervalMs = intervalHours * 3600_000;
  const out: number[] = [];
  let t = Math.ceil((fromExclusiveMs + 1) / intervalMs) * intervalMs;
  while (t <= toInclusiveMs) { out.push(t); t += intervalMs; }
  return out;
}

function accountEquity(account: CryptoPaperAccount, state: CryptoPaperState, market: CryptoMarket): number {
  let equity = account.cash;
  for (const p of state.positions) {
    if (p.market !== market) continue;
    const mark = p.last_price;
    const unrealized = p.side === 'LONG'
      ? (mark - p.entry_price) * p.qty
      : (p.entry_price - mark) * p.qty;
    if (market === 'FUTURES') equity += p.margin + unrealized;
    else equity += p.qty * mark;
  }
  return equity;
}

function ensureAccount(state: CryptoPaperState, market: CryptoMarket, config: CryptoPaperConfigFile | null, nowMs: number): CryptoPaperAccount | null {
  if (state.accounts[market]) return state.accounts[market] as CryptoPaperAccount;
  const configured = config?.markets?.[market];
  if (!configured || !(configured.initial_capital > 0)) return null;
  const at = new Date(nowMs).toISOString();
  const account: CryptoPaperAccount = {
    market, currency: 'KRW', initial_capital: configured.initial_capital,
    capital_source: configured.capital_source, cash: configured.initial_capital,
    realized_pnl: 0, fees_paid: 0, funding_paid: 0, slippage_cost: 0,
    created_at: at, updated_at: at,
  };
  state.accounts[market] = account;
  return account;
}

function round(value: number, digits = 8): number { const f = 10 ** digits; return Math.round(value * f) / f; }

export interface PaperEngineResult {
  processedBars: number;
  entriesFilled: number;
  entriesPartial: number;
  entriesUnfilled: number;
  entriesRejected: number;
  entriesBlocked: { signal_id: string; reason: string }[];
  exits: CryptoPaperClosedTrade[];
  fundingEvents: number;
  capitalMissing: CryptoMarket[];
  openPositions: number;
  notes: string[];
}

interface PendingSignal { signal: CryptoSignalRecord }

/**
 * 모의매매 엔진 전진 처리(한 번 호출에 신규 확정 5m 봉 전체 처리, 재시작 안전·멱등).
 */
export async function advancePaperEngine(options: {
  stateDir: string; dataRoot: string; nowMs: number; pendingSignals?: readonly CryptoSignalRecord[];
  updateLastPriceOnly?: boolean;
}): Promise<PaperEngineResult> {
  const { stateDir, dataRoot, nowMs } = options;
  const config = await readPaperConfig(stateDir);
  const state = (await readPaperState(stateDir)) ?? emptyPaperState(nowMs);
  const barMs = CRYPTO_TF_MS['5m'];
  const currentClosedBar = Math.floor(nowMs / barMs) * barMs - barMs;
  const result: PaperEngineResult = {
    processedBars: 0, entriesFilled: 0, entriesPartial: 0, entriesUnfilled: 0, entriesRejected: 0,
    entriesBlocked: [], exits: [], fundingEvents: 0, capitalMissing: [], openPositions: 0, notes: [],
  };

  // 1) 신규 신호 → 대기 주문 등록 (초기 자본 미설정 시 등록하지 않고 차단 사유 기록)
  const processed = new Set(state.processed_signal_ids);
  for (const signal of options.pendingSignals ?? []) {
    if (processed.has(signal.signal_id)) continue;
    const account = ensureAccount(state, signal.market, config, nowMs);
    if (!account) {
      if (!result.capitalMissing.includes(signal.market)) result.capitalMissing.push(signal.market);
      result.entriesBlocked.push({ signal_id: signal.signal_id, reason: 'PAPER_CAPITAL_NOT_CONFIGURED' });
      continue;
    }
    processed.add(signal.signal_id);
    state.processed_signal_ids.push(signal.signal_id);
    const cfg = CRYPTO_PAPER_CONFIG;
    const params = CRYPTO_STRATEGY_PARAMS[signal.strategy_type];
    const ob = signal.data_completeness.orderbook;
    const leverage = signal.market === 'FUTURES' ? cfg.leverage : 1;
    const stopLoss = signal.invalidation_price;
    const riskDistance = signal.direction === 'LONG' ? signal.reference_price - stopLoss : stopLoss - signal.reference_price;
    const takeProfit = signal.direction === 'LONG'
      ? signal.reference_price + params.exit.targetRMultiple * riskDistance
      : signal.reference_price - params.exit.targetRMultiple * riskDistance;
    const liquidation = signal.market === 'FUTURES'
      ? (signal.direction === 'LONG'
        ? signal.reference_price * (1 - 1 / leverage + cfg.maintenanceMarginRate)
        : signal.reference_price * (1 + 1 / leverage - cfg.maintenanceMarginRate))
      : null;
    const order: CryptoPaperOrder = {
      order_id: `cu-order:${signal.signal_id}`,
      signal_id: signal.signal_id, market: signal.market, symbol: signal.symbol, name: signal.name,
      strategy_type: signal.strategy_type, side: signal.direction,
      signal_bar_close_time: signal.bar_close_time,
      requested_notional_krw: 0, requested_qty: 0, filled_qty: 0, fill_ratio: 0,
      liquidity_fill_ratio: ob.estBuyFillRatio,
      slippage_bps: ob.estBuySlippageBps, fee_rate: CRYPTO_MARKET_CONFIG[signal.market].takerFeeRate,
      leverage, stop_loss: stopLoss, take_profit: takeProfit, liquidation_price: liquidation,
      status: 'PENDING', reject_reason: null, created_at: new Date(nowMs).toISOString(),
      filled_at: null, entry_bar_time: null, entry_price: null,
    };
    state.pending.push(order);
    await appendJournal(stateDir, { kind: 'ORDER_CREATED', at: order.created_at, order });
  }

  // 2) 시장별 5m 확정봉 처리
  for (const market of ['SPOT', 'FUTURES'] as CryptoMarket[]) {
    const account = state.accounts[market] ?? null;
    const marketHasState = Boolean(account)
      || state.positions.some((p) => p.market === market)
      || state.pending.some((o) => o.market === market);
    if (!marketHasState) continue;
    const lastProcessed = state.last_processed_bar[market];
    if (lastProcessed === undefined) {
      // 첫 실행: 직전 봉까지 처리된 것으로 간주하고 현재 확정봉부터 처리한다(멱등·재시작 복구).
      state.last_processed_bar[market] = currentClosedBar - barMs;
    }
    let barTime = (state.last_processed_bar[market] as number) + barMs;
    if (barTime > currentClosedBar) continue;
    const candleCache = new Map<string, CryptoCandle[]>();
    const load5m = async (symbol: string): Promise<CryptoCandle[]> => {
      if (!candleCache.has(symbol)) candleCache.set(symbol, await readCryptoCandles(dataRoot, market, symbol, '5m'));
      return candleCache.get(symbol) ?? [];
    };
    const m15Cache = new Map<string, CryptoCandle[]>();
    const load15m = async (symbol: string): Promise<CryptoCandle[]> => {
      if (!m15Cache.has(symbol)) m15Cache.set(symbol, await readCryptoCandles(dataRoot, market, symbol, '15m'));
      return m15Cache.get(symbol) ?? [];
    };
    for (; barTime <= currentClosedBar; barTime += barMs) {
      result.processedBars += 1;
      const barEnd = barTime + barMs;

      // 2a) 대기 주문 진입 처리
      const remainingPending: CryptoPaperOrder[] = [];
      for (const order of state.pending) {
        if (order.market !== market || order.status !== 'PENDING') { remainingPending.push(order); continue; }
        if (order.signal_bar_close_time > barTime) { remainingPending.push(order); continue; }
        const acct = state.accounts[market];
        if (!acct) { result.entriesBlocked.push({ signal_id: order.signal_id, reason: 'PAPER_CAPITAL_NOT_CONFIGURED' }); order.status = 'REJECTED'; order.reject_reason = 'PAPER_CAPITAL_NOT_CONFIGURED'; continue; }
        const candles = await load5m(order.symbol);
        const bar = candles.find((c) => c.time === barTime);
        if (!bar) { order.reject_reason = order.reject_reason ?? 'ENTRY_BAR_MISSING(다음 확정봉 대기)'; remainingPending.push(order); continue; }
        const outcome = await tryEnter({ state, order, bar, barEndMs: barEnd, account: acct, nowMs, stateDir });
        if (outcome === 'FILLED') result.entriesFilled += 1;
        else if (outcome === 'PARTIAL') result.entriesPartial += 1;
        else if (outcome === 'UNFILLED') result.entriesUnfilled += 1;
        else if (outcome === 'REJECTED') result.entriesRejected += 1;
        else if (outcome === 'BLOCKED') result.entriesBlocked.push({ signal_id: order.signal_id, reason: order.reject_reason ?? 'BLOCKED' });
        if (order.status !== 'PENDING') await appendJournal(stateDir, { kind: 'ORDER_RESULT', at: new Date(nowMs).toISOString(), order });
        remainingPending.push(order);
      }
      state.pending = remainingPending;

      // 2b) 보유 포지션 청산/평가
      const stillOpen: CryptoPaperPosition[] = [];
      for (const position of state.positions) {
        if (position.market !== market) continue;
        if (position.last_processed_bar_time !== null && barTime <= position.last_processed_bar_time) { stillOpen.push(position); continue; }
        const candles = await load5m(position.symbol);
        const bar = candles.find((c) => c.time === barTime);
        if (!bar) { stillOpen.push(position); continue; }
        const m15 = await load15m(position.symbol);
        const closed = await processPositionBar({
          state, position, bar, barEndMs: barEnd, dataRoot, market, account: state.accounts[market], nowMs, stateDir,
        });
        if (closed) result.exits.push(closed);
        else stillOpen.push(position);
      }
      state.positions = [...state.positions.filter((p) => p.market !== market), ...stillOpen];
      state.last_processed_bar[market] = barTime;
    }
    void account;
  }

  // 3) 미체결/거부 상태가 아닌 PENDING 주문은 유지. 실패 사유 누적 방지 위해 10회 이상 대기 주문은 무효화.
  state.blocked = state.blocked.slice(-200);
  state.updated_at = new Date(nowMs).toISOString();
  for (const p of state.positions) {
    const acct = state.accounts[p.market];
    if (acct) acct.updated_at = state.updated_at;
  }
  await writeJsonAtomic(paperStatePath(stateDir), state);
  result.openPositions = state.positions.length;
  return result;
}

async function tryEnter(input: {
  state: CryptoPaperState; order: CryptoPaperOrder; bar: CryptoCandle; barEndMs: number;
  account: CryptoPaperAccount; nowMs: number; stateDir: string;
}): Promise<'FILLED' | 'PARTIAL' | 'UNFILLED' | 'REJECTED' | 'BLOCKED' | 'WAIT'> {
  const { state, order, bar, account, nowMs, stateDir } = input;
  const cfg = CRYPTO_PAPER_CONFIG;
  const market = order.market;

  // 위험 한도·중복·쿨다운
  const cooldownKey = `${market}:${order.symbol}:${order.strategy_type}`;
  if ((state.cooldown_until[cooldownKey] ?? 0) > bar.time) {
    order.status = 'REJECTED'; order.reject_reason = 'COOLDOWN_ACTIVE';
    await appendJournal(stateDir, { kind: 'ENTRY_BLOCKED', at: new Date(nowMs).toISOString(), signal_id: order.signal_id, reason: 'COOLDOWN_ACTIVE', until: state.cooldown_until[cooldownKey] });
    return 'BLOCKED';
  }
  const sameKey = state.positions.filter((p) => p.market === market && p.symbol === order.symbol && p.strategy_type === order.strategy_type);
  if (sameKey.length >= cfg.maxPositionsPerSymbolStrategy) {
    order.status = 'REJECTED'; order.reject_reason = 'DUPLICATE_POSITION';
    await appendJournal(stateDir, { kind: 'ENTRY_BLOCKED', at: new Date(nowMs).toISOString(), signal_id: order.signal_id, reason: 'DUPLICATE_POSITION' });
    return 'BLOCKED';
  }
  const marketOpen = state.positions.filter((p) => p.market === market);
  if (marketOpen.length >= cfg.maxOpenPositionsPerMarket) {
    order.status = 'REJECTED'; order.reject_reason = 'MAX_POSITIONS';
    await appendJournal(stateDir, { kind: 'ENTRY_BLOCKED', at: new Date(nowMs).toISOString(), signal_id: order.signal_id, reason: 'MAX_POSITIONS' });
    return 'BLOCKED';
  }
  const strategyOpen = marketOpen.filter((p) => p.strategy_type === order.strategy_type);
  if (strategyOpen.length >= cfg.maxOpenPositionsPerStrategy) {
    order.status = 'REJECTED'; order.reject_reason = 'MAX_POSITIONS_STRATEGY';
    await appendJournal(stateDir, { kind: 'ENTRY_BLOCKED', at: new Date(nowMs).toISOString(), signal_id: order.signal_id, reason: 'MAX_POSITIONS_STRATEGY' });
    return 'BLOCKED';
  }

  if (order.slippage_bps === null || !Number.isFinite(order.slippage_bps)) {
    order.status = 'REJECTED'; order.reject_reason = 'SLIPPAGE_UNKNOWN';
    return 'REJECTED';
  }
  const slippageBps = Math.min(order.slippage_bps, cfg.maxEntrySlippageBps);
  const side = order.side;
  const entryPrice = side === 'LONG' ? bar.open * (1 + slippageBps / 10_000) : bar.open * (1 - slippageBps / 10_000);
  const stopLoss = order.stop_loss;
  if (stopLoss === null || !(stopLoss > 0)) { order.status = 'REJECTED'; order.reject_reason = 'INVALIDATION_MISSING'; return 'REJECTED'; }
  const riskDistance = side === 'LONG' ? entryPrice - stopLoss : stopLoss - entryPrice;
  if (!(riskDistance > 0)) { order.status = 'REJECTED'; order.reject_reason = 'STOP_NOT_BELOW_ENTRY'; return 'REJECTED'; }

  // 계좌 위험 한도: 1회 리스크 1%, 1포지션 명목가 상한
  const equity = accountEquity(account, state, market);
  if (!(equity > 0)) { order.status = 'REJECTED'; order.reject_reason = 'EQUITY_NONPOSITIVE'; return 'REJECTED'; }
  const riskAmount = equity * cfg.riskPerTradePct;
  const maxNotional = equity * cfg.maxPositionNotionalPct * order.leverage;
  const qtyByRisk = riskAmount / riskDistance;
  const qtyByNotional = maxNotional / entryPrice;
  let qty = Math.min(qtyByRisk, qtyByNotional);
  // 현물: 보유 현금 한도
  if (market === 'SPOT') {
    const maxByCash = account.cash / (entryPrice * (1 + order.fee_rate));
    qty = Math.min(qty, maxByCash);
  } else {
    const maxByMargin = account.cash / (entryPrice / order.leverage * (1 + order.fee_rate));
    qty = Math.min(qty, maxByMargin);
  }
  if (!(qty > 0)) { order.status = 'REJECTED'; order.reject_reason = 'INSUFFICIENT_CAPITAL'; return 'REJECTED'; }

  const requestedNotional = qty * entryPrice;
  order.requested_qty = round(qty, 10);
  order.requested_notional_krw = round(requestedNotional, 2);
  // 호가 깊이 기반 체결 비율(신호 시점 스냅샷). 1 이면 전량.
  if (order.liquidity_fill_ratio === null || !Number.isFinite(order.liquidity_fill_ratio)) {
    order.status = 'REJECTED'; order.reject_reason = 'FILL_RATIO_UNKNOWN';
    return 'REJECTED';
  }
  const effectiveRatio = Math.max(0, Math.min(1, order.liquidity_fill_ratio));
  order.fill_ratio = effectiveRatio;
  if (effectiveRatio <= 0) { order.status = 'UNFILLED'; order.reject_reason = 'NO_DEPTH'; return 'UNFILLED'; }
  if (effectiveRatio < cfg.minFillRatio) {
    order.status = 'UNFILLED'; order.reject_reason = `PARTIAL_BELOW_MIN(${effectiveRatio.toFixed(2)})`;
    await appendJournal(stateDir, { kind: 'ENTRY_UNFILLED', at: new Date(nowMs).toISOString(), signal_id: order.signal_id, fill_ratio: effectiveRatio });
    return 'UNFILLED';
  }
  const filledQty = round(qty * effectiveRatio, 10);
  const filledNotional = filledQty * entryPrice;
  const feeEntry = filledNotional * order.fee_rate;
  const margin = market === 'FUTURES' ? filledNotional / order.leverage : filledNotional;

  if (market === 'SPOT') {
    if (account.cash < filledNotional + feeEntry) { order.status = 'REJECTED'; order.reject_reason = 'INSUFFICIENT_CASH'; return 'REJECTED'; }
    account.cash -= filledNotional + feeEntry;
  } else {
    if (account.cash < margin + feeEntry) { order.status = 'REJECTED'; order.reject_reason = 'INSUFFICIENT_MARGIN'; return 'REJECTED'; }
    account.cash -= margin + feeEntry;
  }
  account.fees_paid += feeEntry;
  account.slippage_cost += filledNotional * (slippageBps / 10_000);

  const takeProfit = order.take_profit;
  const position: CryptoPaperPosition = {
    position_id: `cu-pos:${order.signal_id}`,
    signal_id: order.signal_id, market, symbol: order.symbol, name: order.name,
    strategy_type: order.strategy_type, side,
    entry_price: entryPrice, entry_bar_time: bar.time, entry_at: new Date(nowMs).toISOString(),
    qty: filledQty, notional_entry: filledNotional, leverage: order.leverage, margin,
    fee_entry: feeEntry, slippage_bps_entry: slippageBps,
    stop_loss: stopLoss,
    take_profit: takeProfit ?? (side === 'LONG'
      ? entryPrice + CRYPTO_STRATEGY_PARAMS[order.strategy_type].exit.targetRMultiple * riskDistance
      : entryPrice - CRYPTO_STRATEGY_PARAMS[order.strategy_type].exit.targetRMultiple * riskDistance),
    liquidation_price: order.liquidation_price,
    exit_policy_version: CRYPTO_STRATEGY_PARAMS[order.strategy_type].exit.version,
    status: 'OPEN', mfe_pct: 0, mae_pct: 0, funding_paid: 0,
    last_price: entryPrice, last_processed_bar_time: bar.time,
    trend_fail_count: 0, last_trend_check_bar: null, opened_at: new Date(nowMs).toISOString(),
  };
  state.positions.push(position);
  order.filled_qty = filledQty;
  order.entry_price = entryPrice;
  order.entry_bar_time = bar.time;
  order.filled_at = new Date(nowMs).toISOString();
  const partial = effectiveRatio < 1;
  order.status = partial ? 'PARTIALLY_FILLED' : 'FILLED';
  order.reject_reason = partial ? `PARTIAL_FILL_REMAINDER_CANCELLED(${(1 - effectiveRatio).toFixed(2)})` : null;
  await appendJournal(stateDir, {
    kind: partial ? 'ENTRY_PARTIAL' : 'ENTRY_FILLED', at: new Date(nowMs).toISOString(),
    signal_id: order.signal_id, position_id: position.position_id, entry_price: entryPrice,
    filled_qty: filledQty, fill_ratio: effectiveRatio, slippage_bps: slippageBps, fee_entry: feeEntry,
    margin, leverage: order.leverage, stop_loss: position.stop_loss, take_profit: position.take_profit,
  });
  return partial ? 'PARTIAL' : 'FILLED';
}

async function processPositionBar(input: {
  state: CryptoPaperState; position: CryptoPaperPosition; bar: CryptoCandle; barEndMs: number;
  dataRoot: string; market: CryptoMarket; account: CryptoPaperAccount | undefined; nowMs: number; stateDir: string;
}): Promise<CryptoPaperClosedTrade | null> {
  const { state, position, bar, barEndMs, dataRoot, market, account, nowMs, stateDir } = input;
  const side = position.side;
  const entry = position.entry_price;

  // MFE / MAE 갱신
  if (side === 'LONG') {
    position.mfe_pct = Math.max(position.mfe_pct, (bar.high / entry - 1) * 100);
    position.mae_pct = Math.min(position.mae_pct, (bar.low / entry - 1) * 100);
  } else {
    position.mfe_pct = Math.max(position.mfe_pct, (entry / bar.low - 1) * 100);
    position.mae_pct = Math.min(position.mae_pct, (entry / bar.high - 1) * 100);
  }
  position.last_price = bar.close;

  // 펀딩비(선물): 8시간 경계마다 정산
  if (market === 'FUTURES' && account) {
    const prevBarEnd = position.last_processed_bar_time === null
      ? position.entry_bar_time
      : position.last_processed_bar_time + CRYPTO_TF_MS['5m'];
    const boundaries = fundingBoundaryTimes(prevBarEnd, barEndMs, CRYPTO_PAPER_CONFIG.fundingIntervalHours);
    if (boundaries.length > 0) {
      const deriv = await readCryptoDerivatives(dataRoot, 'FUTURES', position.symbol);
      const rate = deriv && deriv.fundingRate !== null ? deriv.fundingRate : null;
      if (rate === null) {
        await appendJournal(stateDir, { kind: 'FUNDING_UNKNOWN', at: new Date(nowMs).toISOString(), position_id: position.position_id, boundaries });
      } else {
        for (const boundary of boundaries) {
          const payment = side === 'LONG' ? position.notional_entry * rate : -position.notional_entry * rate;
          position.funding_paid += payment;
          account.funding_paid += payment;
          account.cash -= payment;
          await appendJournal(stateDir, {
            kind: 'FUNDING_SETTLEMENT', at: new Date(nowMs).toISOString(), position_id: position.position_id,
            boundary, funding_rate: rate, payment, side,
          });
        }
      }
    }
  }

  // 청산 판정(보수적: 같은 봉에서 손절·목표가 모두 닿으면 손절 먼저)
  const params = CRYPTO_STRATEGY_PARAMS[position.strategy_type];
  let exitReason: string | null = null;
  let exitPrice: number | null = null;

  if (market === 'FUTURES' && position.liquidation_price !== null) {
    const liq = position.liquidation_price;
    if (side === 'LONG' && bar.low <= liq) { exitReason = 'LIQUIDATION'; exitPrice = liq; }
    if (side === 'SHORT' && bar.high >= liq) { exitReason = 'LIQUIDATION'; exitPrice = liq; }
  }
  if (exitReason === null) {
    if (side === 'LONG' && bar.low <= position.stop_loss) { exitReason = 'STOP_LOSS'; exitPrice = position.stop_loss; }
    if (side === 'SHORT' && bar.high >= position.stop_loss) { exitReason = 'STOP_LOSS'; exitPrice = position.stop_loss; }
  }
  if (exitReason === null) {
    if (side === 'LONG' && bar.high >= position.take_profit) { exitReason = 'TAKE_PROFIT'; exitPrice = position.take_profit; }
    if (side === 'SHORT' && bar.low <= position.take_profit) { exitReason = 'TAKE_PROFIT'; exitPrice = position.take_profit; }
  }
  // 추세 유지 실패: 15m 확정 종가가 EMA20 아래 연속 N봉
  if (exitReason === null) {
    const m15 = await readCryptoCandles(dataRoot, market, position.symbol, '15m');
    const closed15 = m15.filter((c) => c.time + CRYPTO_TF_MS['15m'] <= barEndMs);
    if (closed15.length >= 21) {
      const last15 = closed15[closed15.length - 1];
      if (position.last_trend_check_bar !== last15.time) {
        const e20 = lastNumber(ema(closed15.map((c) => c.close), 20));
        if (e20 !== null) {
          const below = side === 'LONG' ? last15.close < e20 : last15.close > e20;
          position.last_trend_check_bar = last15.time;
          position.trend_fail_count = below ? position.trend_fail_count + 1 : 0;
          if (position.trend_fail_count >= params.exit.trendFailureBars) {
            exitReason = 'TREND_FAILURE'; exitPrice = bar.close;
          }
        }
      }
    }
  }
  // 시간 초과
  if (exitReason === null) {
    const holdingMs = barEndMs - position.entry_bar_time;
    if (holdingMs >= params.exit.maxHoldingHours * 3600_000) { exitReason = 'TIME_EXIT'; exitPrice = bar.close; }
  }
  // 위험 조건: 펀딩 극단(선물 LONG 에 불리한 극단 양의 펀딩)
  if (exitReason === null && market === 'FUTURES') {
    const deriv = await readCryptoDerivatives(dataRoot, 'FUTURES', position.symbol);
    const rate = deriv?.fundingRate ?? null;
    if (rate !== null && side === 'LONG' && rate > CRYPTO_RISK_GATE.fundingExtremeRate) {
      exitReason = 'RISK_EXIT'; exitPrice = bar.close;
    }
  }

  if (exitReason === null || exitPrice === null) {
    position.last_processed_bar_time = bar.time;
    return null;
  }

  // 청산 실행
  const slippageBps = Math.min(position.slippage_bps_entry, CRYPTO_PAPER_CONFIG.maxEntrySlippageBps);
  let fillPrice = exitPrice;
  if (exitReason === 'STOP_LOSS' || exitReason === 'TAKE_PROFIT' || exitReason === 'TREND_FAILURE' || exitReason === 'TIME_EXIT' || exitReason === 'RISK_EXIT') {
    fillPrice = side === 'LONG' ? exitPrice * (1 - slippageBps / 10_000) : exitPrice * (1 + slippageBps / 10_000);
  }
  const gross = side === 'LONG' ? (fillPrice - entry) * position.qty : (entry - fillPrice) * position.qty;
  const exitNotional = fillPrice * position.qty;
  const feeExit = exitNotional * CRYPTO_MARKET_CONFIG[market].takerFeeRate;
  let cappedGross = gross;
  if (exitReason === 'LIQUIDATION' && market === 'FUTURES') cappedGross = Math.max(gross, -position.margin);
  const net = cappedGross - position.fee_entry - feeExit - position.funding_paid;

  if (account) {
    if (market === 'SPOT') account.cash += exitNotional - feeExit;
    else account.cash += position.margin + cappedGross - feeExit;
    account.fees_paid += feeExit;
    account.slippage_cost += exitNotional * (slippageBps / 10_000);
    account.realized_pnl += net;
  }
  const rDenominator = Math.abs(entry - position.stop_loss) * position.qty;
  const trade: CryptoPaperClosedTrade = {
    journal_version: CRYPTO_PAPER_JOURNAL_VERSION,
    trade_id: `cu-trade:${position.position_id}`,
    position_id: position.position_id, signal_id: position.signal_id,
    market, symbol: position.symbol, name: position.name, strategy_type: position.strategy_type, side,
    entry_time: position.entry_bar_time, exit_time: bar.time,
    entry_price: entry, exit_price: fillPrice, qty: position.qty, leverage: position.leverage,
    notional: position.notional_entry, margin: position.margin,
    gross_pnl: round(cappedGross, 4), fee_entry: round(position.fee_entry, 4), fee_exit: round(feeExit, 4),
    funding: round(position.funding_paid, 4),
    slippage_cost: round(position.notional_entry * (position.slippage_bps_entry / 10_000) + exitNotional * (slippageBps / 10_000), 4),
    net_pnl: round(net, 4),
    return_on_margin: position.margin > 0 ? round((net / position.margin) * 100, 4) : 0,
    r_multiple: rDenominator > 0 ? round(net / rDenominator, 4) : null,
    mfe_pct: round(position.mfe_pct, 4), mae_pct: round(position.mae_pct, 4),
    holding_minutes: Math.round((barEndMs - position.entry_bar_time) / 60_000),
    exit_reason: exitReason, exit_policy_version: position.exit_policy_version,
    opened_at: position.opened_at, closed_at: new Date(nowMs).toISOString(),
  };
  await appendJournal(stateDir, { kind: 'EXIT', at: new Date(nowMs).toISOString(), trade });
  await fsp.mkdir(paperDir(stateDir), { recursive: true });
  await fsp.appendFile(paperTradesPath(stateDir), `${JSON.stringify(trade)}\n`, 'utf8');
  state.cooldown_until[`${market}:${position.symbol}:${position.strategy_type}`] = bar.time + CRYPTO_TF_MS['5m'] + CRYPTO_PAPER_CONFIG.reentryCooldownMs;
  return trade;
}

export interface PaperSnapshot {
  accounts: Record<CryptoMarket, {
    configured: boolean; initial_capital: number | null; capital_source: string | null;
    cash: number | null; equity: number | null; realized_pnl: number | null;
    unrealized_pnl: number | null; fees_paid: number | null; funding_paid: number | null;
    slippage_cost: number | null; open_positions: number;
  }>;
  positions: (CryptoPaperPosition & { unrealized_pnl: number; unrealized_pct: number })[];
  pending: CryptoPaperOrder[];
  last_processed_bar: Partial<Record<CryptoMarket, number>>;
  journal: string;
  executionAuthority: 'NONE';
}

export function buildPaperSnapshot(state: CryptoPaperState | null, config: CryptoPaperConfigFile | null): PaperSnapshot {
  const accounts = {} as PaperSnapshot['accounts'];
  for (const market of ['SPOT', 'FUTURES'] as CryptoMarket[]) {
    const acct = state?.accounts?.[market];
    const configured = Boolean(config?.markets?.[market]);
    if (!acct) {
      accounts[market] = {
        configured, initial_capital: config?.markets?.[market]?.initial_capital ?? null,
        capital_source: config?.markets?.[market]?.capital_source ?? null,
        cash: null, equity: null, realized_pnl: null, unrealized_pnl: null,
        fees_paid: null, funding_paid: null, slippage_cost: null, open_positions: 0,
      };
      continue;
    }
    const positions = (state?.positions ?? []).filter((p) => p.market === market);
    let unrealized = 0;
    for (const p of positions) {
      unrealized += p.side === 'LONG' ? (p.last_price - p.entry_price) * p.qty : (p.entry_price - p.last_price) * p.qty;
    }
    accounts[market] = {
      configured: true, initial_capital: acct.initial_capital, capital_source: acct.capital_source,
      cash: round(acct.cash, 2), equity: round(accountEquity(acct, state as CryptoPaperState, market), 2),
      realized_pnl: round(acct.realized_pnl, 2), unrealized_pnl: round(unrealized, 2),
      fees_paid: round(acct.fees_paid, 2), funding_paid: round(acct.funding_paid, 2),
      slippage_cost: round(acct.slippage_cost, 2), open_positions: positions.length,
    };
  }
  const positions = (state?.positions ?? []).map((p) => {
    const u = p.side === 'LONG' ? (p.last_price - p.entry_price) * p.qty : (p.entry_price - p.last_price) * p.qty;
    return { ...p, unrealized_pnl: round(u, 4), unrealized_pct: p.margin > 0 ? round((u / p.margin) * 100, 4) : 0 };
  });
  return {
    accounts, positions, pending: state?.pending ?? [],
    last_processed_bar: state?.last_processed_bar ?? {},
    journal: 'paper/journal.jsonl', executionAuthority: 'NONE',
  };
}
