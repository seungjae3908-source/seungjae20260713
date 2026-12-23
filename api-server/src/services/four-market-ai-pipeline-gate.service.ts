/**
 * 4시장(국내·해외주식, 코인 현물·선물) 공통 — 자동매매 진입 규칙 게이트.
 *
 * 2026-12-23 대표 지시: 자동매매(실행 평면)에서 AI 개입을 제거한다.
 * 기존 13인 AI 정밀분석 게이트를 결정적 가격 규칙(webGridRuleSignal) 게이트로 교체했다.
 *
 * 규칙(완료 봉 기준, 네트워크 가격 데이터만 사용):
 *  - EMA20 > EMA60 & RSI14 < 70 → 롱 규칙 신호
 *  - EMA20 < EMA60 & RSI14 > 30 → 숏 규칙 신호
 *  - 진입 방향과 규칙 신호 방향이 같을 때만 통과. 데이터 부족·불일치는 차단(fail-closed).
 *  - AI 호출 없음(쿼터·지연·비결정성 제거). 같은 시장·종목 결과는 10분 캐시.
 */
import MarketDataService from './market-data.service';
import {
  readBitgetWebGridMarket,
  webGridRuleSignal,
  type WebGridCandle,
} from './futures-web-grid-runtime.service';

export type FourMarketGateMarket = 'KR_STOCK' | 'US_STOCK' | 'CRYPTO_SPOT' | 'CRYPTO_FUTURES';
export type FourMarketGateOutcome = {
  allowed: boolean;
  reason: string;
  run: null;
  cached: boolean;
};

/** 같은 종목을 10분 안에 다시 계산하지 않는다. */
export const FOUR_MARKET_GATE_CACHE_MS = 10 * 60_000;

type CacheRow = { at: number; outcome: FourMarketGateOutcome };
const gateCache = new Map<string, CacheRow>();
const inflight = new Map<string, Promise<FourMarketGateOutcome>>();

async function readUpbitSpotCandles(symbol: string): Promise<WebGridCandle[]> {
  const market = /^KRW-/u.test(symbol) ? symbol : `KRW-${symbol}`;
  const response = await fetch(`https://api.upbit.com/v1/candles/minutes/5?market=${encodeURIComponent(market)}&count=200`, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(8_000),
  });
  if (!response.ok) return [];
  const rows = await response.json() as unknown;
  if (!Array.isArray(rows)) return [];
  const candles: WebGridCandle[] = [];
  for (const raw of rows) {
    const row = raw as Record<string, unknown>;
    const at = Date.parse(String(row.candle_date_time_utc ?? '')) || Number(row.timestamp);
    const open = Number(row.opening_price);
    const high = Number(row.high_price);
    const low = Number(row.low_price);
    const close = Number(row.trade_price);
    const volume = Number(row.candle_acc_trade_volume);
    if (![at, open, high, low, close].every((value) => Number.isFinite(value))) continue;
    candles.push({ openTimeMs: at, open, high, low, close, volume: Number.isFinite(volume) ? volume : 0 });
  }
  candles.sort((a, b) => a.openTimeMs - b.openTimeMs);
  return candles;
}

async function readStockCandles(symbol: string): Promise<WebGridCandle[]> {
  try {
    const candles = await MarketDataService.getCandles(symbol, '5m');
    const out: WebGridCandle[] = [];
    for (const candle of candles ?? []) {
      const rawTime = typeof candle.time === 'number' ? candle.time : Date.parse(String(candle.time));
      const at = Number.isFinite(rawTime) ? (rawTime < 1e12 ? rawTime * 1000 : rawTime) : Number.NaN;
      if (!Number.isFinite(at)) continue;
      if (![candle.open, candle.high, candle.low, candle.close].every((v) => Number.isFinite(v))) continue;
      out.push({
        openTimeMs: at, open: candle.open, high: candle.high, low: candle.low, close: candle.close,
        volume: Number.isFinite(candle.volume) ? candle.volume : 0,
      });
    }
    out.sort((a, b) => a.openTimeMs - b.openTimeMs);
    return out;
  } catch {
    return [];
  }
}

async function readMarketCandles(market: FourMarketGateMarket, symbol: string): Promise<WebGridCandle[]> {
  if (market === 'CRYPTO_FUTURES') {
    const snapshot = await readBitgetWebGridMarket(symbol).catch(() => null);
    return snapshot?.candles ?? [];
  }
  if (market === 'CRYPTO_SPOT') return readUpbitSpotCandles(symbol);
  return readStockCandles(symbol);
}

/** 규칙 신호로 진입 방향을 확인한다. AI 호출은 하지 않는다. */
export async function evaluateFourMarketRuleEntryGate(input: {
  market: FourMarketGateMarket;
  symbol: string;
  direction: 'LONG' | 'SHORT';
  nowMs?: number;
}): Promise<FourMarketGateOutcome> {
  const nowMs = input.nowMs ?? Date.now();
  const rawSymbol = String(input.symbol ?? '').trim().toUpperCase();
  if (!rawSymbol) return { allowed: false, reason: 'RULE_GATE_SYMBOL_INVALID', run: null, cached: false };
  const key = `${input.market}:${rawSymbol}:${input.direction}`;
  const cached = gateCache.get(key);
  if (cached && nowMs - cached.at < FOUR_MARKET_GATE_CACHE_MS) {
    return { ...cached.outcome, cached: true };
  }
  const pending = inflight.get(key);
  if (pending) return pending;

  const work = (async (): Promise<FourMarketGateOutcome> => {
    const providerSymbol = input.market === 'CRYPTO_FUTURES'
      ? rawSymbol.replace(/[^A-Z0-9]/g, '')
      : input.market === 'CRYPTO_SPOT'
        ? rawSymbol.replace(/^KRW-/u, '')
        : rawSymbol;
    const candles = await readMarketCandles(input.market, providerSymbol);
    if (candles.length < 20) {
      return { allowed: false, reason: 'RULE_GATE_MARKET_DATA_UNAVAILABLE', run: null, cached: false };
    }
    const rule = webGridRuleSignal(candles);
    if (!rule) {
      return { allowed: false, reason: 'RULE_GATE_NO_SIGNAL', run: null, cached: false };
    }
    const want = input.direction === 'SHORT' ? 'short' : 'long';
    if (rule.side !== want) {
      return { allowed: false, reason: `RULE_GATE_DIRECTION_MISMATCH:${rule.side}`, run: null, cached: false };
    }
    const outcome: FourMarketGateOutcome = {
      allowed: true, reason: `RULE_GATE_CONFIRMED:${rule.reason}`, run: null, cached: false,
    };
    gateCache.set(key, { at: nowMs, outcome });
    return outcome;
  })();

  inflight.set(key, work);
  try {
    return await work;
  } finally {
    inflight.delete(key);
  }
}

/** 기존 이름 호환용 별칭(내부는 규칙 게이트). */
export const evaluateFourMarketAiEntryGate = evaluateFourMarketRuleEntryGate;

/** 테스트용 캐시 초기화. */
export function resetFourMarketGateCacheForTests(): void {
  gateCache.clear();
  inflight.clear();
}
