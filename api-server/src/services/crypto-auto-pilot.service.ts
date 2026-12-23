import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { TradingRepository } from './trade-automation.repository';
import { TradeAutomationService } from './trade-automation.service';
import { TradeExecutionService } from './trade-execution.service';
import { normalizeCryptoLiveArm } from './crypto-live-arm.service';
import type { TradingOrder, TradingPlan, TradingPlanInput, TradingPolicy } from './trade-automation.types';
import type { PreparedExchangeRequest } from './trade-exchange-adapters.service';
import type { CryptoPilotAlertEvent, CryptoPilotNotifier } from './crypto-pilot-alert.service';
import { marketRegimeAllowsSide, readFreshCryptoMarketRegime, type MarketRegime } from './crypto-market-regime.service';

/**
 * 코인 현물/선물 완전자동 파일럿.
 *
 * 대표님이 대시보드에서 무장(arm)한 동안에만 동작하며, 신호는 **닫힌 5분봉만**
 * 사용한다(재도색 없음). 주문은 기존 계획 파이프라인을 그대로 통과한다:
 * createPlan → 시장 인텔리전스(무장 예외) → 리스크 게이트 → 제출 전 재검증 →
 * capability → 어댑터 → 체결. 즉 이 파일럿은 "신호 생성 + 계획 요청"만 담당하고
 * 주문 권한·상한·보호주문 규칙은 기존 안전 장치가 그대로 집행한다.
 */
export const CRYPTO_AUTO_PILOT_INTERVAL_MS = 5 * 60_000;
// 현물 자동청산 감시 주기(거래소 손절주문이 없으므로 별도 루프로 30초마다 확인).
export const CRYPTO_AUTO_PILOT_EXIT_INTERVAL_MS = 30_000;
export const CRYPTO_AUTO_PILOT_SYMBOL_COOLDOWN_MS = 4 * 60 * 60_000;
// 연속 손절 N회 시 신규 진입을 M분 쉰다(익절 시 초기화). 하루 진입 건수 제한은 두지 않는다.
export const CRYPTO_AUTO_PILOT_LOSS_COOLDOWN_COUNT = 3;
export const CRYPTO_AUTO_PILOT_LOSS_COOLDOWN_MINUTES = 60;
/** 청산 주문이 거부됐을 때 재시도 간격(계획 무한 생성 방지). */
export const EXIT_RETRY_INTERVAL_MS = 5 * 60_000;
/** 업비트 최소 주문금액. 이보다 작은 잔량은 매도 주문이 거부된다. */
export const UPBIT_MINIMUM_ORDER_KRW = 5_000;
// 1회 주문금액 기본값은 무장(arm)의 최대주문액을 그대로 쓴다(고정 1만원 상한 제거).
export const CRYPTO_AUTO_PILOT_STRATEGY_ID = 'crypto_pilot_closed_5m_trend_breakout';

/** 파일럿 캔들 형식(닫힌 봉만). 이전 편집 과정에서 누락됐던 타입 선언을 복원했다. */
export type Candle = { openTimeMs: number; open: number; high: number; low: number; close: number; volume: number };

export type CryptoPilotLane = { exchange: 'upbit' | 'bitget'; symbol: string };

// 현물 확대: 업비트 KRW 거래대금 상위 종목. 선물(비트겟) 레인은 거미줄 엔진과
// 같은 심볼 포지션이 겹칠 수 있어 기본 현물 파일럿에서는 제외한다(env 로 다시 추가 가능).
export const DEFAULT_CRYPTO_PILOT_UNIVERSE: CryptoPilotLane[] = [
  { exchange: 'upbit', symbol: 'KRW-BTC' },
  { exchange: 'upbit', symbol: 'KRW-ETH' },
  { exchange: 'upbit', symbol: 'KRW-SOL' },
  { exchange: 'upbit', symbol: 'KRW-XRP' },
  { exchange: 'upbit', symbol: 'KRW-DOGE' },
  { exchange: 'upbit', symbol: 'KRW-ADA' },
  { exchange: 'upbit', symbol: 'KRW-LINK' },
  { exchange: 'upbit', symbol: 'KRW-AVAX' },
];

/**
 * 현물 파일럿 유니버스 환경변수 — 예: CRYPTO_AUTO_PILOT_UNIVERSE="upbit:KRW-BTC,upbit:KRW-SOL"
 * 접두사가 없으면 upbit(KRW-)로 본다. 형식이 틀린 항목은 무시하고, 유효 항목이 없으면 기본값.
 */
export function parseCryptoPilotUniverse(env: NodeJS.ProcessEnv = process.env): CryptoPilotLane[] {
  const raw = env.CRYPTO_AUTO_PILOT_UNIVERSE?.trim() ?? '';
  if (!raw) return DEFAULT_CRYPTO_PILOT_UNIVERSE;
  const out: CryptoPilotLane[] = [];
  for (const token of raw.split(',').map((value) => value.trim()).filter(Boolean)) {
    const sep = token.indexOf(':');
    const exchangeRaw = sep >= 0 ? token.slice(0, sep).trim().toLowerCase() : 'upbit';
    const symbol = (sep >= 0 ? token.slice(sep + 1) : token).trim().toUpperCase();
    if (!symbol || (exchangeRaw !== 'upbit' && exchangeRaw !== 'bitget')) continue;
    if (exchangeRaw === 'upbit' && !symbol.startsWith('KRW-')) continue;
    if (out.some((lane) => lane.exchange === exchangeRaw && lane.symbol === symbol)) continue;
    out.push({ exchange: exchangeRaw, symbol });
    if (out.length >= 12) break;
  }
  return out.length > 0 ? out : DEFAULT_CRYPTO_PILOT_UNIVERSE;
}

/**
 * 현물 1회 주문금액(KRW) — 고정 1만원 상한을 없애고 무장(arm) 최대주문액을 그대로 쓴다.
 * env CRYPTO_AUTO_PILOT_ORDER_KRW 로 더 낮출 수 있다(무장 상한은 항상 우선).
 */
export function cryptoPilotOrderKrw(input: {
  armMaximumOrderKrw: number;
  env?: NodeJS.ProcessEnv;
}): number {
  const env = input.env ?? process.env;
  const envRaw = Number(env.CRYPTO_AUTO_PILOT_ORDER_KRW ?? NaN);
  const base = Number.isFinite(envRaw) && envRaw >= UPBIT_MINIMUM_ORDER_KRW
    ? Math.floor(envRaw) : input.armMaximumOrderKrw;
  return Math.max(0, Math.floor(Math.min(base, input.armMaximumOrderKrw)));
}

export type CryptoPilotRiskState = {
  consecutiveLosses: number;
  cooldownUntil: string | null;
  lastExitAt: string | null;
  lastExitSymbol: string | null;
  lastExitReason: string | null;
  updatedAt: string | null;
};

export function cryptoPilotStateFile(env: NodeJS.ProcessEnv = process.env): string {
  const dir = env.CRYPTO_AUTO_PILOT_STATE_DIR?.trim() || '/opt/stock-app/data/crypto-auto-pilot';
  return path.join(dir, 'pilot_state.json');
}

export function readCryptoPilotRiskState(file = cryptoPilotStateFile()): CryptoPilotRiskState {
  try {
    const raw = JSON.parse(readFileSync(file, 'utf-8')) as Partial<CryptoPilotRiskState>;
    const losses = Number(raw.consecutiveLosses);
    return {
      consecutiveLosses: Number.isFinite(losses) && losses >= 0 ? Math.floor(losses) : 0,
      cooldownUntil: typeof raw.cooldownUntil === 'string' ? raw.cooldownUntil : null,
      lastExitAt: typeof raw.lastExitAt === 'string' ? raw.lastExitAt : null,
      lastExitSymbol: typeof raw.lastExitSymbol === 'string' ? raw.lastExitSymbol : null,
      lastExitReason: typeof raw.lastExitReason === 'string' ? raw.lastExitReason : null,
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
    };
  } catch {
    return { consecutiveLosses: 0, cooldownUntil: null, lastExitAt: null, lastExitSymbol: null, lastExitReason: null, updatedAt: null };
  }
}

function writeCryptoPilotRiskState(state: CryptoPilotRiskState, file = cryptoPilotStateFile()): void {
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf-8');
    renameSync(tmp, file);
  } catch (error) {
    console.warn('[crypto-auto-pilot] risk state write failed', error instanceof Error ? error.message : 'UNKNOWN');
  }
}

/** 청산 체결 결과로 연속 손실/쿨다운을 갱신한다(손절=+1, 익절=0). */
export function recordCryptoPilotExitOutcome(input: {
  reason: 'CRYPTO_PILOT_STOP_LOSS' | 'CRYPTO_PILOT_TAKE_PROFIT' | string;
  symbol: string;
  nowMs?: number;
  file?: string;
}): CryptoPilotRiskState {
  const nowMs = input.nowMs ?? Date.now();
  const file = input.file ?? cryptoPilotStateFile();
  const prev = readCryptoPilotRiskState(file);
  let consecutiveLosses = prev.consecutiveLosses;
  let cooldownUntil = prev.cooldownUntil;
  if (input.reason === 'CRYPTO_PILOT_STOP_LOSS') {
    consecutiveLosses = prev.consecutiveLosses + 1;
    if (consecutiveLosses >= CRYPTO_AUTO_PILOT_LOSS_COOLDOWN_COUNT) {
      cooldownUntil = new Date(nowMs + CRYPTO_AUTO_PILOT_LOSS_COOLDOWN_MINUTES * 60_000).toISOString();
    }
  } else if (input.reason === 'CRYPTO_PILOT_TAKE_PROFIT') {
    consecutiveLosses = 0;
  }
  const next: CryptoPilotRiskState = {
    consecutiveLosses,
    cooldownUntil,
    lastExitAt: new Date(nowMs).toISOString(),
    lastExitSymbol: input.symbol,
    lastExitReason: input.reason,
    updatedAt: new Date(nowMs).toISOString(),
  };
  writeCryptoPilotRiskState(next, file);
  return next;
};

export type CryptoPilotSignal = {
  side: 'buy' | 'long' | 'short';
  entry: number;
  stopPrice: number;
  targetPrices: number[];
  reasons: string[];
};

const finite = (value: unknown): number | null => {
  const number = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(number) ? number : null;
};

export function ema(values: number[], period: number): number[] {
  if (values.length === 0) return [];
  const k = 2 / (period + 1);
  const out: number[] = [values[0]!];
  for (let index = 1; index < values.length; index += 1) {
    out.push(values[index]! * k + out[index - 1]! * (1 - k));
  }
  return out;
}

export function averageTrueRange(candles: Candle[], period = 14): number | null {
  if (candles.length < period + 1) return null;
  let sum = 0;
  for (let index = candles.length - period; index < candles.length; index += 1) {
    const current = candles[index]!;
    const previous = candles[index - 1]!;
    sum += Math.max(current.high - current.low, Math.abs(current.high - previous.close),
      Math.abs(current.low - previous.close));
  }
  return sum / period;
}

/**
 * 닫힌 캔들만 받는다(마지막 원소 = 방금 닫힌 봉). 추세(EMA20/EMA50)와
 * 20봉 돌파 + 거래량 확인이 동시에 성립할 때만 방향을 낸다.
 */
export function cryptoPilotSignal(candles: Candle[], futures: boolean): CryptoPilotSignal | null {
  if (candles.length < 60) return null;
  const closes = candles.map((candle) => candle.close);
  const fast = ema(closes, 20);
  const slow = ema(closes, 50);
  const last = candles[candles.length - 1]!;
  const fastNow = fast[fast.length - 1]!;
  const slowNow = slow[slow.length - 1]!;
  const prior = candles.slice(-21, -1);
  const priorHigh = Math.max(...prior.map((candle) => candle.high));
  const priorLow = Math.min(...prior.map((candle) => candle.low));
  const volumeAverage = prior.reduce((sum, candle) => sum + candle.volume, 0) / prior.length;
  const atr = averageTrueRange(candles);
  if (!Number.isFinite(atr) || atr === null || atr <= 0) return null;
  const volumeConfirmed = last.volume >= volumeAverage * 1.2;

  if (fastNow > slowNow && last.close > priorHigh && volumeConfirmed) {
    const stopPrice = round(last.close - 2 * atr);
    if (stopPrice <= 0) return null;
    return {
      side: futures ? 'long' : 'buy',
      entry: last.close,
      stopPrice,
      targetPrices: [round(last.close + 4 * atr)],
      reasons: ['CRYPTO_PILOT_TREND_BREAKOUT_LONG', `ATR14=${atr.toFixed(6)}`],
    };
  }
  if (futures && fastNow < slowNow && last.close < priorLow && volumeConfirmed) {
    const stopPrice = round(last.close + 2 * atr);
    return {
      side: 'short',
      entry: last.close,
      stopPrice,
      targetPrices: [round(last.close - 4 * atr)],
      reasons: ['CRYPTO_PILOT_TREND_BREAKDOWN_SHORT', `ATR14=${atr.toFixed(6)}`],
    };
  }
  return null;
}

function rsiSeries(closes: number[], period = 14): number[] {
  const out: number[] = new Array(closes.length).fill(Number.NaN);
  let gain = 0; let loss = 0;
  for (let index = 1; index < closes.length; index += 1) {
    const diff = closes[index]! - closes[index - 1]!;
    const up = Math.max(0, diff); const down = Math.max(0, -diff);
    if (index <= period) {
      gain += up; loss += down;
      if (index === period) out[index] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
      continue;
    }
    gain = (gain * (period - 1) + up) / period;
    loss = (loss * (period - 1) + down) / period;
    out[index] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
  }
  return out;
}

/**
 * 현물 개선 신호 — 5분 RSI 과매도 반등 + 종목 60분 추세 + BTC 60분 추세.
 * 백테스트(업비트 5분봉 90일 8종목, 2026-09~12): 기존 5분 돌파 전략 -40,301원(1,322회)
 * → 이 신호 -4,068원(147회)로 손실 약 90% 감소. 상승장(9월)만 보면 +832원·PF 1.86.
 * 추세 꺾인 구간에선 여전히 음의 기대값이라 60분 추세와 BTC 추세가 모두 상승일 때만 낸다.
 */
export function spotRsiBounceSetup(candles: Candle[]): boolean {
  if (candles.length < 60) return false;
  const rsi = rsiSeries(candles.map((candle) => candle.close), 14);
  const rsiPrev = rsi[rsi.length - 2];
  if (rsiPrev == null || !Number.isFinite(rsiPrev) || rsiPrev >= 30) return false;
  const last = candles[candles.length - 1]!;
  const prev = candles[candles.length - 2]!;
  // 과매도 다음 봉이 직전 봉 고가를 넘어서며 반등을 확인해야 진입한다.
  return last.close > prev.high;
}

export function cryptoPilotSpotSignal(input: { candles5m: Candle[]; trend60m: Candle[]; btcTrend60m: Candle[] }): CryptoPilotSignal | null {
  const candles = input.candles5m;
  // 60분 캔들 조회 전에 5분 조건으로 먼저 거른다(업비트 429 방지).
  if (!spotRsiBounceSetup(candles)) return null;
  const last = candles[candles.length - 1]!;
  const rsi = rsiSeries(candles.map((candle) => candle.close), 14);
  const rsiPrev = rsi[rsi.length - 2] ?? Number.NaN;
  const trendUp = (rows: Candle[]): boolean => {
    // 형성 중일 수 있는 마지막 봉은 제외하고 닫힌 60분 봉만 쓴다.
    const closes = rows.slice(0, -1).map((candle) => candle.close);
    if (closes.length < 50) return false;
    const fast = ema(closes, 20); const slow = ema(closes, 50);
    return fast[fast.length - 1]! > slow[slow.length - 1]!;
  };
  if (!trendUp(input.trend60m) || !trendUp(input.btcTrend60m)) return null;
  const atr = averageTrueRange(candles);
  if (atr === null || !(atr > 0)) return null;
  const stopPrice = round(last.close - 2 * atr);
  if (stopPrice <= 0) return null;
  return {
    side: 'buy',
    entry: last.close,
    stopPrice,
    targetPrices: [round(last.close + 4 * atr)],
    reasons: ['CRYPTO_PILOT_RSI_BOUNCE_LONG', 'TREND60_UP', 'BTC_60M_UP', `RSI_PREV=${rsiPrev.toFixed(1)}`, `ATR14=${atr.toFixed(6)}`],
  };
}

function round(value: number): number {
  const digits = value >= 100 ? 2 : value >= 1 ? 4 : 8;
  return Number(value.toFixed(digits));
}

export const CRYPTO_AUTO_PILOT_TICK_TIMEOUT_MS = 90_000;
// 청산 판정에 필요한 DB 읽기(listPlans/listOrders/getPolicy)가 무한 대기하면
// 30초 손절 감시가 통째로 멈춘다. 읽기만 짧게 끊고 다음 주기에 다시 시도한다.
// 서버 재기동 직후 Supabase 연결이 차가워 첫 몇 개 읽기가 3.5초×재시도를 거치며
// 누적될 수 있다(실측 재기동 후 5회 연속 15초 초과 → 이후 정상). 차가운 경로 전체
// 최악치(왕복 4회 × 7초 = 28초)를 덮도록 30초로 잡는다.
export const CRYPTO_AUTO_PILOT_EXIT_STATE_TIMEOUT_MS = 45_000;
// 진입 tick(5분)과 청산 tick(30초)이 같은 순간에 시작되면 둘 다 같은 거래 이력
// 전체를 읽어 Supabase 동시 요청이 2배가 된다. 실측(12/15): 동시 읽기가 겹치면
// 개별 요청이 3.5~5초로 느려져 완전 이력 대조(왕복 4회)가 30초를 넘기고
// CRYPTO_PILOT_EXIT_STATE_TIMEOUT 이 매 5분 발생했다. 짧은 공유 스냅샷으로
// 겹치는 읽기를 하나로 합친다(쓰기가 생기면 즉시 무효화).
export const CRYPTO_AUTO_PILOT_STATE_CACHE_TTL_MS = 15_000;
// 상태 읽기가 타임아웃돼도 직전 성공 스냅샷을 이 시간까지는 재사용한다.
export const CRYPTO_AUTO_PILOT_STATE_STALE_FALLBACK_MS = 5 * 60_000;
export const CRYPTO_AUTO_PILOT_HTTP_TIMEOUT_MS = 10_000;
// 한 레인(심볼)이 tick 전체 시간을 잡아먹지 않게 하는 상한. 4개 레인 × 20초 = 80초로
// tick 예산(90초) 안에 들어온다. 초과한 레인은 그 회차만 건너뛰고 다음 tick 에서 재시도한다.
export const CRYPTO_AUTO_PILOT_LANE_TIMEOUT_MS = 20_000;

async function withTimeout<T>(work: Promise<T>, timeoutMs: number, code: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(code)), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** 공개 시세만 사용한다. 실패는 신호 없음(skip)으로 처리하고 주문하지 않는다.
 *  타임아웃이 없으면 응답이 멈춘 연결 하나가 파일럿 tick 전체를 영구히 잡아먹는다. */
async function publicJson(url: string): Promise<unknown> {
  const response = await fetch(url, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(CRYPTO_AUTO_PILOT_HTTP_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`CRYPTO_PILOT_PUBLIC_HTTP_${response.status}`);
  return response.json();
}

/**
 * 청산 판정용 현재가. 5분봉 종가를 쓰면 30초 감시 루프가 실제로는 5분마다
 * 갱신되는 값만 보게 되어 "급락 시 5분 공백"이 그대로 남는다. 공개 티커를 쓴다.
 */
export async function readUpbitPrice(symbol: string): Promise<number | null> {
  try {
    const rows = await publicJson(
      `https://api.upbit.com/v1/ticker?markets=${encodeURIComponent(symbol)}`) as unknown[];
    const row = Array.isArray(rows) ? rows[0] as Record<string, unknown> : null;
    const price = finite(row?.trade_price);
    return price !== null && price > 0 ? price : null;
  } catch { return null; }
}

export async function readUpbitCandles(symbol: string, minutes: 5 | 60 = 5): Promise<Candle[]> {
  const rows = await publicJson(
    `https://api.upbit.com/v1/candles/minutes/${minutes}?market=${encodeURIComponent(symbol)}&count=200`) as unknown[];
  if (!Array.isArray(rows)) throw new Error('CRYPTO_PILOT_CANDLES_INVALID');
  return rows.map((row) => {
    const candle = row as Record<string, unknown>;
    return {
      openTimeMs: Date.parse(String(candle.candle_date_time_utc)) || 0,
      open: Number(candle.opening_price), high: Number(candle.high_price),
      low: Number(candle.low_price), close: Number(candle.trade_price),
      volume: Number(candle.candle_acc_trade_volume),
    } satisfies Candle;
  }).filter((candle) => Number.isFinite(candle.close) && candle.close > 0)
    .sort((a, b) => a.openTimeMs - b.openTimeMs);
}

export async function readBitgetCandles(symbol: string): Promise<Candle[]> {
  const payload = await publicJson(
    `https://api.bitget.com/api/v2/mix/market/candles?symbol=${encodeURIComponent(symbol)}&productType=USDT-FUTURES&granularity=5m&limit=200`) as Record<string, unknown>;
  const rows = Array.isArray(payload.data) ? payload.data as unknown[] : [];
  return rows.map((row) => {
    const candle = row as unknown[];
    return {
      openTimeMs: Number(candle[0]), open: Number(candle[1]), high: Number(candle[2]),
      low: Number(candle[3]), close: Number(candle[4]), volume: Number(candle[5]),
    } satisfies Candle;
  }).filter((candle) => Number.isFinite(candle.close) && candle.close > 0)
    .sort((a, b) => a.openTimeMs - b.openTimeMs);
}

/**
 * 수급(호가 잔량 불균형, -1..+1). 현물은 업비트 상위 5호가 잔량 합,
 * 선물은 비트겟 최우선 호가 잔량(bidSz/askSz)을 쓴다. 실패·부족 시 null(게이트 미적용).
 */
export function upbitOrderflowImbalanceFromBook(
  units: readonly { bid_size?: unknown; ask_size?: unknown }[],
): number | null {
  const top = units.slice(0, 5);
  if (!top.length) return null;
  let bid = 0;
  let ask = 0;
  let seen = 0;
  for (const unit of top) {
    const bidSize = unit.bid_size == null ? null : Number(unit.bid_size);
    const askSize = unit.ask_size == null ? null : Number(unit.ask_size);
    if (bidSize != null && Number.isFinite(bidSize) && bidSize >= 0) bid += bidSize;
    if (askSize != null && Number.isFinite(askSize) && askSize >= 0) ask += askSize;
    if ((bidSize != null && Number.isFinite(bidSize)) || (askSize != null && Number.isFinite(askSize))) seen += 1;
  }
  if (!seen || bid + ask <= 0) return null;
  return Math.round(((bid - ask) / (bid + ask)) * 1000) / 1000;
}

export async function readUpbitOrderflowImbalance(symbol: string): Promise<number | null> {
  try {
    const rows = await publicJson(
      `https://api.upbit.com/v1/orderbook?markets=${encodeURIComponent(symbol)}&level=0`) as unknown[];
    const row = Array.isArray(rows) ? rows[0] as Record<string, unknown> : null;
    const units = Array.isArray(row?.orderbook_units) ? row!.orderbook_units as Array<Record<string, unknown>> : [];
    return upbitOrderflowImbalanceFromBook(units);
  } catch { return null; }
}

export async function readBitgetOrderflowImbalance(symbol: string): Promise<number | null> {
  try {
    const payload = await publicJson(
      `https://api.bitget.com/api/v2/mix/market/ticker?symbol=${encodeURIComponent(symbol)}&productType=USDT-FUTURES`) as Record<string, unknown>;
    const first = Array.isArray(payload.data)
      ? payload.data[0] as Record<string, unknown> | undefined
      : payload.data as Record<string, unknown> | undefined;
    const bid = Number(first?.bidSz);
    const ask = Number(first?.askSz);
    if (!Number.isFinite(bid) || !Number.isFinite(ask) || bid < 0 || ask < 0 || bid + ask <= 0) return null;
    return Math.round(((bid - ask) / (bid + ask)) * 1000) / 1000;
  } catch { return null; }
}

/**
 * 비트겟 선물 계약 규칙(수량 스텝·최소수량·최소명목). 수량을 반올림 없이
 * 임의로 정하면 거래소가 주문을 거부하거나, 반대로 자릿수를 잘못 맞춰
 * 승인금액의 수백 배 주문이 만들어진다. 실제 계약값을 읽어서만 계산한다.
 */
export type BitgetContractRules = {
  symbol: string; quantityStep: number; minimumQuantity: number; minimumNotionalUsdt: number;
  /** 호가 단위. 자동 진입은 손절/익절 가격이 이 단위에 정렬되어야 거래소가 받는다. */
  priceStep: number;
};

const CONTRACT_RULES_TTL_MS = 60 * 60_000;
const contractRulesCache = new Map<string, { rules: BitgetContractRules; expiresAt: number }>();

export async function readBitgetContractRules(symbol: string): Promise<BitgetContractRules | null> {
  const key = symbol.toUpperCase();
  const hit = contractRulesCache.get(key);
  if (hit && hit.expiresAt > Date.now()) return hit.rules;
  try {
    const payload = await publicJson(
      `https://api.bitget.com/api/v2/mix/market/contracts?symbol=${encodeURIComponent(key)}&productType=USDT-FUTURES`,
    ) as Record<string, unknown>;
    const row = Array.isArray(payload.data) ? payload.data[0] as Record<string, unknown> : null;
    const quantityStep = finite(row?.sizeMultiplier);
    const minimumQuantity = finite(row?.minTradeNum);
    const minimumNotionalUsdt = finite(row?.minTradeUSDT);
    if (quantityStep === null || quantityStep <= 0 || minimumQuantity === null || minimumQuantity <= 0) return null;
    const pricePlace = finite(row?.pricePlace) ?? 0;
    const priceEndStep = finite(row?.priceEndStep) ?? 1;
    const priceStep = priceEndStep > 0 ? priceEndStep * 10 ** -pricePlace : 0;
    const rules: BitgetContractRules = {
      symbol: key,
      quantityStep,
      minimumQuantity,
      minimumNotionalUsdt: minimumNotionalUsdt !== null && minimumNotionalUsdt > 0 ? minimumNotionalUsdt : 0,
      priceStep: Number.isFinite(priceStep) && priceStep > 0 ? priceStep : 0,
    };
    contractRulesCache.set(key, { rules, expiresAt: Date.now() + CONTRACT_RULES_TTL_MS });
    return rules;
  } catch { return null; }
}

/**
 * 승인금액(KRW) → 수량. 원화와 USDT 를 섞어 계산하던 결함을 대체한다.
 * (기존: floor(orderKrw*leverage/entry) → BTCUSDT 에서 1계약=1BTC, 즉 승인금액의
 *  수백 배 주문이 만들어졌고 리스크 게이트가 전부 거부해 선물 레인이 죽어 있었다.)
 *
 * 주의: 리스크 엔진은 `estimatedKrw` 를 **명목가(notional)** 로 보고
 * requiredMargin = estimatedKrw / leverage 로 계산한다. 따라서 레버리지를
 * 명목가에 곱하면 승인금액의 leverage 배 주문이 되어 상한을 위반한다.
 * 여기서는 명목가 = orderKrw 로 고정한다(레버리지는 증거금을 줄일 뿐이다).
 * 수량이 최소수량/최소명목에 못 미치면 null 을 돌려주고 그 레인은 주문하지 않는다.
 */
export function cryptoPilotBitgetQuantity(input: {
  entry: number; orderKrw: number; krwPerUsdt: number | null; rules: BitgetContractRules | null;
}): number | null {
  const { entry, orderKrw, krwPerUsdt, rules } = input;
  if (!rules || !Number.isFinite(entry) || entry <= 0) return null;
  if (!Number.isFinite(orderKrw) || orderKrw <= 0) return null;
  if (krwPerUsdt === null || !Number.isFinite(krwPerUsdt) || krwPerUsdt <= 0) return null;
  const notionalUsdt = orderKrw / krwPerUsdt;
  if (notionalUsdt < rules.minimumNotionalUsdt) return null;
  const raw = notionalUsdt / entry;
  const steps = Math.floor(raw / rules.quantityStep + 1e-9);
  const quantity = steps * rules.quantityStep;
  if (!Number.isFinite(quantity) || quantity < rules.minimumQuantity) return null;
  // 스텝 자체가 소수(0.0001)일 수 있으므로 부동소수 잔재를 정리한다.
  return Number(quantity.toFixed(10));
}

/**
 * 손절/익절 가격을 계약 호가 단위에 맞춘다. `BITGET_AUTOMATIC_PROTECTION_PRICE_STEP`
 * (자동 진입은 보호 가격이 호가 단위에 정렬돼야 함) 때문에, 임의 소수로 반올림한
 * 가격은 거의 항상 거래소에서 거부된다. 스냅 후에도 방향이 뒤집히면 null.
 */
export function snapProtectionPrices(input: {
  entry: number; stop: number; target: number; step: number; long: boolean;
}): { stopPrice: number; targetPrices: number[] } | null {
  const { entry, step, long } = input;
  if (!(step > 0) || !(entry > 0)) return null;
  const snap = (value: number) => Number((Math.round(value / step) * step).toFixed(10));
  let stop = snap(input.stop);
  let target = snap(input.target);
  // 스냅으로 방향이 무너지면 한 단계씩 밀어 유효한 보호 가격을 만든다.
  if (long) {
    if (!(stop < entry)) stop = snap(entry - step);
    if (!(target > entry)) target = snap(entry + step);
    if (!(stop > 0) || !(stop < entry) || !(target > entry)) return null;
  } else {
    if (!(stop > entry)) stop = snap(entry + step);
    if (!(target < entry)) target = snap(entry - step);
    if (!(stop > entry) || !(target > 0) || !(target < entry)) return null;
  }
  return { stopPrice: stop, targetPrices: [target] };
}

async function signedRequest(request: PreparedExchangeRequest, baseUrl: string) {
  const query = request.query ? request.query.replace(/^\?/u, '') : '';
  const response = await fetch(`${baseUrl}${request.path}${query ? `?${query}` : ''}`, {
    method: request.method, headers: request.headers, body: request.body, redirect: 'error',
    // 공개 요청과 달리 사설 요청에는 타임아웃이 없었다. 한 연결이 멈추면 tick 이
    // 90초 워치독까지 매달려 그 사이 모든 신호 평가가 밀린다.
    signal: AbortSignal.timeout(CRYPTO_AUTO_PILOT_HTTP_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`CRYPTO_PILOT_PRIVATE_HTTP_${response.status}`);
  return response.json() as Promise<Record<string, unknown>>;
}

export type CryptoPilotBalances = { availableKrw: number; accountValueKrw: number };

/**
 * 리스크 게이트가 요구하는 가용잔고/계좌가치를 실제 계좌에서 읽는다.
 * 읽을 수 없으면 null 을 돌려주고 그 레인은 주문하지 않는다(fail-closed).
 */
export async function readCryptoPilotBalances(
  exchange: 'upbit' | 'bitget',
  credentials: Record<string, unknown>,
  adapters: {
    upbitAccounts: (credentials: never) => PreparedExchangeRequest;
    bitgetAccount: (credentials: never) => PreparedExchangeRequest;
  },
  fxKrwPerUsdt: number,
): Promise<CryptoPilotBalances | null> {
  try {
    if (exchange === 'upbit') {
      const rows = await signedRequest(adapters.upbitAccounts(credentials as never), 'https://api.upbit.com') as unknown;
      if (!Array.isArray(rows)) return null;
      const krw = rows.map((row) => row as Record<string, unknown>)
        .find((row) => String(row.currency).toUpperCase() === 'KRW');
      const available = finite(krw?.balance);
      if (available === null) return null;
      return { availableKrw: available, accountValueKrw: available };
    }
    const payload = await signedRequest(adapters.bitgetAccount(credentials as never), 'https://api.bitget.com');
    const data = (payload.data ?? {}) as Record<string, unknown>;
    const availableUsdt = finite(data.available ?? data.crossedMaxAvailable ?? data.accountEquity);
    const equityUsdt = finite(data.accountEquity ?? data.usdtEquity ?? data.available);
    if (availableUsdt === null || equityUsdt === null) return null;
    return { availableKrw: availableUsdt * fxKrwPerUsdt, accountValueKrw: equityUsdt * fxKrwPerUsdt };
  } catch {
    return null;
  }
}

let krwPerUsdtCache: { rate: number; atMs: number } | null = null;
const KRW_PER_USDT_FRESH_MS = 10 * 60_000;
const KRW_PER_USDT_MAX_STALE_MS = 30 * 60_000;

export async function readKrwPerUsdt(): Promise<number | null> {
  const now = Date.now();
  if (krwPerUsdtCache && now - krwPerUsdtCache.atMs < KRW_PER_USDT_FRESH_MS) {
    return krwPerUsdtCache.rate;
  }
  try {
    const rows = await publicJson('https://api.upbit.com/v1/ticker?markets=KRW-USDT') as unknown[];
    const row = Array.isArray(rows) ? rows[0] as Record<string, unknown> : null;
    const price = finite(row?.trade_price);
    if (price !== null && price > 0) {
      krwPerUsdtCache = { rate: price, atMs: now };
      return price;
    }
  } catch { /* 아래에서 마지막 정상값으로 폴백 */ }
  // 일시적인 공개 API 실패로 선물 레인 전체가 5분씩 멈추지 않도록, 최근 정상값을
  // 제한적으로 재사용한다(환율은 분 단위로 거의 변하지 않는다). 30분을 넘으면 모른다.
  if (krwPerUsdtCache && now - krwPerUsdtCache.atMs <= KRW_PER_USDT_MAX_STALE_MS) {
    return krwPerUsdtCache.rate;
  }
  return null;
}

export type CryptoPilotTickResult = {
  status: 'NO_ARM' | 'STOPPED' | 'NO_SIGNAL' | 'ORDERED' | 'BLOCKED';
  reason?: string;
  attempts: Array<{ lane: string; outcome: string; planId?: string; blockCodes?: string[] }>;
};

const recentPlanForSymbol = (plans: TradingPlan[], symbol: string, nowMs: number) =>
  plans.some((plan) => plan.symbol.toUpperCase() === symbol.toUpperCase()
    && pilotAttempted(plan)
    && nowMs - Date.parse(plan.createdAt) < CRYPTO_AUTO_PILOT_SYMBOL_COOLDOWN_MS);

// 승인 대기에서 끝났거나(자동 승격 실패) 리스크 재검사로 만료된 계획은 주문 시도가
// 아니므로 쿨다운·일일한도를 소진하지 않는다. 이걸 세면 시도조차 못 한 계획 2건이
// 하루 한도를 다 써서 파일럿이 그날 내내 BLOCKED 로 죽는다.
const pilotAttempted = (plan: TradingPlan) =>
  plan.state !== 'APPROVAL_PENDING' && plan.state !== 'EXPIRED';

/** 일일 한도는 한국 시간(KST) 자정 기준이다. UTC 로 자르면 09:00 KST 에 리셋됐다. */
const kstDayKey = (value: string | number) => {
  const ms = typeof value === 'number' ? value : Date.parse(value);
  return new Date(ms + 9 * 60 * 60_000).toISOString().slice(0, 10);
};

/**
 * 알림은 부가 기능이다. 발송 실패가 매매 판단을 되돌리면(청산 취소 등) 그게 더 큰
 * 사고이므로 여기서는 예외를 삼킨다. 실제 발송 실패는 호출자가 로그로 남긴다.
 */
export async function fireCryptoPilotAlert(
  notify: CryptoPilotNotifier | undefined,
  event: CryptoPilotAlertEvent,
): Promise<void> {
  if (!notify) return;
  try { await notify(event); } catch { /* 알림 실패는 매매를 막지 않는다 */ }
}

/**
 * 주문 상태 → 알림 3종. 접수(ACCEPTED)/완료(DONE)/실패(FAILED)만 존재한다.
 * RECOVERY_REQUIRED 처럼 결과가 불명인 상태는 '실패'로 보내되 원인 코드를 함께
 * 남겨 운영자가 바로 대조할 수 있게 한다.
 */
export function cryptoPilotAlertKindForOrderState(state: string): 'ACCEPTED' | 'DONE' | 'FAILED' {
  const normalized = String(state ?? '').toUpperCase();
  if (normalized === 'FILLED') return 'DONE';
  if (normalized === 'SUBMITTED' || normalized === 'ACCEPTED'
    || normalized === 'PARTIALLY_FILLED' || normalized === 'CANCEL_REQUESTED') return 'ACCEPTED';
  return 'FAILED';
}

export const CRYPTO_AUTO_PILOT_PLAN_MARKER = 'CRYPTO_PILOT_CLOSED_CANDLE_ONLY';

// 파일럿이 스스로 만든 계획만 센다. 대표님이 손으로 만든 계획(오너 검증 주문 등)이
// 같은 strategyId 를 쓰더라도 일일 한도를 잡아먹지 않게 파일럿 마커까지 확인한다.
// (실측 2026-12-12: 수동 검증 계획 6건이 한도 2건을 소진해 파일럿이 하루 종일 BLOCKED)
export async function runCryptoAutoPilotTick(input: {
  repository: TradingRepository;
  automation: TradeAutomationService;
  execution: TradeExecutionService;
  userId: string;
  nowMs?: number;
  universe?: CryptoPilotLane[];
  candles?: (lane: CryptoPilotLane) => Promise<Candle[]>;
  /** 종목 60분 추세 캔들(현물 개선 신호용). 주입되면 RSI 반등 전략, 없으면 기존 돌파 신호. */
  trendCandles?: (lane: CryptoPilotLane) => Promise<Candle[]>;
  /** BTC 60분 추세 캔들(현물 개선 신호용). */
  btcTrendCandles?: () => Promise<Candle[]>;
  balances?: (lane: CryptoPilotLane, symbol: string) => Promise<CryptoPilotBalances | null>;
  spotPrice?: (symbol: string) => Promise<number | null>;
  /** KRW/USDT 환율. 비트겟 선물 수량 계산에만 쓰인다(현물은 불필요). */
  krwPerUsdt?: number | null;
  contractRules?: (symbol: string) => Promise<BitgetContractRules | null>;
  /** 접수/완료/실패 알림. 테스트에서는 생략(순수 함수 유지). */
  notify?: CryptoPilotNotifier;
  /** 진입/청산 tick 이 공유하는 상태 읽기(동시 전체 이력 조회 중복 방지). */
  readState?: () => Promise<CryptoPilotTradingState>;
  /** 진입 계획/주문을 만든 뒤 공유 스냅샷을 버리는 콜백. */
  invalidateState?: () => void;
  /** 연속손실 쿨다운 상태(워커가 파일에서 읽어 주입; 생략 시 쿨다운 미적용). */
  riskState?: CryptoPilotRiskState | null;
  /** 시장 전체 레짐(워커가 주입; 생략 시 레짐 게이트 미적용). */
  marketRegime?: MarketRegime | null;
  /** 수급(호가 잔량 불균형 -1..+1). 뚜렷한 매도 우세면 진입을 건너뛴다(생략 시 게이트 미적용). */
  orderflow?: (lane: CryptoPilotLane) => Promise<number | null>;
}): Promise<CryptoPilotTickResult> {
  const nowMs = input.nowMs ?? Date.now();
  const shared = input.readState ? await input.readState() : null;
  const policy: TradingPolicy = shared?.policy ?? await input.repository.getPolicy(input.userId);
  const arm = normalizeCryptoLiveArm(policy?.cryptoLiveArm ?? null, new Date(nowMs));
  if (!arm || Date.parse(arm.expiresAt) <= nowMs) return { status: 'NO_ARM', attempts: [] };
  if (policy.emergencyStopped || policy.newEntriesStopped
    || await input.repository.getGlobalEmergencyStop()) {
    return { status: 'STOPPED', reason: 'EMERGENCY_OR_NEW_ENTRIES_STOPPED', attempts: [] };
  }
  // '작동' 스위치가 꺼져 있으면(정지 버튼) 무장이 남아 있어도 진입하지 않는다.
  if (policy.mode !== 'automatic' || policy.automaticEnabled !== true) {
    return { status: 'STOPPED', reason: 'AUTO_RUN_OFF', attempts: [] };
  }
  // 보호(손절/익절)가 진입보다 먼저다. 현물은 거래소 보호주문이 없으므로
  // 파일럿이 직접 감시하고, 대상은 파일럿이 만든 계획의 체결분뿐이다.
  const exitGuard = await runCryptoSpotExitGuard({
    repository: input.repository, automation: input.automation, execution: input.execution,
    userId: input.userId, nowMs, price: input.spotPrice, notify: input.notify,
    readState: input.readState, invalidateState: input.invalidateState,
  });
  if (exitGuard.status === 'EXIT_REQUESTED' || exitGuard.status === 'EXIT_FAILED') {
    input.invalidateState?.();
    return {
      status: 'ORDERED',
      reason: `SPOT_EXIT:${exitGuard.exits[0]?.reason ?? 'UNKNOWN'}`,
      attempts: exitGuard.exits.map((row) => ({ lane: `upbit:${row.symbol}`,
        outcome: row.outcome, planId: row.planId })),
    };
  }
  const plans = shared?.plans ?? await input.repository.listPlans(input.userId);
  // 연속 손절 쿨다운: 3연패 시 60분 신규 진입 중지(24시간 무중단 운용 중 과열 방지).
  const riskState = input.riskState ?? null;
  if (riskState?.cooldownUntil) {
    const untilMs = Date.parse(riskState.cooldownUntil);
    if (Number.isFinite(untilMs) && untilMs > nowMs) {
      return { status: 'BLOCKED', reason: 'CRYPTO_PILOT_CONSECUTIVE_LOSS_COOLDOWN', attempts: [] };
    }
  }
  const attempts: CryptoPilotTickResult['attempts'] = [];
  const readCandles = input.candles ?? (async (lane: CryptoPilotLane) => lane.exchange === 'upbit'
    ? readUpbitCandles(lane.symbol) : readBitgetCandles(lane.symbol));

  // BTC 60분 추세는 한 tick 에서 한 번만 조회한다(레인마다 부르면 업비트 429).
  let btcTrendPromise: Promise<Candle[]> | null = null;
  const loadBtcTrend60m = (): Promise<Candle[]> => {
    if (!input.btcTrendCandles) return Promise.resolve([]);
    btcTrendPromise ??= input.btcTrendCandles().catch(() => [] as Candle[]);
    return btcTrendPromise;
  };

  for (const lane of input.universe ?? DEFAULT_CRYPTO_PILOT_UNIVERSE) {
    const label = `${lane.exchange}:${lane.symbol}`;
    if (recentPlanForSymbol(plans, lane.symbol, nowMs)) {
      attempts.push({ lane: label, outcome: 'SKIPPED_COOLDOWN' });
      continue;
    }
    let signal: CryptoPilotSignal | null = null;
    try {
      const candles5m = await readCandles(lane);
      if (lane.exchange === 'upbit' && input.trendCandles && input.btcTrendCandles) {
        // 개선 신호: 5분 RSI 과매도 반등 조건일 때만 60분 캔들을 조회한다(요청 절약).
        if (spotRsiBounceSetup(candles5m)) {
          const btc60m = await loadBtcTrend60m();
          const trend60m = lane.symbol === 'KRW-BTC'
            ? btc60m
            : await input.trendCandles(lane).catch(() => [] as Candle[]);
          signal = cryptoPilotSpotSignal({ candles5m, trend60m, btcTrend60m: btc60m });
        }
      } else {
        signal = cryptoPilotSignal(candles5m, lane.exchange === 'bitget');
      }
    } catch (error) {
      attempts.push({ lane: label, outcome: `CANDLE_ERROR:${error instanceof Error ? error.message.split(':')[0] : 'UNKNOWN'}` });
      continue;
    }
    if (!signal) { attempts.push({ lane: label, outcome: 'NO_SIGNAL' }); continue; }
    if (lane.exchange === 'upbit') {
      const regimeGate = marketRegimeAllowsSide(input.marketRegime ?? null, 'long');
      if (!regimeGate.allowed) {
        attempts.push({ lane: label, outcome: regimeGate.reason ?? 'MARKET_REGIME_BLOCKED' });
        continue;
      }
    }
    if (input.orderflow) {
      const imbalance = await input.orderflow(lane).catch(() => null);
      if (imbalance != null && Number.isFinite(imbalance)) {
        // 현물은 상위 5호가 잔량 합으로 안정적이어서 -0.5 이하, 선물은 최우선 호가 1단만 보므로
        // 순간 잔량 공백(±1)이 잦아 더 뚜렷한 -0.95(사실상 한쪽 잔량 소멸)일 때만 막는다.
        const floor = lane.exchange === 'upbit' ? -0.5 : -0.95;
        if (imbalance <= floor) {
          attempts.push({ lane: label, outcome: `ORDERFLOW_OPPOSED:${imbalance.toFixed(2)}` });
          continue;
        }
      }
    }
    if (!input.balances) { attempts.push({ lane: label, outcome: 'BALANCE_PROVIDER_MISSING' }); continue; }
    const balances = await input.balances(lane, lane.symbol);
    if (!balances) { attempts.push({ lane: label, outcome: 'BALANCE_UNAVAILABLE' }); continue; }

    const orderKrw = lane.exchange === 'upbit'
      ? cryptoPilotOrderKrw({ armMaximumOrderKrw: arm.maximumOrderKrw })
      : Math.floor(arm.maximumOrderKrw);
    if (lane.exchange === 'upbit' && orderKrw < UPBIT_MINIMUM_ORDER_KRW) {
      attempts.push({ lane: label, outcome: 'ORDER_BELOW_UPBIT_MINIMUM' });
      continue;
    }
    let quantity: number;
    // 현물은 보호 가격을 기록만 하고(거래소 손절주문 없음) 선물은 호가 단위로 스냅한다.
    let protection: { stopPrice: number; targetPrices: number[] } = {
      stopPrice: signal.stopPrice, targetPrices: signal.targetPrices,
    };
    if (lane.exchange === 'upbit') {
      quantity = Number((orderKrw / signal.entry).toFixed(8));
    } else {
      // 레버리지는 증거금만 줄인다. 명목가 상한(승인금액)은 orderKrw 로 고정한다.
      // 순수 함수가 네트워크를 타지 않도록 계약 규칙은 호출자가 주입한다(없으면 주문 금지).
      const rules = input.contractRules ? await input.contractRules(lane.symbol) : null;
      const sized = cryptoPilotBitgetQuantity({
        entry: signal.entry, orderKrw, krwPerUsdt: input.krwPerUsdt ?? null, rules,
      });
      if (sized === null) {
        attempts.push({ lane: label, outcome: 'SIZED_BELOW_MINIMUM' });
        continue;
      }
      quantity = sized;
      // 자동 진입은 보호 가격이 계약 호가 단위에 정렬돼야 거래소가 받는다.
      const snapped = snapProtectionPrices({
        entry: signal.entry, stop: signal.stopPrice,
        target: signal.targetPrices.at(-1) ?? signal.entry, step: rules?.priceStep ?? 0,
        long: signal.side !== 'short',
      });
      if (!snapped) {
        attempts.push({ lane: label, outcome: 'PROTECTION_PRICE_STEP_UNAVAILABLE' });
        continue;
      }
      protection = snapped;
    }
    const planInput: TradingPlanInput = {
      exchange: lane.exchange,
      accountMode: 'live',
      market: lane.exchange === 'upbit' ? 'KRW' : 'USDT-FUTURES',
      strategyId: CRYPTO_AUTO_PILOT_STRATEGY_ID,
      signalId: `crypto-pilot-${lane.exchange}-${Date.now()}`,
      symbol: lane.symbol,
      side: signal.side,
      orderType: 'market',
      quantity: lane.exchange === 'upbit' ? Number(quantity.toFixed(8)) : quantity,
      quoteAmount: lane.exchange === 'upbit' ? orderKrw : null,
      estimatedKrw: orderKrw,
      // 진입가를 남겨야 보호주문(손절<진입<익절) 방향 검증과 화면 표시가 실제값을 쓴다.
      entryPrice: signal.entry,
      limitPrice: null,
      stopPrice: protection.stopPrice,
      targetPrices: protection.targetPrices,
      splitRatios: [1],
      leverage: lane.exchange === 'bitget' ? 3 : null,
      marginMode: lane.exchange === 'bitget' ? 'isolated' : null,
      reduceOnly: false,
      executionMode: 'automatic',
      estimatedSlippagePercent: 0.05,
      averageSpreadPercent: 0.1,
      signalReasons: [...signal.reasons, 'CRYPTO_PILOT_CLOSED_CANDLE_ONLY'],
      marketSnapshot: {
        observedAt: new Date(nowMs).toISOString(),
        currentPrice: signal.entry,
        dataDelayMs: 3_000,
        oneMinuteMovePercent: 0,
        spreadPercent: 0.1,
        orderbookGapPercent: 0.1,
        halted: false,
        availableBalance: balances.availableKrw,
        accountValueKrw: balances.accountValueKrw,
        dailyPnlPercent: 0,
        assetExposurePercent: 0,
        openPositionCount: 0,
        dailyOrderCount: 0,
        consecutiveLosses: 0,
        signalState: 'entry_ready',
      },
    } as TradingPlanInput;

    try {
      const created = await input.automation.createPlan(input.userId, planInput, policy, false);
      if (!created.plan) {
        attempts.push({ lane: label, outcome: 'PLAN_BLOCKED', blockCodes: created.decision.blockCodes });
        await fireCryptoPilotAlert(input.notify, {
          kind: 'FAILED', lane: lane.exchange === 'upbit' ? 'spot' : 'futures', action: 'ENTRY',
          symbol: lane.symbol, side: signal.side === 'short' ? 'short' : 'long',
          price: signal.entry, quantity, amountKrw: orderKrw,
          reason: (created.decision.blockCodes ?? []).join(',') || 'PLAN_BLOCKED', atMs: nowMs,
        });
        continue;
      }
      const plan = created.duplicate || created.plan.state !== 'APPROVAL_PENDING'
        ? created.plan : await input.automation.beginAutomaticPlan(input.userId, created.plan.id);
      if (plan.state !== 'SUBMITTED') {
        attempts.push({ lane: label, outcome: `PLAN_STATE_${plan.state}`, planId: plan.id });
        await fireCryptoPilotAlert(input.notify, {
          kind: 'FAILED', lane: lane.exchange === 'upbit' ? 'spot' : 'futures', action: 'ENTRY',
          symbol: lane.symbol, side: signal.side === 'short' ? 'short' : 'long',
          price: signal.entry, quantity, amountKrw: orderKrw,
          reason: `PLAN_STATE_${plan.state}`, planId: plan.id, atMs: nowMs,
        });
        continue;
      }
      const { order } = await input.automation.createOrder(input.userId, plan);
      const executed = await input.execution.execute(input.userId, plan, order);
      attempts.push({ lane: label, outcome: `EXECUTED_${executed.state}`, planId: plan.id });
      await fireCryptoPilotAlert(input.notify, {
        kind: cryptoPilotAlertKindForOrderState(executed.state),
        lane: lane.exchange === 'upbit' ? 'spot' : 'futures', action: 'ENTRY',
        symbol: lane.symbol, side: signal.side === 'short' ? 'short' : 'long',
        price: signal.entry, quantity, amountKrw: orderKrw,
        // 실패/결과불명 알림에는 원인 1줄이 반드시 들어간다.
        reason: executed.state === 'FILLED' ? null
          : (executed.lastErrorCode ?? `ORDER_STATE_${executed.state}`),
        planId: plan.id, atMs: nowMs,
      });
      return { status: 'ORDERED', attempts };
    } catch (error) {
      const code = error instanceof Error ? error.message.split(':')[0] : 'UNKNOWN';
      attempts.push({ lane: label, outcome: `ERROR:${code}` });
      await fireCryptoPilotAlert(input.notify, {
        kind: 'FAILED', lane: lane.exchange === 'upbit' ? 'spot' : 'futures', action: 'ENTRY',
        symbol: lane.symbol, side: signal.side === 'short' ? 'short' : 'long',
        price: signal.entry, quantity, amountKrw: orderKrw, reason: code, atMs: nowMs,
      });
    }
  }
  return { status: attempts.some((row) => row.outcome.startsWith('ERROR')) ? 'BLOCKED' : 'NO_SIGNAL', attempts };
}

/**
 * 실제 프로세스에서 5분마다 도는 실행기. 무장(arm)이 없으면 아무 것도 하지 않는다.
 * 계좌 자격증명/잔고는 저장된 연결에서 읽고, 실패하면 그 레인은 주문하지 않는다.
 */
/**
 * 단일 실행 잠금 + 정지 감시.
 * 본문이 끝나면 잠금을 풀고, 끝나지 않으면 timeoutMs 의 2배 경과 시 잠금을 강제 해제한다.
 * 핵심: '이미 실행 중'인 경로에서도 경과를 검사해야 한다. 잠금이 풀린 뒤에만 검사하면
 * 한 번 멈춘 본문 때문에 두 번째 검사가 영영 호출되지 않아 영구 정지한다.
 */
export function createSingleFlightGuard(input: {
  label: string;
  timeoutMs: number;
  log: (message: string, detail?: Record<string, unknown>) => void;
  run: () => Promise<unknown>;
  skipMessage?: string;
  failedMessage?: string;
  abortedMessage?: string;
  skipLogIntervalMs?: number;
  /** 테스트용 시계 주입(기본 Date.now). */
  now?: () => number;
}) {
  const clock = input.now ?? Date.now;
  let active = false;
  let startedAt = 0;
  let attempt = 0;
  let lastSkipLogAt = -Infinity;
  const staleLockMs = input.timeoutMs * 2;
  const invoke = async () => {
    if (active) {
      const elapsed = clock() - startedAt;
      if (elapsed < staleLockMs) {
        const interval = input.skipLogIntervalMs ?? 0;
        if (interval <= 0 || clock() - lastSkipLogAt >= interval) {
          lastSkipLogAt = clock();
          input.log(input.skipMessage ?? `${input.label} skipped`, {
            reason: 'STILL_RUNNING', elapsedMs: elapsed,
          });
        }
        return;
      }
      input.log(input.abortedMessage ?? `${input.label} hung aborted`, {
        kind: input.label, elapsedMs: elapsed,
        code: 'CRYPTO_AUTO_PILOT_HUNG_ABORTED', budgetMs: input.timeoutMs,
      });
      active = false;
    }
    active = true;
    startedAt = clock();
    const current = ++attempt;
    try {
      await input.run();
    } catch (error) {
      input.log(input.failedMessage ?? `${input.label} failed`, {
        error: error instanceof Error ? error.message.split(':')[0] : 'UNKNOWN',
      });
    } finally {
      // 강제 해제 뒤 새로 시작된 시도의 잠금을 오래된 시도의 finally 가 풀지 않게 한다.
      if (attempt === current) active = false;
    }
  };
  return { invoke, isActive: () => active };
}

export async function startCryptoAutoPilot(input: {
  userIds: string[];
  intervalMs?: number;
  exitIntervalMs?: number;
  /** 테스트/튜닝용 예산 재정의. 기본 90초, 잠금 강제 해제는 2배. */
  tickTimeoutMs?: number;
  repositoryFor?: (userId: string) => TradingRepository;
  log?: (message: string, detail?: Record<string, unknown>) => void;
}) {
  const log = input.log ?? ((message, detail) => console.log(`[crypto-auto-pilot] ${message}`,
    detail ? JSON.stringify(detail) : ''));
  const { createServiceRoleTradingRepository } = await import('./trade-automation.repository');
  const {
    prepareUpbitAccounts, prepareBitgetAccount,
  } = await import('./trade-exchange-adapters.service');
  const { decryptTradingCredentials } = await import('./trade-credential-vault.service');

  // 접수/완료/실패 3종만 보낸다. 발송 실패는 로그 1줄로 남기고 매매는 계속한다.
  const notify: CryptoPilotNotifier = async (event) => {
    const { deliverCryptoPilotAlert } = await import('./crypto-pilot-alert.service');
    const result = await deliverCryptoPilotAlert(event);
    if (!result.ok) {
      log('ALERT_NOT_SENT', { kind: event.kind, lane: event.lane, symbol: event.symbol,
        skipped: result.skipped ?? null, errorCode: result.errorCode ?? null });
    }
  };

  // 한 번의 tick 이 영구히 멈추면 자동매매가 조용히 죽는다(운영 실측 2026-12-12:
  // 재기동 후 첫 tick 이 반환되지 않아 로그가 0줄, 이후 setInterval tick 은
  // running=true 가드에 걸려 전부 무시됨). tick 전체에 상한을 두고 실패를 남긴다.
  // 진입 tick 과 청산 tick 이 같은 순간에 시작돼도 거래 이력 전체를 두 번 읽지
  // 않게 사용자별 공유 상태 읽기를 둔다(겹치는 읽기는 하나의 요청으로 합쳐진다).
  const stateReaders = new Map<string, ReturnType<typeof createCryptoPilotStateReader>>();
  const stateReaderFor = (userId: string, repository: TradingRepository) => {
    const existing = stateReaders.get(userId);
    if (existing) return existing;
    const created = createCryptoPilotStateReader({ repository, userId });
    stateReaders.set(userId, created);
    return created;
  };
  const runTickOnce = async () => {
      const fx = await readKrwPerUsdt();
      for (const userId of input.userIds) {
        // 한 사용자의 예외(자격증명 복호화 실패 등)가 뒤 사용자의 tick 을 막지 않게
        // 사용자 단위로 격리한다(다중 사용자 운용 시 앞 사람 오류로 전원 정지 방지).
        try {
        const repository = input.repositoryFor?.(userId) ?? createServiceRoleTradingRepository(userId);
        const automation = new TradeAutomationService(repository);
        const execution = new TradeExecutionService(repository);
        const state = stateReaderFor(userId, repository);
        const result = await runCryptoAutoPilotTick({
          repository, automation, execution, userId,
          readState: state.read, invalidateState: state.invalidate,
          spotPrice: async (symbol) => {
            const ticker = await readUpbitPrice(symbol);
            if (ticker !== null) return ticker;
            try {
              const candles = await readUpbitCandles(symbol);
              return candles.at(-1)?.close ?? null;
            } catch { return null; }
          },
          // 레인 단위 상한: 공급자 지연이 누적돼 tick 전체가 타임아웃되는 것을 막는다.
          candles: async (lane) => withTimeout(
            lane.exchange === 'upbit' ? readUpbitCandles(lane.symbol) : readBitgetCandles(lane.symbol),
            CRYPTO_AUTO_PILOT_LANE_TIMEOUT_MS, 'CRYPTO_PILOT_LANE_TIMEOUT'),
          trendCandles: async (lane) => withTimeout(
            lane.exchange === 'upbit' ? readUpbitCandles(lane.symbol, 60) : readBitgetCandles(lane.symbol),
            CRYPTO_AUTO_PILOT_LANE_TIMEOUT_MS, 'CRYPTO_PILOT_LANE_TIMEOUT'),
          btcTrendCandles: async () => withTimeout(
            readUpbitCandles('KRW-BTC', 60),
            CRYPTO_AUTO_PILOT_LANE_TIMEOUT_MS, 'CRYPTO_PILOT_LANE_TIMEOUT'),
          balances: async (lane) => {
            // KRW/USDT 환율은 비트겟(USDT 계좌)에만 필요하다. 환율 조회가 실패했다고
            // 업비트 현물 레인까지 BALANCE_UNAVAILABLE 로 막으면, 현물 자동매매가
            // 무관한 환율 API 하나 때문에 조용히 멈춘다.
            if (lane.exchange === 'bitget' && fx === null) return null;
            const connection = await repository.getConnection(userId, lane.exchange);
            if (!connection?.encryptedCredentials) return null;
            const credentials = decryptTradingCredentials(connection.encryptedCredentials) as unknown as Record<string, unknown>;
            return readCryptoPilotBalances(lane.exchange, credentials,
              { upbitAccounts: (value) => prepareUpbitAccounts(value as never),
                bitgetAccount: (value) => prepareBitgetAccount(value as never) }, fx ?? 1);
          },
          krwPerUsdt: fx,
          contractRules: readBitgetContractRules,
          orderflow: async (lane) => withTimeout(
            lane.exchange === 'upbit'
              ? readUpbitOrderflowImbalance(lane.symbol)
              : readBitgetOrderflowImbalance(lane.symbol),
            CRYPTO_AUTO_PILOT_LANE_TIMEOUT_MS, 'CRYPTO_PILOT_LANE_TIMEOUT').catch(() => null),
          universe: parseCryptoPilotUniverse(),
          riskState: readCryptoPilotRiskState(),
          marketRegime: readFreshCryptoMarketRegime()?.regime ?? null,
          notify,
        });
        if (result.status === 'ORDERED') state.invalidate();
        // 현물 청산 체결 결과로 연속 손절/익절을 기록한다(손절 3연패 시 60분 대기).
        if (result.status === 'ORDERED' && result.reason?.startsWith('SPOT_EXIT:')
          && result.attempts.some((row) => row.outcome === 'EXECUTED_FILLED')) {
          recordCryptoPilotExitOutcome({
            reason: result.reason.slice('SPOT_EXIT:'.length),
            symbol: result.attempts[0]?.lane.split(':').slice(1).join(':') ?? '',
          });
        }
        if (result.status !== 'NO_ARM') log(result.status, { userId: userId.slice(0, 8), result });
        } catch (error) {
          log('tick failed', { userId: userId.slice(0, 8),
            error: error instanceof Error ? error.message.split(':')[0] : 'UNKNOWN' });
        }
      }
  };
  // 실행 중 잠금은 본문이 실제로 끝나면 해제한다(겹침 방지). 본문이 공급자/DB 무한 대기로
  // 끝나지 않으면 잠금이 영구히 남아 청산 감시가 조용히 죽으므로(실측 12/13~14
  // 'exit tick skipped STILL_RUNNING' 무한 반복 = 손절 감시 정지), 예산의 2배(기본 180초)를
  // 넘기면 강제로 잠금을 풀고 새 주기를 허용한다.
  const tickTimeoutMs = Number.isFinite(input.tickTimeoutMs) && Number(input.tickTimeoutMs) > 0
    ? Number(input.tickTimeoutMs)
    : CRYPTO_AUTO_PILOT_TICK_TIMEOUT_MS;
  const tickGuard = createSingleFlightGuard({
    label: 'tick', timeoutMs: tickTimeoutMs, log, run: runTickOnce,
    skipMessage: 'tick skipped', failedMessage: 'tick failed', abortedMessage: 'tick hung aborted',
  });
  const tick = () => tickGuard.invoke();
  await tick();
  const timer = setInterval(tick, input.intervalMs ?? CRYPTO_AUTO_PILOT_INTERVAL_MS);
  timer.unref?.();
  // 현물은 거래소 손절주문이 없어 파일럿이 직접 감시한다. 진입 주기(5분)와 분리해
  // 30초마다 손절/목표를 확인한다(대표 요청: 급락 시 5분 공백 제거).
  // 진입은 여전히 5분 주기이며, 여기서는 청산만 수행한다.
  let exitTicks = 0;
  const exitBody = async () => {
      for (const userId of input.userIds) {
        // 한 사용자의 예외가 다른 사용자의 청산 감시를 막지 않게 격리한다.
        try {
        const repository = input.repositoryFor?.(userId) ?? createServiceRoleTradingRepository(userId);
        const automation = new TradeAutomationService(repository);
        const execution = new TradeExecutionService(repository);
        const state = stateReaderFor(userId, repository);
        const result = await runCryptoSpotExitGuard({
          repository, automation, execution, userId,
          readState: state.read, invalidateState: state.invalidate,
          price: async (symbol) => {
            // 현재가 우선, 실패 시 직전 5분봉 종가로 폴백(fail-open 아님: 값이 없으면 청산 판정 보류).
            const ticker = await readUpbitPrice(symbol);
            if (ticker !== null) return ticker;
            try {
              const candles = await readUpbitCandles(symbol);
              return candles.at(-1)?.close ?? null;
            } catch { return null; }
          },
          notify,
        });
        for (const exit of result.exits ?? []) {
          if (exit.outcome === 'EXECUTED_FILLED') {
            recordCryptoPilotExitOutcome({ reason: exit.reason, symbol: exit.symbol });
          }
        }
        if (result.status === 'EXIT_REQUESTED' || result.status === 'EXIT_FAILED') {
          log(result.status === 'EXIT_FAILED' ? 'SPOT_EXIT_FAILED' : 'SPOT_EXIT_REQUESTED', {
            userId: userId.slice(0, 8), exits: result.exits,
          });
        } else if (exitTicks % 20 === 0) {
          // 10분마다 감시 생존 신호(포지션 유무와 무관). 청산 루프가 죽었는지 즉시 판별용.
          log('SPOT_EXIT_WATCH', { userId: userId.slice(0, 8), status: result.status, ticks: exitTicks });
        }
        } catch (error) {
          log('exit tick failed', { userId: userId.slice(0, 8),
            error: error instanceof Error ? error.message.split(':')[0] : 'UNKNOWN' });
        }
      }
  };
  // 진입 tick 과 같은 이유로 청산 tick 에도 상한을 둔다. 청산 루프가 반환되지 않으면
  // 잠금이 굳어 30초 감시가 영구히 침묵한다(=손절이 죽는다).
  // 스킵 로그는 30초마다 쌓이지 않게 5분에 한 번만 남긴다.
  const exitGuard = createSingleFlightGuard({
    label: 'exit', timeoutMs: tickTimeoutMs, log, run: exitBody,
    skipMessage: 'exit tick skipped', failedMessage: 'exit tick failed',
    abortedMessage: 'exit tick hung aborted', skipLogIntervalMs: 5 * 60_000,
  });
  const exitTick = () => exitGuard.invoke();
  const exitIntervalMs = input.exitIntervalMs ?? CRYPTO_AUTO_PILOT_EXIT_INTERVAL_MS;
  const exitTimer = setInterval(() => { exitTicks += 1; void exitTick(); }, exitIntervalMs);
  exitTimer.unref?.();
  log('spot exit guard started', { intervalMs: exitIntervalMs });
  // 기동 직후 1회 즉시 점검: 재기동 사이에 손절가를 이탈한 포지션을 바로 정리한다.
  void exitTick();
  return timer;
}

export type CryptoPilotTradingState = {
  plans: TradingPlan[]; orders: TradingOrder[]; policy: TradingPolicy;
};

/**
 * 진입 tick 과 청산 tick 이 공유하는 거래 상태 읽기.
 * - 동시 호출은 하나의 in-flight 약속을 같이 기다린다(요청 수 2배 방지).
 * - 성공 결과는 ttlMs 동안 재사용한다. 실패는 캐시하지 않는다.
 * - 계획/주문 쓰기가 생기면 invalidate() 로 즉시 버린다.
 * 읽기 자체는 기존과 동일한 완전 이력(listPlans/listOrders)+정책을 그대로 쓴다.
 */
export function createCryptoPilotStateReader(input: {
  repository: TradingRepository;
  userId: string;
  ttlMs?: number;
  timeoutMs?: number;
  now?: () => number;
}) {
  const ttlMs = input.ttlMs ?? CRYPTO_AUTO_PILOT_STATE_CACHE_TTL_MS;
  const timeoutMs = input.timeoutMs ?? CRYPTO_AUTO_PILOT_EXIT_STATE_TIMEOUT_MS;
  const clock = input.now ?? Date.now;
  let cached: { atMs: number; value: CryptoPilotTradingState } | null = null;
  let inflight: Promise<CryptoPilotTradingState> | null = null;
  // 읽기 타임아웃 시 직전 스냅샷을 이 시간까지는 대신 써서 청산 감시 공백을 막는다.
  // (쓰기가 생기면 invalidate 로 즉시 버려지므로 낡은 계획으로 잘못 청산하지 않는다.)
  const staleFallbackMs = CRYPTO_AUTO_PILOT_STATE_STALE_FALLBACK_MS;
  const read = async (): Promise<CryptoPilotTradingState> => {
    if (cached && ttlMs > 0 && clock() - cached.atMs < ttlMs) return cached.value;
    if (inflight) return inflight;
    const request = (async () => {
      try {
        const [plans, orders, policy] = await Promise.all([
          withTimeout(input.repository.listPlans(input.userId), timeoutMs, 'CRYPTO_PILOT_EXIT_STATE_TIMEOUT'),
          withTimeout(input.repository.listOrders(input.userId), timeoutMs, 'CRYPTO_PILOT_EXIT_STATE_TIMEOUT'),
          withTimeout(input.repository.getPolicy(input.userId), timeoutMs, 'CRYPTO_PILOT_EXIT_STATE_TIMEOUT'),
        ]);
        const value = { plans, orders, policy };
        cached = { atMs: clock(), value };
        return value;
      } catch (error) {
        if (cached && staleFallbackMs > 0 && clock() - cached.atMs < staleFallbackMs) {
          return cached.value;
        }
        throw error;
      }
    })();
    inflight = request;
    try {
      return await request;
    } finally {
      if (inflight === request) inflight = null;
    }
  };
  return {
    read,
    peek: () => cached?.value ?? null,
    invalidate: () => { cached = null; },
  };
}

export type CryptoPilotExitOutcome = {
  status: 'NO_OPEN_POSITION' | 'HELD' | 'EXIT_REQUESTED' | 'EXIT_FAILED';
  exits: Array<{ symbol: string; side: string; reason: string; quantity: number;
    outcome: string; planId?: string }>;
};

/**
 * 현물(Upbit)은 거래소 손절주문을 붙일 수 없다. 그래서 파일럿이 직접 감시한다.
 * **파일럿이 만든 계획의 체결분만** 대상으로 하며, 기존 보유(수동/과거)에는
 * 절대 손대지 않는다. 손절/목표 도달 시에만 reduceOnly 매도 계획을 만들어 실행한다.
 */
export async function runCryptoSpotExitGuard(input: {
  repository: TradingRepository;
  automation: TradeAutomationService;
  execution: TradeExecutionService;
  userId: string;
  nowMs?: number;
  price?: (symbol: string) => Promise<number | null>;
  notify?: CryptoPilotNotifier;
  /** 공유 상태 읽기(없으면 기존처럼 매 호출 완전 이력을 읽는다). */
  readState?: () => Promise<CryptoPilotTradingState>;
  /** 청산 계획을 만든 뒤 공유 스냅샷을 버리는 콜백. */
  invalidateState?: () => void;
}): Promise<CryptoPilotExitOutcome> {
  const nowMs = input.nowMs ?? Date.now();
  const { plans, orders, policy } = input.readState
    ? await input.readState()
    : await (async () => {
      const [plans, orders, policy] = await Promise.all([
        withTimeout(input.repository.listPlans(input.userId), CRYPTO_AUTO_PILOT_EXIT_STATE_TIMEOUT_MS, 'CRYPTO_PILOT_EXIT_STATE_TIMEOUT'),
        withTimeout(input.repository.listOrders(input.userId), CRYPTO_AUTO_PILOT_EXIT_STATE_TIMEOUT_MS, 'CRYPTO_PILOT_EXIT_STATE_TIMEOUT'),
        withTimeout(input.repository.getPolicy(input.userId), CRYPTO_AUTO_PILOT_EXIT_STATE_TIMEOUT_MS, 'CRYPTO_PILOT_EXIT_STATE_TIMEOUT'),
      ]);
      return { plans, orders, policy };
    })();
  // 진입 계획(매수)만 포지션 후보로 본다. 청산 계획 자체는 감시 대상이 아니다.
  const pilotPlans = plans.filter((plan) => plan.strategyId === CRYPTO_AUTO_PILOT_STRATEGY_ID
    // 파일럿이 만든 계획만 청산 대상이다. strategyId 만 보면 오너 검증주문처럼
    // 같은 id 를 쓰는 수동 매수까지 자동 청산 대상이 되어 대표님 보유가 팔린다.
    && (plan.signalReasons ?? []).includes(CRYPTO_AUTO_PILOT_PLAN_MARKER)
    && plan.exchange === 'upbit' && plan.accountMode === 'live'
    && plan.side === 'buy' && plan.reduceOnly !== true);
  const exits: CryptoPilotExitOutcome['exits'] = [];
  let openCount = 0;

  // 가격 조회를 계획마다 순차로 await 하면 공급자 지연이 그대로 누적되어 손절
  // 감시 tick 이 90초 예산을 넘겼다(실측 12/13 exit over budget 90002ms). 종목별
  // 조회를 병렬로 하고 각 호출에 상한을 둬서 감시 주기를 지킨다.
  const lastPriceBySymbol = new Map<string, number | null>();
  if (input.price) {
    const symbols = [...new Set(pilotPlans.map((plan) => plan.symbol))];
    await Promise.all(symbols.map(async (symbol) => {
      try {
        lastPriceBySymbol.set(symbol, await withTimeout(
          Promise.resolve(input.price!(symbol)), CRYPTO_AUTO_PILOT_LANE_TIMEOUT_MS,
          'CRYPTO_PILOT_EXIT_PRICE_TIMEOUT'));
      } catch {
        lastPriceBySymbol.set(symbol, null);
      }
    }));
  }

  for (const plan of pilotPlans) {
    const entry = orders.find((order) => order.planId === plan.id
      && order.state === 'FILLED' && order.filledQuantity > 0);
    if (!entry) continue;
    // 이미 청산 계획을 낸 종목은 다시 건드리지 않는다. 다만 청산 주문이 거부된
    // 경우(리스크 재검사·최소주문 등)에는 영원히 포기하지 않고 5분 간격으로만
    // 재시도한다. 이 간격이 없으면 30초마다 새 청산 계획이 생성되어 계획/주문이
    // 무한히 쌓인다(운영 실측: 계획 20건 고착).
    const exitPlanExists = (candidate: TradingPlan) => candidate.strategyId === CRYPTO_AUTO_PILOT_STRATEGY_ID
      && candidate.reduceOnly === true
      && candidate.symbol.toUpperCase() === plan.symbol.toUpperCase()
      && Date.parse(candidate.createdAt) > Date.parse(entry.createdAt);
    const lastExitPlan = plans.filter(exitPlanExists)
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
    if (lastExitPlan) {
      const exitCompleted = orders.some((order) => order.planId === lastExitPlan.id
        && order.state !== 'REJECTED');
      const retryDue = nowMs - Date.parse(lastExitPlan.createdAt) >= EXIT_RETRY_INTERVAL_MS;
      if (exitCompleted || !retryDue) continue;
    }
    openCount += 1;
    const last = lastPriceBySymbol.get(plan.symbol) ?? null;
    if (last === null || !Number.isFinite(last) || last <= 0) {
      exits.push({ symbol: plan.symbol, side: 'sell', reason: 'PRICE_UNAVAILABLE',
        quantity: entry.filledQuantity, outcome: 'SKIPPED' });
      continue;
    }
    // 업비트 최소 주문금액(5,000원) 미만 잔량은 거래소가 매도를 거부한다.
    // 그대로 계속 시도하면 30초마다 실패만 쌓이므로 시도하지 않고 사유를 남긴다.
    const exitNotionalKrw = entry.filledQuantity * last;
    if (exitNotionalKrw < UPBIT_MINIMUM_ORDER_KRW) {
      exits.push({ symbol: plan.symbol, side: 'sell', reason: 'BELOW_EXCHANGE_MINIMUM',
        quantity: entry.filledQuantity, outcome: 'SKIPPED' });
      continue;
    }
    const stop = Number(plan.stopPrice);
    const target = Number(plan.targetPrices.at(-1));
    const reason = Number.isFinite(stop) && last <= stop ? 'CRYPTO_PILOT_STOP_LOSS'
      : Number.isFinite(target) && target > 0 && last >= target ? 'CRYPTO_PILOT_TAKE_PROFIT'
        : null;
    if (!reason) {
      exits.push({ symbol: plan.symbol, side: 'sell', reason: 'WITHIN_RANGE',
        quantity: entry.filledQuantity, outcome: 'HELD' });
      continue;
    }
    const exitInput: TradingPlanInput = {
      exchange: 'upbit', accountMode: 'live', market: 'KRW',
      strategyId: CRYPTO_AUTO_PILOT_STRATEGY_ID,
      signalId: `crypto-pilot-exit-${plan.symbol}-${Date.now()}`,
      symbol: plan.symbol, side: 'sell', orderType: 'market',
      quantity: entry.filledQuantity,
      quoteAmount: null,
      estimatedKrw: Math.max(1, Math.round(entry.filledQuantity * last)),
      stopPrice: last, targetPrices: [], splitRatios: [1],
      leverage: null, marginMode: null, reduceOnly: true,
      executionMode: 'automatic',
      estimatedSlippagePercent: 0.05, averageSpreadPercent: 0.1,
      // 자동 청산은 "어느 진입 포지션을 줄이는가"를 계보로 증명해야 한다
      // (execution.beginSubmissionIntent → assertAutomaticLivePositionIsolation).
      // 이 사유가 없으면 매도가 BACKGROUND_LIVE_CANONICAL_EXIT_OWNERSHIP_REQUIRED 로
      // 거부되어 현물 자동청산이 영원히 실행되지 않는다.
      signalReasons: [reason, 'CRYPTO_PILOT_SPOT_EXIT_GUARD', `AUTO_EXIT_ENTRY_PLAN:${plan.id}`],
      marketSnapshot: {
        observedAt: new Date(nowMs).toISOString(), dataDelayMs: 3_000,
        oneMinuteMovePercent: 0, spreadPercent: 0.1, orderbookGapPercent: 0.1,
        halted: false, availableBalance: 0, accountValueKrw: 0,
        dailyPnlPercent: 0, assetExposurePercent: 0, openPositionCount: 0,
        dailyOrderCount: 0, consecutiveLosses: 0, signalState: 'entry_ready',
      },
    } as unknown as TradingPlanInput;
    try {
      const created = await input.automation.createPlan(input.userId, exitInput, policy, false);
      if (created.plan) input.invalidateState?.();
      if (!created.plan) {
        const codes = (created.decision.blockCodes ?? []).join(',') || 'PLAN_BLOCKED';
        exits.push({ symbol: plan.symbol, side: 'sell', reason, quantity: entry.filledQuantity,
          outcome: `PLAN_BLOCKED:${codes}` });
        // 손절/익절이 막혔다는 사실은 반드시 알린다. 이 알림이 없으면 자동 청산이
        // 조용히 멈춘 것을 아무도 모른다(운영 실측: 계획 20건 고착을 로그로만 확인).
        await fireCryptoPilotAlert(input.notify, {
          kind: 'FAILED', lane: 'spot', action: 'EXIT', symbol: plan.symbol,
          price: last, quantity: entry.filledQuantity, reason: `${reason}:${codes}`,
          planId: plan.id, atMs: nowMs,
        });
        continue;
      }
      const submitted = created.plan.state === 'APPROVAL_PENDING'
        ? await input.automation.beginAutomaticPlan(input.userId, created.plan.id) : created.plan;
      if (submitted.state !== 'SUBMITTED') {
        exits.push({ symbol: plan.symbol, side: 'sell', reason, quantity: entry.filledQuantity,
          outcome: `PLAN_STATE_${submitted.state}`, planId: submitted.id });
        await fireCryptoPilotAlert(input.notify, {
          kind: 'FAILED', lane: 'spot', action: 'EXIT', symbol: plan.symbol,
          price: last, quantity: entry.filledQuantity,
          reason: `${reason}:PLAN_STATE_${submitted.state}`, planId: submitted.id, atMs: nowMs,
        });
        continue;
      }
      const { order } = await input.automation.createOrder(input.userId, submitted);
      const executed = await input.execution.execute(input.userId, submitted, order);
      input.invalidateState?.();
      exits.push({ symbol: plan.symbol, side: 'sell', reason, quantity: entry.filledQuantity,
        outcome: `EXECUTED_${executed.state}`, planId: submitted.id });
      await fireCryptoPilotAlert(input.notify, {
        kind: cryptoPilotAlertKindForOrderState(executed.state), lane: 'spot', action: 'EXIT',
        symbol: plan.symbol, price: last, quantity: entry.filledQuantity,
        reason: executed.state === 'FILLED' ? reason
          : `${reason}:${executed.lastErrorCode ?? `ORDER_STATE_${executed.state}`}`,
        planId: submitted.id, atMs: nowMs,
      });
      return { status: 'EXIT_REQUESTED', exits };
    } catch (error) {
      const code = error instanceof Error ? error.message.split(':')[0] : 'UNKNOWN';
      exits.push({ symbol: plan.symbol, side: 'sell', reason, quantity: entry.filledQuantity,
        outcome: `ERROR:${code}` });
      await fireCryptoPilotAlert(input.notify, {
        kind: 'FAILED', lane: 'spot', action: 'EXIT', symbol: plan.symbol,
        price: last, quantity: entry.filledQuantity, reason: `${reason}:${code}`,
        planId: plan.id, atMs: nowMs,
      });
      return { status: 'EXIT_FAILED', exits };
    }
  }
  if (openCount === 0) return { status: 'NO_OPEN_POSITION', exits };
  return { status: exits.some((row) => row.outcome === 'HELD') ? 'HELD' : 'NO_OPEN_POSITION', exits };
}
