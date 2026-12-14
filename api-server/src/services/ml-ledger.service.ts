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

/** 타임프레임 1봉 길이(ms). 모르는 값은 1일로 본다. */
export function barMsFor(timeframe: string): number {
  const table: Record<string, number> = {
    '1m': 60_000, '5m': 300_000, '15m': 900_000, '30m': 1_800_000,
    '1H': 3_600_000, '4H': 14_400_000, '1D': 86_400_000, '1W': 604_800_000,
  };
  return table[timeframe] ?? 86_400_000;
}

/**
 * 아직 확정되지 않은 마지막 봉을 버린다.
 *
 * 왜: 진행 중인 봉의 고가·저가·종가로 손절/목표를 판정하면 그 봉이 끝나면서 결과가 바뀐다
 * (리페인팅). 결산은 확정봉만 본다.
 */
export function dropUnclosedBars<T extends { ts: string }>(candles: readonly T[], timeframe: string, nowMs = Date.now()): T[] {
  const barMs = barMsFor(timeframe);
  const closed = candles.filter((candle) => Date.parse(candle.ts) + barMs <= nowMs);
  return closed;
}

/**
 * 봉 시각 해석 — 정확 일치가 없으면 '그 시각 이후 첫 봉'을 쓴다.
 *
 * 왜: 봉을 다시 받아오면 정렬·결측 때문에 진입봉 ts 가 사라질 수 있다. 정확 일치만 고집하면
 * 그 항목이 영원히 OPEN 으로 남아 원장이 조용히 멈춘다(실제로 7/7 동결 사고가 있었다).
 */
export function resolveBarIndex(candles: readonly { ts: string }[], ts: string | null): { index: number; exact: boolean } {
  if (!candles.length || !ts) return { index: -1, exact: false };
  const exact = candles.findIndex((candle) => candle.ts === ts);
  if (exact >= 0) return { index: exact, exact: true };
  const target = Date.parse(ts);
  if (!Number.isFinite(target)) return { index: -1, exact: false };
  const index = candles.findIndex((candle) => Date.parse(candle.ts) >= target);
  return { index, exact: false };
}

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
  /**
   * 공시 회피 태그 — 신호 봉 직전 1봉 안에 회피 대상 공시가 있었으면 채운다.
   * 기록은 지우지 않는다. 태그별 성과를 나중에 비교하기 위해서다.
   */
  disclosure?: { type: string; report: string | null; eventDate: string; barDistance: number } | null;
  /** 공시 회피로 '신규 진입 금지' 판정을 받은 후보인가(기록은 계속한다). */
  entryBlocked?: boolean;
  /** 기록 시점 권고 비중(0~1). 계산 불가면 null. 주문 지시가 아니다. */
  sizeWeight?: number | null;
  /** 기록 시점 연 변동성(%). */
  annualVolPct?: number | null;
  /** 결산 사유(정상 청산이 아닌 경우). 예: ENTRY_BAR_MISSING */
  settleReason?: string | null;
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
  disclosure?: { type: string; report: string | null; eventDate: string; barDistance: number } | null;
  entryBlocked?: boolean;
  sizeWeight?: number | null;
  annualVolPct?: number | null;
}

/**
 * 후보 1건을 원장 항목으로. 진입가는 '다음 봉 시가'가 아직 없으면 PENDING_ENTRY 로 남긴다.
 * (다음 봉이 없는 상태에서 종가를 진입가로 쓰면 미래를 아는 셈이 된다.)
 */
export function buildEntry(input: OpenInput, candles: readonly Candle[]): LedgerEntry | null {
  const signalIndex = candles.findIndex((candle) => candle.ts === input.signalBarTs);
  if (signalIndex < 0) return null;
  // 진입봉 = 신호 봉 '다음' 봉. 신호 봉이 사라진 경우엔 신호 시각 이후 첫 봉을 쓴다(정확 일치 강제 금지).
  const direct = candles[signalIndex + 1] ?? null;
  const next = direct ?? candles.find((candle) => Date.parse(candle.ts) > Date.parse(input.signalBarTs)) ?? null;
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
    disclosure: input.disclosure ?? null,
    entryBlocked: input.entryBlocked === true,
    sizeWeight: input.sizeWeight ?? null,
    annualVolPct: input.annualVolPct ?? null,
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
  if (entry.entryPrice == null || !(entry.entryPrice > 0)) return entry;
  const resolved = resolveBarIndex(candles, entry.entryTs);
  if (resolved.index < 0) return entry;
  const entryIndex = resolved.index;
  const barMs = barMsFor(entry.timeframe);
  // 진입봉이 사라졌고 그 사이에 여러 봉이 비었다면 가격 경로를 알 수 없다 → 성과 계산 없이 정리한다.
  if (!resolved.exact && entry.entryTs) {
    const gapBars = (Date.parse(candles[entryIndex].ts) - Date.parse(entry.entryTs)) / barMs;
    if (gapBars > 1.5) {
      return {
        ...entry,
        status: 'EXPIRED',
        exitTs: candles[entryIndex].ts,
        exitPrice: null,
        grossPct: null,
        netPct: null,
        settleReason: 'ENTRY_BAR_MISSING',
        settledAt: now,
      };
    }
  }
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
  blocked: number;
  /** 가격 경로를 알 수 없어 성과 계산에서 제외한 건수(진입봉 소실 등). */
  dataGap?: number;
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
    avgSizeWeight: number | null;
  }>;
  gate?: LedgerPromotionGate;
  /** 공시 회피 태그 성적 — 태그된 건과 아닌 건의 결산 결과를 나눠 본다. */
  disclosure?: {
    tagged: number;
    avoidClosed: number;
    avoidAvgNetPct: number | null;
    cleanClosed: number;
    cleanAvgNetPct: number | null;
    types: Record<string, { tagged: number; closed: number; avgNetPct: number | null }>;
  };
  note: string;
}

const emptyMarket = () => ({
  entries: 0, closed: 0, open: 0, wins: 0,
  winRate: null as number | null, avgNetPct: null as number | null,
  profitFactor: null as number | null, maxDrawdownPct: null as number | null,
  lastSignalAt: null as string | null, avgSizeWeight: null as number | null,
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
    if (typeof entry.sizeWeight === 'number') {
      const previous = bucket.avgSizeWeight ?? 0;
      const count = ordered.filter((row) => row.market === entry.market && typeof row.sizeWeight === 'number').length;
      bucket.avgSizeWeight = Math.round((previous + (entry.sizeWeight - previous) / count) * 1000) / 1000;
    }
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
  const isClosed = (entry: LedgerEntry) => entry.netPct != null
    && ['TAKE', 'STOP', 'EXPIRED'].includes(entry.status);
  const avgOf = (slice: readonly LedgerEntry[]): number | null => {
    const values = slice.map((entry) => entry.netPct).filter((value): value is number => value != null);
    if (!values.length) return null;
    return Math.round((values.reduce((a, b) => a + b, 0) / values.length) * 1000) / 1000;
  };
  const tagged = ordered.filter((entry) => Boolean(entry.disclosure));
  const avoidClosed = tagged.filter(isClosed);
  const cleanClosed = ordered.filter((entry) => !entry.disclosure && isClosed(entry));
  const types: Record<string, { tagged: number; closed: number; avgNetPct: number | null }> = {};
  for (const entry of tagged) {
    const type = entry.disclosure?.type ?? 'OTHER';
    const bucket = types[type] ?? (types[type] = { tagged: 0, closed: 0, avgNetPct: null });
    bucket.tagged += 1;
    if (isClosed(entry)) bucket.closed += 1;
  }
  for (const key of Object.keys(types)) {
    types[key].avgNetPct = avgOf(tagged.filter((entry) => (entry.disclosure?.type ?? 'OTHER') === key));
  }
  return {
    generatedAt: now,
    totalEntries: ordered.length,
    open: ordered.filter((entry) => entry.status === 'OPEN').length,
    pending: ordered.filter((entry) => entry.status === 'PENDING_ENTRY').length,
    closed: closedTotal,
    blocked: ordered.filter((entry) => entry.entryBlocked === true).length,
    dataGap: ordered.filter((entry) => entry.settleReason != null).length,
    markets,
    disclosure: {
      tagged: tagged.length,
      avoidClosed: avoidClosed.length,
      avoidAvgNetPct: avgOf(avoidClosed),
      cleanClosed: cleanClosed.length,
      cleanAvgNetPct: avgOf(cleanClosed),
      types,
    },
    note: '관측 원장입니다. 주문 지시가 아니며, 표본이 쌓이기 전에는 성과로 해석하지 않습니다.',
  };
}

export interface LedgerGateSegment {
  label: string;
  closed: number;
  avgNetPct: number | null;
}

export interface LedgerPromotionGate {
  verdict: 'INSUFFICIENT_SAMPLE' | 'INSUFFICIENT_DAYS' | 'NEGATIVE_EDGE' | 'UNSTABLE_SEGMENTS' | 'PROMOTION_READY';
  closed: number;
  requiredClosed: number;
  elapsedDays: number;
  requiredDays: number;
  avgNetPct: number | null;
  segments: LedgerGateSegment[];
  reasons: string[];
  note: string;
}

export const PROMOTION_REQUIRED_CLOSED = 100;
export const PROMOTION_REQUIRED_DAYS = 14;

/**
 * 승격 게이트 — 표본·기간·구간 안정성 세 조건을 모두 통과해야 다음 단계(모의 100건)로 간다.
 *
 * 규칙:
 *  - 결산 100건 미만이면 성과를 말하지 않는다(INSUFFICIENT_SAMPLE).
 *  - 첫 신호로부터 14일 미만이면 시장 국면 1개만 본 것이므로 판정하지 않는다.
 *  - 전반/후반 구간의 평균 순손익 부호가 다르면 구간 선택 효과로 보고 불통과 처리한다.
 *  - 통과해도 '모의 100건 + 대표 승인' 전에는 실주문 근거가 아니다.
 */
export function evaluatePromotionGate(
  entries: readonly LedgerEntry[],
  now = new Date().toISOString(),
): LedgerPromotionGate {
  const closedEntries = entries
    .filter((entry) => entry.netPct != null && ['TAKE', 'STOP', 'EXPIRED'].includes(entry.status))
    .sort((a, b) => (a.signalBarTs < b.signalBarTs ? -1 : 1));
  const closed = closedEntries.length;
  const nets = closedEntries.map((entry) => entry.netPct as number);
  const avgNetPct = closed ? Math.round((nets.reduce((a, b) => a + b, 0) / closed) * 1000) / 1000 : null;
  const firstStamp = entries.length
    ? [...entries].sort((a, b) => (a.signalBarTs < b.signalBarTs ? -1 : 1))[0].signalBarTs
    : null;
  const elapsedDays = firstStamp
    ? Math.floor((Date.parse(now) - Date.parse(firstStamp)) / 86_400_000)
    : 0;

  const segmentOf = (label: string, slice: readonly LedgerEntry[]): LedgerGateSegment => {
    const values = slice.map((entry) => entry.netPct).filter((value): value is number => value != null);
    return {
      label,
      closed: values.length,
      avgNetPct: values.length ? Math.round((values.reduce((a, b) => a + b, 0) / values.length) * 1000) / 1000 : null,
    };
  };
  // 구간 안정성: 결산을 시간순으로 전반/후반으로 나눠 부호를 비교한다(상승/하락 국면 대용).
  const half = Math.floor(closed / 2);
  const segments: LedgerGateSegment[] = closed >= 4
    ? [segmentOf('전반', closedEntries.slice(0, half)), segmentOf('후반', closedEntries.slice(half))]
    : [];

  const reasons: string[] = [];
  let verdict: LedgerPromotionGate['verdict'];
  if (closed < PROMOTION_REQUIRED_CLOSED) {
    verdict = 'INSUFFICIENT_SAMPLE';
    reasons.push(`결산 ${closed}/${PROMOTION_REQUIRED_CLOSED}건 — 표본 부족`);
  } else if (elapsedDays < PROMOTION_REQUIRED_DAYS) {
    verdict = 'INSUFFICIENT_DAYS';
    reasons.push(`경과 ${elapsedDays}/${PROMOTION_REQUIRED_DAYS}일 — 기간 부족`);
  } else if ((avgNetPct ?? 0) <= 0) {
    verdict = 'NEGATIVE_EDGE';
    reasons.push(`건당 평균 ${avgNetPct}% — 비용 차감 후 엣지 없음`);
  } else if (segments.length === 2
    && (segments.some((segment) => segment.avgNetPct == null || segment.avgNetPct <= 0)
      || Math.sign(segments[0].avgNetPct as number) !== Math.sign(segments[1].avgNetPct as number))) {
    verdict = 'UNSTABLE_SEGMENTS';
    reasons.push(`전반 ${segments[0].avgNetPct}% / 후반 ${segments[1].avgNetPct}% — 구간 선택 효과 의심`);
  } else {
    verdict = 'PROMOTION_READY';
    reasons.push('표본·기간·구간 조건 통과 — 다음 단계는 모의 100건 + 대표 승인');
  }

  return {
    verdict,
    closed,
    requiredClosed: PROMOTION_REQUIRED_CLOSED,
    elapsedDays,
    requiredDays: PROMOTION_REQUIRED_DAYS,
    avgNetPct,
    segments,
    reasons,
    note: '승격 게이트는 실주문 허가가 아닙니다. 통과해도 모의 100건과 대표 승인이 남아 있습니다.',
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
  const payload = { ...summary, gate: evaluatePromotionGate(entries, summary.generatedAt) };
  await writeFile(path.join(dir, 'ledger-summary.json'), JSON.stringify(payload, null, 2), 'utf8');
}

export async function appendNewEntries(filePath: string, entries: readonly LedgerEntry[]): Promise<void> {
  if (!entries.length) return;
  await mkdir(path.dirname(filePath), { recursive: true });
  await appendFile(filePath, entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n', 'utf8');
}
