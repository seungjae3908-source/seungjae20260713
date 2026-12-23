/**
 * 현물 파일럿 3차 백테스트 — 진입 전략 · 상위 추세 필터 · 청산 방식 동시 비교.
 * 사용법: node /tmp/spot-bt-v3.mjs [캔들캐시경로]
 * - 비용: 수수료 0.05% + 슬리피지 0.05% (편도), 1회 10,000원, 종목 4시간 쿨다운, 하루 건수 제한 없음
 * - 체결: 신호 다음 봉 시가 진입, 손절/목표는 봉 고저 판정(같은 봉이면 손절 우선)
 */
import { readFileSync } from 'node:fs';

type Candle = { openTimeMs: number; open: number; high: number; low: number; close: number; volume: number };
const MARKETS = ['KRW-BTC', 'KRW-ETH', 'KRW-SOL', 'KRW-XRP', 'KRW-DOGE', 'KRW-ADA', 'KRW-LINK', 'KRW-AVAX'];
const CACHE_FILE = process.argv[2] ?? '/tmp/spot-bt-candles-30.json';
const ORDER_KRW = 10_000;
const FEE_RATE = 0.0005;
const SLIP_RATE = 0.0005;
const SYMBOL_COOLDOWN_MS = 4 * 60 * 60_000;

function emaSeries(values: number[], period: number): number[] {
  const k = 2 / (period + 1); const out: number[] = new Array(values.length);
  out[0] = values[0]!;
  for (let i = 1; i < values.length; i += 1) out[i] = values[i]! * k + out[i - 1]! * (1 - k);
  return out;
}
function rsiSeries(closes: number[], period = 14): number[] {
  const out = new Array(closes.length).fill(NaN); let gain = 0; let loss = 0;
  for (let i = 1; i < closes.length; i += 1) {
    const diff = closes[i]! - closes[i - 1]!;
    const up = Math.max(0, diff); const down = Math.max(0, -diff);
    if (i <= period) { gain += up; loss += down; if (i === period) out[i] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss); continue; }
    gain = (gain * (period - 1) + up) / period; loss = (loss * (period - 1) + down) / period;
    out[i] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
  }
  return out;
}
function atrSeries(candles: Candle[], period = 14): number[] {
  const out = new Array(candles.length).fill(NaN); let sum = 0;
  for (let i = 1; i < candles.length; i += 1) {
    const c = candles[i]!; const p = candles[i - 1]!;
    const tr = Math.max(c.high - c.low, Math.abs(c.high - p.close), Math.abs(c.low - p.close));
    sum += tr; if (i > period) sum -= Math.max(candles[i - period]!.high - candles[i - period]!.low, Math.abs(candles[i - period]!.high - candles[i - period - 1]!.close), Math.abs(candles[i - period]!.low - candles[i - period - 1]!.close));
    if (i >= period) out[i] = sum / period;
  }
  return out;
}
function htfCloses(candles: Candle[], bucketMs: number): { closes: number[]; endMs: number[] } {
  const closes: number[] = []; const endMs: number[] = [];
  for (let i = 0; i + 1 < candles.length; i += 1) {
    const bucket = Math.floor(candles[i]!.openTimeMs / bucketMs);
    if (Math.floor(candles[i + 1]!.openTimeMs / bucketMs) !== bucket) { closes.push(candles[i]!.close); endMs.push((bucket + 1) * bucketMs); }
  }
  return { closes, endMs };
}
function lastIdx(endMs: number[], ms: number): number {
  let lo = 0; let hi = endMs.length - 1; let ans = -1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (endMs[mid]! <= ms) { ans = mid; lo = mid + 1; } else hi = mid - 1; }
  return ans;
}

type MarketData = {
  candles: Candle[]; closes: number[]; fast: number[]; slow: number[]; rsi: number[]; atr: number[];
  e20_15: number[]; e50_15: number[]; end15: number[]; e20_60: number[]; e50_60: number[]; end60: number[];
};

function prepare(candles: Candle[]): MarketData {
  const closes = candles.map((c) => c.close);
  const a15 = htfCloses(candles, 15 * 60_000);
  const a60 = htfCloses(candles, 60 * 60_000);
  return {
    candles, closes, fast: emaSeries(closes, 20), slow: emaSeries(closes, 50), rsi: rsiSeries(closes, 14), atr: atrSeries(candles, 14),
    e20_15: emaSeries(a15.closes, 20), e50_15: emaSeries(a15.closes, 50), end15: a15.endMs,
    e20_60: emaSeries(a60.closes, 20), e50_60: emaSeries(a60.closes, 50), end60: a60.endMs,
  };
}

type Signal = { strategy: string; symbol: string; index: number; entryAt: number; entryOpen: number; atr: number; rsi: number };

function buildSignals(strategy: string, symbol: string, m: MarketData): Signal[] {
  const c = m.candles; const out: Signal[] = [];
  const push = (i: number) => {
    const atr = m.atr[i]!;
    if (!(atr > 0) || i + 1 >= c.length) return;
    out.push({ strategy, symbol, index: i, entryAt: c[i + 1]!.openTimeMs, entryOpen: c[i + 1]!.open, atr, rsi: m.rsi[i] ?? NaN });
  };
  for (let i = 60; i < c.length - 1; i += 1) {
    const bar = c[i]!;
    if (strategy === 'T1_5m돌파') {
      let priorHigh = -Infinity; let vol = 0;
      for (let j = i - 20; j < i; j += 1) { priorHigh = Math.max(priorHigh, c[j]!.high); vol += c[j]!.volume; }
      if (m.fast[i]! > m.slow[i]! && bar.close > priorHigh && bar.volume >= (vol / 20) * 1.2) push(i);
    } else if (strategy === 'T2_눌림목') {
      // 5m EMA20 아래로 눌렸다가 다시 위로 마감(양봉) + 15m 추세 상승
      const k15 = lastIdx(m.end15, bar.openTimeMs);
      if (k15 < 0 || !(m.e20_15[k15]! > m.e50_15[k15]!)) continue;
      if (bar.close > bar.open && c[i - 1]!.close < m.fast[i - 1]! && bar.close > m.fast[i]!) push(i);
    } else if (strategy === 'T3_24h돌파') {
      if (i < 288) continue;
      let priorHigh = -Infinity; let vol = 0;
      for (let j = i - 288; j < i; j += 1) { priorHigh = Math.max(priorHigh, c[j]!.high); vol += c[j]!.volume; }
      if (bar.close > priorHigh && bar.volume >= (vol / 288) * 2) push(i);
    } else if (strategy === 'T4_RSI반등') {
      const k60 = lastIdx(m.end60, bar.openTimeMs);
      if (k60 < 0 || !(m.e20_60[k60]! > m.e50_60[k60]!)) continue;
      if (m.rsi[i - 1]! < 30 && bar.close > c[i - 1]!.high) push(i);
    }
  }
  return out;
}

type FilterName = string;
function passFilter(filter: FilterName, sig: Signal, m: MarketData, btc: MarketData): boolean {
  const at = sig.entryAt;
  const k15 = lastIdx(m.end15, at); const k60 = lastIdx(m.end60, at);
  const kb60 = lastIdx(btc.end60, at);
  const trend15 = k15 >= 0 && m.e20_15[k15]! > m.e50_15[k15]!;
  const trend60 = k60 >= 0 && m.e20_60[k60]! > m.e50_60[k60]!;
  const btcUp = kb60 >= 0 && btc.e20_60[kb60]! > btc.e50_60[kb60]!;
  switch (filter) {
    case 'F0_없음': return true;
    case 'F1_15m': return trend15;
    case 'F2_60m': return trend60;
    case 'F3_15m+60m': return trend15 && trend60;
    case 'F4_60m+BTC': return trend60 && btcUp;
    case 'F5_15m+BTC': return trend15 && btcUp;
    case 'F6_15m+60m+BTC': return trend15 && trend60 && btcUp;
    case 'F7_15m+RSI70': return trend15 && sig.rsi < 70;
    default: return true;
  }
}

const FILTERS = ['F0_없음', 'F1_15m', 'F2_60m', 'F3_15m+60m', 'F4_60m+BTC', 'F5_15m+BTC', 'F6_15m+60m+BTC', 'F7_15m+RSI70'];
const EXITS = [
  { name: '고정2/4', mode: 'fixed', stop: 2, target: 4 },
  { name: '고정2/2', mode: 'fixed', stop: 2, target: 2 },
  { name: '고정1.5/2.5', mode: 'fixed', stop: 1.5, target: 2.5 },
  { name: '트레일1.5', mode: 'trail', stop: 2, trail: 1.5 },
  { name: '트레일2', mode: 'trail', stop: 2, trail: 2 },
  { name: 'EMA20이탈', mode: 'ema', stop: 2 },
] as const;

function simExit(m: MarketData, sig: Signal, exit: typeof EXITS[number]): { exitAt: number; pnlKrw: number; reason: string } {
  const c = m.candles;
  const entryPrice = sig.entryOpen * (1 + SLIP_RATE);
  const stop0 = sig.entryOpen - exit.stop * sig.atr;
  let stopPrice = stop0;
  let highClose = sig.entryOpen;
  let exitAt = 0; let exitPrice = 0; let reason = 'open_at_end';
  for (let j = sig.index + 2; j < c.length; j += 1) {
    const bar = c[j]!;
    if (bar.openTimeMs <= sig.entryAt) continue;
    if (bar.low <= stopPrice) { exitAt = bar.openTimeMs; exitPrice = stopPrice * (1 - SLIP_RATE); reason = exit.mode === 'trail' && stopPrice > stop0 ? 'trail' : 'stop'; break; }
    if (exit.mode === 'fixed') {
      const target = sig.entryOpen + exit.target * sig.atr;
      if (bar.high >= target) { exitAt = bar.openTimeMs; exitPrice = target * (1 - SLIP_RATE); reason = 'target'; break; }
    } else if (exit.mode === 'trail') {
      highClose = Math.max(highClose, bar.high);
      stopPrice = Math.max(stop0, highClose - exit.trail * sig.atr);
    } else if (exit.mode === 'ema') {
      if (bar.close < m.fast[j]!) { exitAt = bar.openTimeMs; exitPrice = bar.close * (1 - SLIP_RATE); reason = 'ema_exit'; break; }
    }
  }
  if (reason === 'open_at_end') {
    const last = c[c.length - 1]!; exitAt = last.openTimeMs; exitPrice = last.close * (1 - SLIP_RATE);
  }
  const net = (exitPrice / entryPrice) * (1 - FEE_RATE) * (1 - FEE_RATE) - 1;
  return { exitAt, pnlKrw: ORDER_KRW * net, reason };
}

function summarize(trades: Array<{ pnlKrw: number; reason: string; exitAt: number }>) {
  trades.sort((a, b) => a.exitAt - b.exitAt);
  const wins = trades.filter((t) => t.pnlKrw > 0); const losses = trades.filter((t) => t.pnlKrw <= 0);
  const total = trades.reduce((s, t) => s + t.pnlKrw, 0);
  const gw = wins.reduce((s, t) => s + t.pnlKrw, 0); const gl = Math.abs(losses.reduce((s, t) => s + t.pnlKrw, 0));
  let cum = 0; let peak = 0; let mdd = 0;
  for (const t of trades) { cum += t.pnlKrw; peak = Math.max(peak, cum); mdd = Math.max(mdd, peak - cum); }
  return {
    trades: trades.length,
    winRatePct: trades.length ? Math.round((wins.length / trades.length) * 1000) / 10 : null,
    totalPnlKrw: Math.round(total),
    profitFactor: gl > 0 ? Math.round((gw / gl) * 100) / 100 : null,
    maxDrawdownKrw: Math.round(mdd),
  };
}

function main() {
  const raw = JSON.parse(readFileSync(CACHE_FILE, 'utf-8')) as Record<string, Candle[]>;
  const data = new Map<string, MarketData>();
  for (const market of MARKETS) if (raw[market]) data.set(market, prepare(raw[market]!));
  const btc = data.get('KRW-BTC')!;
  const first = btc.candles[0]!; const last = btc.candles[btc.candles.length - 1]!;
  const days = Math.round((last.openTimeMs - first.openTimeMs) / (24 * 60 * 60_000));
  console.log(`[spot-bt-v3] cache=${CACHE_FILE} ${days}일 BTC ${Math.round((last.close / first.close - 1) * 1000) / 10}%`);

  const startMs = Number(process.env.BT_START_MS ?? 0);
  const endMs = Number(process.env.BT_END_MS ?? 0);
  const inWindow = (ms: number) => (startMs <= 0 || ms >= startMs) && (endMs <= 0 || ms <= endMs);
  const strategies = ['T1_5m돌파', 'T2_눌림목', 'T3_24h돌파', 'T4_RSI반등'];
  const allSignals: Signal[] = [];
  for (const strategy of strategies) {
    for (const [market, m] of data) allSignals.push(...buildSignals(strategy, market, m));
  }
  const results: Array<{ strategy: string; filter: string; exit: string; trades: number; winRatePct: number | null; totalPnlKrw: number; profitFactor: number | null; maxDrawdownKrw: number }> = [];
  for (const strategy of strategies) {
    for (const filter of FILTERS) {
      for (const exit of EXITS) {
        const candidates = allSignals
          .filter((s) => s.strategy === strategy && inWindow(s.entryAt) && passFilter(filter, s, data.get(s.symbol)!, btc))
          .map((sig) => ({ ...simExit(data.get(sig.symbol)!, sig, exit), symbol: sig.symbol, entryAt: sig.entryAt }))
          .sort((a, b) => a.entryAt - b.entryAt);
        const lastEntry = new Map<string, number>();
        const trades: Array<{ pnlKrw: number; reason: string; exitAt: number }> = [];
        for (const c of candidates) {
          const prev = lastEntry.get(c.symbol);
          if (prev != null && c.entryAt - prev < SYMBOL_COOLDOWN_MS) continue;
          lastEntry.set(c.symbol, c.entryAt);
          trades.push({ pnlKrw: c.pnlKrw, reason: c.reason, exitAt: c.exitAt });
        }
        const summary = summarize(trades);
        results.push({ strategy, filter, exit: exit.name, ...summary });
      }
    }
  }
  for (const row of results) {
    if (row.trades === 0) continue;
    console.log(JSON.stringify(row));
  }
  const sorted = [...results].filter((r) => r.trades >= 10).sort((a, b) => b.totalPnlKrw - a.totalPnlKrw);
  console.log('[spot-bt-v3] 상위 8개');
  for (const r of sorted.slice(0, 8)) console.log('TOP', JSON.stringify(r));
  console.log('[spot-bt-v3] 하위 3개');
  for (const r of sorted.slice(-3)) console.log('BOTTOM', JSON.stringify(r));
}

main();
