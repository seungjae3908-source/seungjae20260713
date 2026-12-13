/**
 * ML 관측 원장(shadow ledger) — 4시장 신호를 24시간 '기록만' 한다.
 *
 * 경계(중요):
 *  - 이 원장은 주문을 내지 않는다. 브로커·거래소 주문 API를 호출하지 않는다.
 *  - 진입가는 신호 다음 봉의 '시가'다(신호 봉 종가로 사는 것은 미래를 아는 것).
 *  - 결산은 이후 봉이 실제로 생겼을 때만 한다. 미래 봉을 미리 참조하지 않는다.
 *  - 멱등키(시장:종목:방향:신호봉시각)로 같은 신호를 두 번 기록하지 않는다.
 *  - 표본이 0건이면 "0건"이라고 쓴다. 성과를 지어내지 않는다.
 */
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Candle } from '../research/ml-split';

export type LedgerStatus = 'PENDING_ENTRY' | 'OPEN' | 'TAKE' | 'STOP' | 'EXPIRED';

export interface LedgerEntry {
  id: string;
  market: string;
  symbol: string;
  timeframe: string;
  direction: 'long' | 'short';
  signalBarTs: string;
  probability: number;
  threshold: number;
  modelVerdict: string;
  pooledAuc: number | null;
  entryTs: string | null;
  entryPrice: number | null;
  stopPct: number;
  takePct: number;
  horizonBars: number;
  costBps: number;
  status: LedgerStatus;
  exitTs: string | null;
  exitPrice: number | null;
  grossPct: number | null;
  netPct: number | null;
  recordedAt: string;
  settledAt: string | null;
}

export const DEFAULT_STOP_PCT = 2;
export const DEFAULT_TAKE_PCT = 4;
export const DEFAULT_HORIZON_BARS = 12;

/** 멱등키 — 같은 시장·종목·방향·신호봉은 한 번만 기록된다. */
export function ledgerId(input: {
  market: string; symbol: string; direction: string; signalBarTs: string;
}): string {
  return `${input.market}:${input.symbol}:${input.direction}:${input.signalBarTs}`;
}

export interface OpenInput {
  market: string;
  symbol: string;
  timeframe: string;
  direction: 'long' | 'short';
  signalBarTs: string;
  probability: number;
  threshold: number;
  modelVerdict: string;
  pooledAuc: number | null;
  costBps: number;
  stopPct?: number;
  takePct?: number;
  horizonBars?: number;
  now?: string;
}

/**
 * 후보 1건을 원장 항목으로. 진입가는 '다음 봉 시가'가 아직 없으면 PENDING_ENTRY 로 남긴다.
 * (다음 봉이 없는 상태에서 종가를 진입가로 쓰면 미래를 아는 셈이 된다.)
 */
export function buildEntry(input: OpenInput, candles: readonly Candle[]): LedgerEntry | null {
  const signalIndex = candles.findIndex((candle) => candle.ts === input.signalBarTs);
  if (signalIndex < 0) return null;
  const next = candles[signalIndex + 1];
  const base: LedgerEntry = {
    id: ledgerId(input),
    market: input.market,
    symbol: input.symbol,
    timeframe: input.timeframe,
    direction: input.direction,
    signalBarTs: input.signalBarTs,
    probability: input.probability,
    threshold: input.threshold,
    modelVerdict: input.modelVerdict,
    pooledAuc: input.pooledAuc,
    entryTs: null,
    entryPrice: null,
    stopPct: input.stopPct ?? DEFAULT_STOP_PCT,
    takePct: input.takePct ?? DEFAULT_TAKE_PCT,
    horizonBars: input.horizonBars ?? DEFAULT_HORIZON_BARS,
    costBps: input.costBps,
    status: 'PENDING_ENTRY',
    exitTs: null,
    exitPrice: null,
    grossPct: null,
    netPct: null,
    recordedAt: input.now ?? new Date().toISOString(),
    settledAt: null,
  };
  if (!next) return base;
  return {
    ...base,
    status: 'OPEN',
    entryTs: next.ts,
    entryPrice: next.open,
  };
}

/**
 * 결산 — 진입 이후 확정 봉만 본다. 손절/목표가 같은 봉에서 동시에 닿으면 보수적으로 손절.
 * 지평(horizonBars)을 넘기면 그 봉 종가로 만기 청산.
 */
export function settleEntry(entry: LedgerEntry, candles: readonly Candle[], now = new Date().toISOString()): LedgerEntry {
  if (entry.status === 'TAKE' || entry.status === 'STOP' || entry.status === 'EXPIRED') return entry;
  const entryIndex = entry.entryTs ? candles.findIndex((candle) => candle.ts === entry.entryTs) : -1;
  if (entryIndex < 0 || entry.entryPrice == null || !(entry.entryPrice > 0)) return entry;
  const isShort = entry.direction === 'short';
  const lastIndex = Math.min(entryIndex + entry.horizonBars, candles.length - 1);
  const costPct = entry.costBps / 100;

  for (let index = entryIndex; index <= lastIndex; index += 1) {
    const bar = candles[index];
    const upPct = ((bar.high - entry.entryPrice) / entry.entryPrice) * 100;
    const downPct = ((entry.entryPrice - bar.low) / entry.entryPrice) * 100;
    const stopHit = isShort ? upPct >= entry.stopPct : downPct >= entry.stopPct;
    const takeHit = isShort ? downPct >= entry.takePct : upPct >= entry.takePct;
    if (stopHit) {
      return {
        ...entry, status: 'STOP', exitTs: bar.ts,
        exitPrice: isShort ? entry.entryPrice * (1 + entry.stopPct / 100) : entry.entryPrice * (1 - entry.stopPct / 100),
        grossPct: -entry.stopPct, netPct: Math.round((-entry.stopPct - costPct) * 1000) / 1000, settledAt: now,
      };
    }
    if (takeHit) {
      return {
        ...entry, status: 'TAKE', exitTs: bar.ts,
        exitPrice: isShort ? entry.entryPrice * (1 - entry.takePct / 100) : entry.entryPrice * (1 + entry.takePct / 100),
        grossPct: entry.takePct, netPct: Math.round((entry.takePct - costPct) * 1000) / 1000, settledAt: now,
      };
    }
  }

  // 지평 도달: 마지막 확정봉 종가로 만기 청산. 아직 미래가 남아 있으면 그대로 OPEN.
  if (entryIndex + entry.horizonBars > candles.length - 1) {
    return entry;
  }
  const exitBar = candles[lastIndex];
  const grossPct = isShort
    ? ((entry.entryPrice - exitBar.close) / entry.entryPrice) * 100
    : ((exitBar.close - entry.entryPrice) / entry.entryPrice) * 100;
  return {
    ...entry, status: 'EXPIRED', exitTs: exitBar.ts, exitPrice: exitBar.close,
    grossPct: Math.round(grossPct * 1000) / 1000,
    netPct: Math.round((grossPct - costPct) * 1000) / 1000, settledAt: now,
  };
}

export interface LedgerSummary {
  generatedAt: string;
  totalEntries: number;
  open: number;
  pending: number;
  closed: number;
  markets: Record<string, {
    entries: number;
    closed: number;
    open: number;
    wins: number;
    winRate: number | null;
    avgNetPct: number | null;
    profitFactor: number | null;
    maxDrawdownPct: number | null;
    lastSignalAt: string | null;
  }>;
  note: string;
}

const emptyMarket = () => ({
  entries: 0, closed: 0, open: 0, wins: 0,
  winRate: null as number | null, avgNetPct: null as number | null,
  profitFactor: null as number | null, maxDrawdownPct: null as number | null,
  lastSignalAt: null as string | null,
});

export function summarizeLedger(entries: readonly LedgerEntry[], now = new Date().toISOString()): LedgerSummary {
  const markets: LedgerSummary['markets'] = {};
  for (const market of ['KR', 'US', 'SPOT', 'FUTURES']) markets[market] = emptyMarket();
  const ordered = [...entries].sort((a, b) => (a.signalBarTs < b.signalBarTs ? -1 : 1));
  for (const entry of ordered) {
    const bucket = markets[entry.market] ?? (markets[entry.market] = emptyMarket());
    bucket.entries += 1;
    if (!bucket.lastSignalAt || entry.signalBarTs > bucket.lastSignalAt) bucket.lastSignalAt = entry.signalBarTs;
    if (entry.status === 'OPEN' || entry.status === 'PENDING_ENTRY') bucket.open += 1;
  }
  for (const market of Object.keys(markets)) {
    const closed = ordered.filter((entry) => entry.market === market
      && entry.netPct != null
      && ['TAKE', 'STOP', 'EXPIRED'].includes(entry.status));
    const bucket = markets[market];
    bucket.closed = closed.length;
    if (!closed.length) continue;
    const nets = closed.map((entry) => entry.netPct as number);
    bucket.wins = nets.filter((value) => value > 0).length;
    bucket.winRate = Math.round((bucket.wins / closed.length) * 1000) / 1000;
    bucket.avgNetPct = Math.round((nets.reduce((a, b) => a + b, 0) / closed.length) * 1000) / 1000;
    const gains = nets.filter((value) => value > 0).reduce((a, b) => a + b, 0);
    const losses = Math.abs(nets.filter((value) => value <= 0).reduce((a, b) => a + b, 0));
    bucket.profitFactor = losses > 0 ? Math.round((gains / losses) * 100) / 100 : null;
    let equity = 0;
    let peak = 0;
    let maxDrawdown = 0;
    for (const net of nets) {
      equity += net;
      peak = Math.max(peak, equity);
      maxDrawdown = Math.max(maxDrawdown, peak - equity);
    }
    bucket.maxDrawdownPct = Math.round(maxDrawdown * 100) / 100;
  }
  const closedTotal = ordered.filter((entry) => entry.netPct != null && ['TAKE', 'STOP', 'EXPIRED'].includes(entry.status)).length;
  return {
    generatedAt: now,
    totalEntries: ordered.length,
    open: ordered.filter((entry) => entry.status === 'OPEN').length,
    pending: ordered.filter((entry) => entry.status === 'PENDING_ENTRY').length,
    closed: closedTotal,
    markets,
    note: '관측 원장입니다. 주문 지시가 아니며, 표본이 쌓이기 전에는 성과로 해석하지 않습니다.',
  };
}

export async function readLedger(filePath: string): Promise<LedgerEntry[]> {
  let text = '';
  try {
    text = await readFile(filePath, 'utf8');
  } catch {
    return [];
  }
  const out: LedgerEntry[] = [];
  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as LedgerEntry;
      if (parsed && typeof parsed.id === 'string') out.push(parsed);
    } catch {
      // 깨진 줄은 건너뛴다(원장 전체를 잃지 않게).
    }
  }
  return out;
}

/** append-only + 상태 갱신. 신규는 append, 결산된 항목은 스냅샷 파일에 덮어쓴다. */
export async function persistLedger(dir: string, entries: readonly LedgerEntry[]): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'ledger.jsonl'), entries.map((entry) => JSON.stringify(entry)).join('\n') + (entries.length ? '\n' : ''), 'utf8');
  const summary = summarizeLedger(entries);
  await writeFile(path.join(dir, 'ledger-summary.json'), JSON.stringify(summary, null, 2), 'utf8');
}

export async function appendNewEntries(filePath: string, entries: readonly LedgerEntry[]): Promise<void> {
  if (!entries.length) return;
  await mkdir(path.dirname(filePath), { recursive: true });
  await appendFile(filePath, entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n', 'utf8');
}
