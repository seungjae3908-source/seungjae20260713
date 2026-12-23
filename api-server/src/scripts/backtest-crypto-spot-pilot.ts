/**
 * 업비트 현물 파일럿 전략(cryptoPilotSignal) 백테스트 + 손절/목표 배수 변형 비교.
 * - 대상: 업비트 KRW 마켓 8종목, 5분봉, 최근 N일(기본 30일), 캔들 캐시 지원
 * - 규칙: 파일럿 신호 동일(EMA20>EMA50, 20봉 고가 돌파, 거래량 1.2배)
 * - 체결: 신호 봉 다음 봉 시가 진입, 손절/목표는 봉 고저 판정(같은 봉 양쪽이면 손절 우선)
 * - 비용: 수수료 0.05% + 슬리피지 0.05% (편도)
 * - 제약: 종목당 4시간 쿨다운, 하루 최대 6건(KST), 1회 10,000원 고정
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { cryptoPilotSignal, type Candle } from '../services/crypto-auto-pilot.service';

const MARKETS = ['KRW-BTC', 'KRW-ETH', 'KRW-SOL', 'KRW-XRP', 'KRW-DOGE', 'KRW-ADA', 'KRW-LINK', 'KRW-AVAX'];
const DAYS = Number(process.argv[2] ?? 30);
const ORDER_KRW = 10_000;
const FEE_RATE = 0.0005;
const SLIP_RATE = 0.0005;
const MAX_PLANS_PER_DAY = 6;
const SYMBOL_COOLDOWN_MS = 4 * 60 * 60_000;
const CACHE_FILE = `/tmp/spot-bt-candles-${DAYS}.json`;
const VARIANTS: Array<{ stop: number; target: number }> = [
  { stop: 2, target: 4 }, { stop: 2, target: 3 }, { stop: 2, target: 2 },
  { stop: 1.5, target: 3 }, { stop: 2, target: 1.5 },
];
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type UpbitCandle = {
  candle_date_time_utc: string; opening_price: number; high_price: number;
  low_price: number; trade_price: number; candle_acc_trade_volume: number;
};

async function fetchPage(market: string, to?: string): Promise<UpbitCandle[]> {
  const url = new URL('https://api.upbit.com/v1/candles/minutes/5');
  url.searchParams.set('market', market);
  url.searchParams.set('count', '200');
  if (to) url.searchParams.set('to', to);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const res = await fetch(url, { headers: { accept: 'application/json' } });
      if (res.ok) return await res.json() as UpbitCandle[];
      if (res.status === 429) { await sleep(800); continue; }
    } catch { /* retry */ }
    await sleep(400);
  }
  return [];
}

async function fetchCandles(market: string, days: number): Promise<Candle[]> {
  const cutoff = Date.now() - days * 24 * 60 * 60_000;
  const byTime = new Map<number, Candle>();
  let to: string | undefined;
  for (let page = 0; page < Math.ceil((days * 288) / 200) + 5; page += 1) {
    const rows = await fetchPage(market, to);
    if (rows.length === 0) break;
    let oldestMs = Number.POSITIVE_INFINITY;
    let oldestIso = '';
    for (const row of rows) {
      const openTimeMs = Date.parse(`${row.candle_date_time_utc}Z`);
      if (!Number.isFinite(openTimeMs)) continue;
      byTime.set(openTimeMs, {
        openTimeMs, open: Number(row.opening_price), high: Number(row.high_price),
        low: Number(row.low_price), close: Number(row.trade_price), volume: Number(row.candle_acc_trade_volume),
      });
      if (openTimeMs < oldestMs) { oldestMs = openTimeMs; oldestIso = row.candle_date_time_utc; }
    }
    if (oldestMs <= cutoff || !oldestIso) break;
    to = oldestIso;
    await sleep(110);
  }
  return [...byTime.values()].sort((a, b) => a.openTimeMs - b.openTimeMs).filter((c) => c.openTimeMs >= cutoff);
}

function kstDayKey(ms: number): string {
  return new Date(ms + 9 * 60 * 60_000).toISOString().slice(0, 10);
}

type RawSignal = { symbol: string; index: number; signalAt: number; near: number; stop: number; entryAt: number; entryOpen: number };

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

async function main() {
  console.log(`[spot-backtest] ${DAYS}일 · ${MARKETS.length}종목 · 5분봉 · 1회 ${ORDER_KRW}원`);
  let data: Record<string, Candle[]>;
  if (existsSync(CACHE_FILE)) {
    data = JSON.parse(readFileSync(CACHE_FILE, 'utf-8')) as Record<string, Candle[]>;
    console.log('[spot-backtest] candle cache loaded');
  } else {
    data = {};
    for (const market of MARKETS) {
      data[market] = await fetchCandles(market, DAYS);
      console.log(`[spot-backtest] ${market}: ${data[market]!.length} candles`);
    }
    writeFileSync(CACHE_FILE, JSON.stringify(data));
  }

  // 신호는 한 번만 계산한다(파일럿 규칙 그대로).
  const rawSignals: RawSignal[] = [];
  for (const market of MARKETS) {
    const candles = data[market]!;
    for (let i = 60; i < candles.length - 1; i += 1) {
      const signal = cryptoPilotSignal(candles.slice(0, i + 1), false);
      if (!signal) continue;
      rawSignals.push({
        symbol: market, index: i, signalAt: candles[i]!.openTimeMs,
        // 신호의 stop 은 종가-2ATR 이므로 ATR = (종가-stop)/2 로 복원해 변형 배수에 쓴다.
        near: signal.entry, stop: signal.stopPrice,
        entryAt: candles[i + 1]!.openTimeMs, entryOpen: candles[i + 1]!.open,
      });
    }
  }
  console.log(`[spot-backtest] 총 신호 ${rawSignals.length}회`);

  for (const variant of VARIANTS) {
    const candidates = rawSignals.map((sig) => {
      const candles = data[sig.symbol]!;
      const atr = Math.max(1e-12, (sig.near - sig.stop) / 2);
      const stopPrice = sig.near - variant.stop * atr;
      const targetPrice = sig.near + variant.target * atr;
      const entryPrice = sig.entryOpen * (1 + SLIP_RATE);
      let exitAt = 0; let exitPrice = 0; let reason = 'open_at_end';
      for (let j = sig.index + 1; j < candles.length; j += 1) {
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
    const dayCount = new Map<string, number>();
    const trades: Array<{ pnlKrw: number; reason: string; exitAt: number }> = [];
    for (const c of candidates) {
      const key = kstDayKey(c.entryAt);
      if ((dayCount.get(key) ?? 0) >= MAX_PLANS_PER_DAY) continue;
      const last = lastEntryAt.get(c.symbol);
      if (last != null && c.entryAt - last < SYMBOL_COOLDOWN_MS) continue;
      dayCount.set(key, (dayCount.get(key) ?? 0) + 1);
      lastEntryAt.set(c.symbol, c.entryAt);
      trades.push({ pnlKrw: c.pnlKrw, reason: c.reason, exitAt: c.exitAt });
    }
    const result = summarize(trades);
    console.log(JSON.stringify({ variant: `손절${variant.stop}ATR/목표${variant.target}ATR`, ...result }));
  }
}

main().catch((error) => { console.error(error); process.exit(1); });
