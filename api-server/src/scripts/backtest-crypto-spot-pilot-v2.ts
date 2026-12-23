/**
 * 현물 파일럿(cryptoPilotSignal) 2차 백테스트 — 상위 추세·BTC 레짐 필터 비교.
 * - 데이터: /tmp/spot-bt-candles-30.json (업비트 5분봉 30일, 8종목)
 * - 기준 신호: cryptoPilotSignal(EMA20>EMA50, 20봉 고가 돌파, 거래량 1.2배)와 동일
 * - 필터: 15분/60분 EMA 추세, BTC 60분 추세, BTC 24h 상승, RSI 과열, 거래량 강도
 * - 체결: 다음 봉 시가 진입, 손절/목표 봉 고저 판정(같은 봉이면 손절 우선)
 * - 비용: 수수료 0.05% + 슬리피지 0.05% (편도)
 * - 제약: 종목당 4시간 쿨다운(실거래와 동일, 하루 건수 제한 없음)
 */
import { readFileSync } from 'node:fs';

type Candle = { openTimeMs: number; open: number; high: number; low: number; close: number; volume: number };
const MARKETS = ['KRW-BTC', 'KRW-ETH', 'KRW-SOL', 'KRW-XRP', 'KRW-DOGE', 'KRW-ADA', 'KRW-LINK', 'KRW-AVAX'];
const CACHE_FILE = '/tmp/spot-bt-candles-30.json';
const ORDER_KRW = 10_000;
const FEE_RATE = 0.0005;
const SLIP_RATE = 0.0005;
const SYMBOL_COOLDOWN_MS = 4 * 60 * 60_000;

function emaSeries(values: number[], period: number): number[] {
  const k = 2 / (period + 1);
  const out: number[] = new Array(values.length);
  out[0] = values[0]!;
  for (let i = 1; i < values.length; i += 1) out[i] = values[i]! * k + out[i - 1]! * (1 - k);
  return out;
}

function rsiSeries(closes: number[], period = 14): number[] {
  const out = new Array(closes.length).fill(NaN);
  let gain = 0; let loss = 0;
  for (let i = 1; i < closes.length; i += 1) {
    const diff = closes[i]! - closes[i - 1]!;
    const up = Math.max(0, diff); const down = Math.max(0, -diff);
    if (i <= period) { gain += up; loss += down; if (i === period) { out[i] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss); } continue; }
    gain = (gain * (period - 1) + up) / period;
    loss = (loss * (period - 1) + down) / period;
    out[i] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
  }
  return out;
}

function htfCloses(candles: Candle[], bucketMs: number): { closes: number[]; endMs: number[] } {
  const closes: number[] = []; const endMs: number[] = [];
  for (let i = 0; i + 1 < candles.length; i += 1) {
    const bucket = Math.floor(candles[i]!.openTimeMs / bucketMs);
    const nextBucket = Math.floor(candles[i + 1]!.openTimeMs / bucketMs);
    if (nextBucket !== bucket) { closes.push(candles[i]!.close); endMs.push((bucket + 1) * bucketMs); }
  }
  return { closes, endMs };
}

type Signal = { symbol: string; index: number; entryAt: number; entryOpen: number; atr: number; volRatio: number; rsi: number };

function buildSignals(symbol: string, candles: Candle[]): Signal[] {
  const closes = candles.map((c) => c.close);
  const fast = emaSeries(closes, 20);
  const slow = emaSeries(closes, 50);
  const rsi = rsiSeries(closes, 14);
  const trs: number[] = [0];
  for (let i = 1; i < candles.length; i += 1) {
    const c = candles[i]!; const p = candles[i - 1]!;
    trs.push(Math.max(c.high - c.low, Math.abs(c.high - p.close), Math.abs(c.low - p.close)));
  }
  const out: Signal[] = [];
  let trSum = trs.slice(1, 15).reduce((s, v) => s + v, 0);
  for (let i = 60; i < candles.length - 1; i += 1) {
    if (i >= 15) { trSum += trs[i]! - trs[i - 14]!; }
    const atr = trSum / 14;
    if (!(atr > 0)) continue;
    let priorHigh = -Infinity; let volSum = 0;
    for (let j = i - 20; j < i; j += 1) { priorHigh = Math.max(priorHigh, candles[j]!.high); volSum += candles[j]!.volume; }
    const volAvg = volSum / 20;
    const last = candles[i]!;
    if (!(fast[i]! > slow[i]!)) continue;
    if (!(last.close > priorHigh)) continue;
    const volRatio = volAvg > 0 ? last.volume / volAvg : 0;
    if (!(volRatio >= 1.2)) continue;
    out.push({
      symbol, index: i, entryAt: candles[i + 1]!.openTimeMs, entryOpen: candles[i + 1]!.open,
      atr, volRatio, rsi: rsi[i] ?? NaN,
    });
  }
  return out;
}

type FilterCtx = {
  htf15: Map<string, { closes: number[]; endMs: number[]; e20: number[]; e50: number[] }>;
  htf60: Map<string, { closes: number[]; endMs: number[]; e20: number[]; e50: number[]; e60: number[] }>;
  btcCloses: number[];
  btc24h: (ms: number) => number | null;
};

function lastIndexEndingBefore(endMs: number[], ms: number): number {
  let lo = 0; let hi = endMs.length - 1; let ans = -1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (endMs[mid]! <= ms) { ans = mid; lo = mid + 1; } else hi = mid - 1; }
  return ans;
}

function buildCtx(data: Record<string, Candle[]>): FilterCtx {
  const htf15 = new Map(); const htf60 = new Map();
  for (const market of MARKETS) {
    const c = data[market]!;
    const a = htfCloses(c, 15 * 60_000);
    htf15.set(market, { ...a, e20: emaSeries(a.closes, 20), e50: emaSeries(a.closes, 50) });
    const b = htfCloses(c, 60 * 60_000);
    htf60.set(market, { ...b, e20: emaSeries(b.closes, 20), e50: emaSeries(b.closes, 50), e60: emaSeries(b.closes, 60) });
  }
  const btc = data['KRW-BTC']!;
  const btcCloses = btc.map((c) => c.close);
  const btc24h = (ms: number): number | null => {
    let idx = -1;
    for (let i = btc.length - 1; i >= 0; i -= 1) { if (btc[i]!.openTimeMs <= ms) { idx = i; break; } }
    if (idx < 288) return null;
    const prev = btcCloses[idx - 288]!; const now = btcCloses[idx]!;
    return ((now - prev) / prev) * 100;
  };
  return { htf15, htf60, btcCloses, btc24h };
}

type Filters = {
  name: string;
  pass: (sig: Signal, atMs: number, ctx: FilterCtx) => boolean;
};

const trim60 = { name: '기준(필터없음)', pass: () => true };
const FILTERS: Filters[] = [
  trim60,
  { name: '15m EMA20>50', pass: (s, at, ctx) => { const t = ctx.htf15.get(s.symbol)!; const k = lastIndexEndingBefore(t.endMs, at); return k >= 0 && t.e20[k]! > t.e50[k]!; } },
  { name: '60m EMA20>50', pass: (s, at, ctx) => { const t = ctx.htf60.get(s.symbol)!; const k = lastIndexEndingBefore(t.endMs, at); return k >= 0 && t.e20[k]! > t.e50[k]!; } },
  { name: '15m+60m 추세', pass: (s, at, ctx) => {
    const a = ctx.htf15.get(s.symbol)!; const ia = lastIndexEndingBefore(a.endMs, at);
    const b = ctx.htf60.get(s.symbol)!; const ib = lastIndexEndingBefore(b.endMs, at);
    return ia >= 0 && ib >= 0 && a.e20[ia]! > a.e50[ia]! && b.e20[ib]! > b.e50[ib]!;
  } },
  { name: '60m+ BTC60m상승', pass: (s, at, ctx) => {
    const b = ctx.htf60.get(s.symbol)!; const ib = lastIndexEndingBefore(b.endMs, at);
    const btc = ctx.htf60.get('KRW-BTC')!; const ibt = lastIndexEndingBefore(btc.endMs, at);
    return ib >= 0 && ibt >= 0 && b.e20[ib]! > b.e50[ib]! && btc.e20[ibt]! > btc.e60[ibt]!;
  } },
  { name: '60m+ BTC상승+RSI<70', pass: (s, at, ctx) => {
    const b = ctx.htf60.get(s.symbol)!; const ib = lastIndexEndingBefore(b.endMs, at);
    const btc = ctx.htf60.get('KRW-BTC')!; const ibt = lastIndexEndingBefore(btc.endMs, at);
    return ib >= 0 && ibt >= 0 && b.e20[ib]! > b.e50[ib]! && btc.e20[ibt]! > btc.e60[ibt]! && s.rsi < 70;
  } },
  { name: 'BTC 24h>0 + 60m', pass: (s, at, ctx) => {
    const b = ctx.htf60.get(s.symbol)!; const ib = lastIndexEndingBefore(b.endMs, at);
    const chg = ctx.btc24h(at);
    return ib >= 0 && chg != null && chg > 0 && b.e20[ib]! > b.e50[ib]!;
  } },
  { name: '60m+거래량1.5배', pass: (s, at, ctx) => {
    const b = ctx.htf60.get(s.symbol)!; const ib = lastIndexEndingBefore(b.endMs, at);
    return ib >= 0 && b.e20[ib]! > b.e50[ib]! && s.volRatio >= 1.5;
  } },
  { name: '60m+RSI<65', pass: (s, at, ctx) => {
    const b = ctx.htf60.get(s.symbol)!; const ib = lastIndexEndingBefore(b.endMs, at);
    return ib >= 0 && b.e20[ib]! > b.e50[ib]! && s.rsi < 65;
  } },
];

const EXITS: Array<{ stop: number; target: number }> = [
  { stop: 2, target: 4 }, { stop: 2, target: 3 }, { stop: 2, target: 2 }, { stop: 1.5, target: 2.5 }, { stop: 1.5, target: 2 },
];

function kstDayKey(ms: number): string {
  return new Date(ms + 9 * 60 * 60_000).toISOString().slice(0, 10);
}

function summarize(trades: Array<{ pnlKrw: number; reason: string; exitAt: number }>) {
  trades.sort((a, b) => a.exitAt - b.exitAt);
  const wins = trades.filter((t) => t.pnlKrw > 0);
  const losses = trades.filter((t) => t.pnlKrw <= 0);
  const total = trades.reduce((s, t) => s + t.pnlKrw, 0);
  const gw = wins.reduce((s, t) => s + t.pnlKrw, 0);
  const gl = Math.abs(losses.reduce((s, t) => s + t.pnlKrw, 0));
  let cum = 0; let peak = 0; let mdd = 0;
  for (const t of trades) { cum += t.pnlKrw; peak = Math.max(peak, cum); mdd = Math.max(mdd, peak - cum); }
  return {
    trades: trades.length,
    winRatePct: trades.length ? Math.round((wins.length / trades.length) * 1000) / 10 : null,
    totalPnlKrw: Math.round(total),
    avgPnlKrw: trades.length ? Math.round(total / trades.length) : null,
    profitFactor: gl > 0 ? Math.round((gw / gl) * 100) / 100 : null,
    maxDrawdownKrw: Math.round(mdd),
  };
}

function main() {
  const data = JSON.parse(readFileSync(CACHE_FILE, 'utf-8')) as Record<string, Candle[]>;
  console.log(`[spot-bt-v2] ${MARKETS.length}종목 · 5분봉 30일 · 1회 ${ORDER_KRW}원 · 종목쿨다운 4시간`);

  const ctx = buildCtx(data);
  const signals: Signal[] = [];
  for (const market of MARKETS) signals.push(...buildSignals(market, data[market]!));
  console.log(`[spot-bt-v2] 기준 신호 ${signals.length}회`);

  const results: Array<Record<string, unknown>> = [];
  for (const filter of FILTERS) {
    const passed = signals.filter((s) => filter.pass(s, s.entryAt, ctx));
    for (const exit of EXITS) {
      const candidates = passed.map((sig) => {
        const candles = data[sig.symbol]!;
        const stopPrice = sig.entryOpen - exit.stop * sig.atr;
        const targetPrice = sig.entryOpen + exit.target * sig.atr;
        const entryPrice = sig.entryOpen * (1 + SLIP_RATE);
        let exitAt = 0; let exitPrice = 0; let reason = 'open_at_end';
        for (let j = sig.index + 2; j < candles.length; j += 1) {
          const bar = candles[j]!;
          if (bar.openTimeMs <= sig.entryAt) continue;
          if (bar.low <= stopPrice) { exitAt = bar.openTimeMs; exitPrice = stopPrice * (1 - SLIP_RATE); reason = 'stop'; break; }
          if (bar.high >= targetPrice) { exitAt = bar.openTimeMs; exitPrice = targetPrice * (1 - SLIP_RATE); reason = 'target'; break; }
        }
        if (reason === 'open_at_end') {
          const last = candles[candles.length - 1]!;
          exitAt = last.openTimeMs; exitPrice = last.close * (1 - SLIP_RATE);
        }
        const net = (exitPrice / entryPrice) * (1 - FEE_RATE) * (1 - FEE_RATE) - 1;
        return { symbol: sig.symbol, entryAt: sig.entryAt, exitAt, pnlKrw: ORDER_KRW * net, reason };
      }).sort((a, b) => a.entryAt - b.entryAt);
      const lastEntryAt = new Map<string, number>();
      const trades: Array<{ pnlKrw: number; reason: string; exitAt: number }> = [];
      for (const c of candidates) {
        const last = lastEntryAt.get(c.symbol);
        if (last != null && c.entryAt - last < SYMBOL_COOLDOWN_MS) continue;
        lastEntryAt.set(c.symbol, c.entryAt);
        trades.push({ pnlKrw: c.pnlKrw, reason: c.reason, exitAt: c.exitAt });
      }
      const row = { filter: filter.name, exit: `손절${exit.stop}/목표${exit.target}`, passedSignals: passed.length, ...summarize(trades) };
      results.push(row);
      console.log(JSON.stringify(row));
    }
  }
  const profitable = results.filter((r) => Number(r.totalPnlKrw) > 0).sort((a, b) => Number(b.totalPnlKrw) - Number(a.totalPnlKrw));
  console.log(`[spot-bt-v2] 흑자 조합 ${profitable.length}개`);
  for (const r of profitable.slice(0, 5)) console.log('BEST', JSON.stringify(r));
}

main();
