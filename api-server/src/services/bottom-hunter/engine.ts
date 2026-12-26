/**
 * Bottom Hunter — 순수 계산 엔진 (I/O 없음).
 *
 * 규칙:
 *  - 3값 논리 {T,F,U}. U는 "미충족"으로만 쓰고 절대 통과로 승격하지 않는다.
 *  - 입력 candles/auxCandles는 호출자가 "닫힌 봉"만, "asof 이전"만 잘라서 넘긴다.
 *    이 엔진은 배열의 마지막 봉을 현재 봉으로 보고 그 이전만 참조한다(미래 참조 없음).
 *  - 실행·주문 권한 없음(executionAuthority=NONE).
 */
import {
  GROUP_LABELS,
  type GroupId,
  type LaneConfig,
  type Tri,
} from './config';

export type CandidateState = 'NONE' | 'WATCH' | 'EARLY' | 'CONFIRM' | 'INVALIDATED' | 'EXPIRED';
export const ACTIVE_STATES: CandidateState[] = ['WATCH', 'EARLY', 'CONFIRM'];

export interface Candle {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface FlowPoint {
  dt: string; // YYYYMMDD (KST)
  instNetDaily: number | null;
  foreignNetDaily: number | null;
}

// ───────────────────────── 3값 Kleene ─────────────────────────
export function tNot(a: Tri): Tri {
  return a === 'T' ? 'F' : a === 'F' ? 'T' : 'U';
}
export function tAnd(...xs: Tri[]): Tri {
  if (xs.includes('F')) return 'F';
  if (xs.includes('U')) return 'U';
  return 'T';
}
export function tOr(...xs: Tri[]): Tri {
  if (xs.includes('T')) return 'T';
  if (xs.includes('U')) return 'U';
  return 'F';
}
/** 조건 boolean | null(데이터 부족) → Tri */
export function tri(cond: boolean | null | undefined): Tri {
  if (cond === null || cond === undefined) return 'U';
  return cond ? 'T' : 'F';
}
export function clamp01(x: number): number {
  if (!Number.isFinite(x)) return 0;
  return x < 0 ? 0 : x > 1 ? 1 : x;
}

// ───────────────────────── 지표 ─────────────────────────
function emaSeries(values: number[], period: number): (number | null)[] {
  const out: (number | null)[] = new Array(values.length).fill(null);
  if (values.length < period) return out;
  const k = 2 / (period + 1);
  let acc = 0;
  for (let i = 0; i < period; i++) acc += values[i];
  let prev = acc / period;
  out[period - 1] = prev;
  for (let i = period; i < values.length; i++) {
    prev = values[i] * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 0 ? (s[m - 1] + s[m]) / 2 : s[m];
}

function percentileRank(values: number[], target: number): number | null {
  if (values.length === 0) return null;
  let le = 0;
  for (const v of values) if (v <= target) le++;
  return le / values.length;
}

function trueRanges(candles: Candle[]): number[] {
  const out: number[] = [];
  for (let i = 1; i < candles.length; i++) {
    const c = candles[i];
    const p = candles[i - 1];
    out.push(Math.max(c.high - c.low, Math.abs(c.high - p.close), Math.abs(c.low - p.close)));
  }
  return out;
}

function lastAverage(values: number[], period: number): number | null {
  if (values.length < period) return null;
  const slice = values.slice(values.length - period);
  return slice.reduce((a, b) => a + b, 0) / slice.length;
}

function rsiSeries(closes: number[], period = 14): (number | null)[] {
  const out: (number | null)[] = new Array(closes.length).fill(null);
  if (closes.length <= period) return out;
  for (let i = period; i < closes.length; i++) {
    let gain = 0;
    let loss = 0;
    for (let j = i - period + 1; j <= i; j++) {
      const d = closes[j] - closes[j - 1];
      if (d > 0) gain += d;
      else loss -= d;
    }
    const avgG = gain / period;
    const avgL = loss / period;
    if (avgL === 0) out[i] = 100;
    else out[i] = 100 - 100 / (1 + avgG / avgL);
  }
  return out;
}

function fmtKstDate(epochMs: number): string {
  const d = new Date(epochMs + 9 * 3600 * 1000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}${m}${day}`;
}

// ───────────────────────── 스냅샷 ─────────────────────────
export interface Snapshot {
  index: number;
  bars: number;
  lastBarTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  ema20: number | null;
  ema20SlopeUp: boolean | null;
  ema50: number | null;
  atr14: number | null;
  atr50: number | null;
  atrPct: number | null;
  lowN: number | null;
  highN: number | null;
  maxHighPrevM: number | null;
  ret5: number | null;
  ret20: number | null;
  swingLow: number | null;
  volMed20: number | null;
  volRatio: number | null;
  volExpandCount: number | null;
  rangePctile10: number | null;
  rsi14: number | null;
  rsiRebound: boolean | null;
  macdHist: number | null;
  macdHistPrev: number | null;
  vwap: number | null;
  pocProxy: number | null;
  auxBars: number;
  flowInstZ20: number | null;
  flowForZ20: number | null;
  flowBothNetBuy: boolean | null;
  flowDate: string | null;
  flowRowsUsed: number;
}

function computeZ20(values: number[]): number | null {
  if (values.length < 20) return null;
  const slice = values.slice(-20);
  const mean = slice.reduce((a, b) => a + b, 0) / slice.length;
  const varr = slice.reduce((a, b) => a + (b - mean) * (b - mean), 0) / slice.length;
  const sd = Math.sqrt(varr);
  if (!Number.isFinite(sd) || sd === 0) return null;
  return (slice[slice.length - 1] - mean) / sd;
}

export function buildSnapshot(
  candles: Candle[],
  auxCandles: Candle[],
  flows: FlowPoint[],
  lane: LaneConfig,
): Snapshot | null {
  if (candles.length === 0) return null;
  const i = candles.length - 1;
  const c = candles[i];
  const closes = candles.map((x) => x.close);

  const ema20Arr = emaSeries(closes, 20);
  const ema50Arr = emaSeries(closes, 50);
  const ema20 = ema20Arr[i];
  const ema20SlopeUp = i >= 3 && ema20Arr[i] !== null && ema20Arr[i - 3] !== null
    ? (ema20Arr[i] as number) > (ema20Arr[i - 3] as number)
    : null;

  const trs = trueRanges(candles);
  const atr14 = lastAverage(trs, 14);
  const atr50 = lastAverage(trs, 50);
  const atrPct = atr14 !== null && c.close > 0 ? atr14 / c.close : null;

  const N = lane.structureWindow;
  const lowN = candles.length >= N ? Math.min(...candles.slice(-N).map((x) => x.low)) : null;
  const highN = candles.length >= N ? Math.max(...candles.slice(-N).map((x) => x.high)) : null;

  const M = lane.breakoutWindow;
  const maxHighPrevM = candles.length >= M + 1
    ? Math.max(...candles.slice(-M - 1, -1).map((x) => x.high))
    : null;

  const closeAt = (back: number): number | null => (i - back >= 0 ? closes[i - back] : null);
  const c5 = closeAt(5);
  const c20 = closeAt(20);
  const ret5 = c5 !== null && c5 > 0 ? c.close / c5 - 1 : null;
  const ret20 = c20 !== null && c20 > 0 ? c.close / c20 - 1 : null;

  const K = lane.swingWindow;
  const swingLow = candles.length >= K ? Math.min(...candles.slice(-K).map((x) => x.low)) : null;

  const prior20Vols = i >= 20 ? candles.slice(i - 20, i).map((x) => x.volume) : [];
  const volMed20 = median(prior20Vols);
  const volRatio = volMed20 !== null && volMed20 > 0 ? c.volume / volMed20 : null;

  let volExpandCount: number | null = null;
  if (i >= 59) {
    const window60 = candles.slice(i - 59, i + 1).map((x) => x.volume);
    const sorted = [...window60].sort((a, b) => a - b);
    const p60 = sorted[Math.floor(sorted.length * 0.6)];
    let cnt = 0;
    for (let t = i - 4; t <= i; t++) {
      if (t >= 0 && candles[t].volume >= p60) cnt++;
    }
    volExpandCount = cnt;
  }

  let rangePctile10: number | null = null;
  if (i >= 69) {
    const ranges: number[] = [];
    for (let t = i - 59; t <= i; t++) {
      const seg = candles.slice(t - 9, t + 1);
      const hi = Math.max(...seg.map((x) => x.high));
      const lo = Math.min(...seg.map((x) => x.low));
      ranges.push(candles[t].close > 0 ? (hi - lo) / candles[t].close : 0);
    }
    rangePctile10 = percentileRank(ranges, ranges[ranges.length - 1]);
  }

  const rsi = rsiSeries(closes, 14);
  const rsi14 = rsi[i];
  let rsiRebound: boolean | null = null;
  if (rsi14 !== null && i >= 3) {
    const prevVals = [rsi[i - 1], rsi[i - 2], rsi[i - 3]].filter((x): x is number => x !== null);
    if (prevVals.length === 3) rsiRebound = rsi14 > 45 && Math.min(...prevVals) < 40;
  }

  const ema12 = emaSeries(closes, 12);
  const ema26 = emaSeries(closes, 26);
  const macdLine: number[] = [];
  const macdIdx: number[] = [];
  for (let t = 0; t < closes.length; t++) {
    if (ema12[t] !== null && ema26[t] !== null) {
      macdLine.push((ema12[t] as number) - (ema26[t] as number));
      macdIdx.push(t);
    }
  }
  let macdHist: number | null = null;
  let macdHistPrev: number | null = null;
  if (macdLine.length >= 10 && macdIdx[macdIdx.length - 1] === i) {
    const sig = emaSeries(macdLine, 9);
    const last = macdLine.length - 1;
    if (sig[last] !== null) macdHist = macdLine[last] - (sig[last] as number);
    if (last >= 1 && sig[last - 1] !== null) macdHistPrev = macdLine[last - 1] - (sig[last - 1] as number);
  }

  // VWAP / POC proxy: 60m 보조 봉 최근 구간
  let vwap: number | null = null;
  let pocProxy: number | null = null;
  const auxBars = auxCandles.length;
  if (auxBars >= 20) {
    const seg = auxCandles.slice(-Math.min(auxBars, 480));
    let pv = 0;
    let vv = 0;
    const points: Array<{ tp: number; v: number }> = [];
    for (const b of seg) {
      const tp = (b.high + b.low + b.close) / 3;
      pv += tp * b.volume;
      vv += b.volume;
      points.push({ tp, v: b.volume });
    }
    if (vv > 0) vwap = pv / vv;
    const sortedPts = [...points].sort((a, b) => a.tp - b.tp);
    const totalV = sortedPts.reduce((a, b) => a + b.v, 0);
    if (totalV > 0) {
      let acc = 0;
      for (const p of sortedPts) {
        acc += p.v;
        if (acc >= totalV * 0.5) {
          pocProxy = p.tp;
          break;
        }
      }
    }
  }

  // KR 수급: asof(KST) 이전 영업일까지만 사용
  let flowInstZ20: number | null = null;
  let flowForZ20: number | null = null;
  let flowBothNetBuy: boolean | null = null;
  let flowDate: string | null = null;
  let flowRowsUsed = 0;
  if (lane.hasFlows && flows.length > 0) {
    const asofDate = fmtKstDate(c.time);
    const eligible = flows.filter((f) => /^\d{8}$/.test(f.dt) && f.dt < asofDate);
    if (eligible.length > 0) {
      const last = eligible[eligible.length - 1];
      flowDate = last.dt;
      const instVals = eligible
        .map((f) => f.instNetDaily)
        .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
      const forVals = eligible
        .map((f) => f.foreignNetDaily)
        .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
      flowRowsUsed = eligible.length;
      flowInstZ20 = instVals.length >= 20 ? computeZ20(instVals) : null;
      flowForZ20 = forVals.length >= 20 ? computeZ20(forVals) : null;
      // 결측을 0(순매수 아님)으로 바꾸지 않는다 — 둘 중 하나라도 결측이면 UNKNOWN(null).
      flowBothNetBuy = last.instNetDaily !== null && last.foreignNetDaily !== null
        ? (last.instNetDaily > 0 && last.foreignNetDaily > 0)
        : null;
    }
  }

  return {
    index: i,
    bars: candles.length,
    lastBarTime: c.time,
    open: c.open,
    high: c.high,
    low: c.low,
    close: c.close,
    volume: c.volume,
    ema20,
    ema20SlopeUp,
    ema50: ema50Arr[i],
    atr14,
    atr50,
    atrPct,
    lowN,
    highN,
    maxHighPrevM,
    ret5,
    ret20,
    swingLow,
    volMed20,
    volRatio,
    volExpandCount,
    rangePctile10,
    rsi14,
    rsiRebound,
    macdHist,
    macdHistPrev,
    vwap,
    pocProxy,
    auxBars,
    flowInstZ20,
    flowForZ20,
    flowBothNetBuy,
    flowDate,
    flowRowsUsed,
  };
}

// ───────────────────────── 그룹 평가 ─────────────────────────
export interface GroupResult {
  id: GroupId;
  label: string;
  status: Tri;
  detail: string;
  value: number | null;
  threshold: string;
  score: number | null;
}

export function isGroupEnabled(lane: LaneConfig, id: GroupId): boolean {
  return lane.weights[id] > 0 && !lane.unavailableGroups[id];
}

export function evaluateGroups(
  snap: Snapshot,
  lane: LaneConfig,
  rsRank: number | null,
): GroupResult[] {
  const { close, ema20, atr14, atrPct, lowN, ret20, atr50, volRatio, volExpandCount, rangePctile10 } = snap;
  const results: GroupResult[] = [];

  // E1 구조
  {
    const c1 = ema20 !== null ? close > ema20 : null;
    const c2 = lowN !== null && atr14 !== null ? close >= lowN + 0.5 * atr14 : null;
    const c3 = lowN !== null && atr14 !== null ? close <= lowN + 3 * atr14 : null;
    const c4 = ret20 !== null ? ret20 <= lane.volCap20 : null;
    const c5 = rsRank !== null ? rsRank >= 0.7 : null;
    const status = tAnd(tri(c1), tri(c2), tri(c3), tri(c4), tri(c5));
    const posScore = lowN !== null && atr14 !== null && atr14 > 0
      ? clamp01(1 - (close - lowN) / (3 * atr14))
      : 0;
    const score = 0.35 * (rsRank ?? 0.5) + 0.35 * posScore + 0.30 * (c1 ? 1 : 0);
    results.push({
      id: 'E1',
      label: GROUP_LABELS.E1,
      status,
      detail: `close>ema20=${String(c1)} / 저점근접=${String(c2)} / 과확장아님=${String(c3)} / 20봉수익률<=${lane.volCap20}=${String(c4)} / rs>=0.70=${String(c5)}`,
      value: ret20,
      threshold: `rs>=0.70, ret20<=${lane.volCap20}`,
      score: clamp01(score),
    });
  }

  // E2 압축·변동성
  {
    const atrRatio = atr14 !== null && atr50 !== null && atr50 > 0 ? atr14 / atr50 : null;
    const cA = atrRatio !== null ? atrRatio <= 0.8 : null;
    const cB = rangePctile10 !== null ? rangePctile10 <= 0.35 : null;
    const status = tOr(tri(cA), tri(cB));
    const score = 0.5 * clamp01(1.2 - (atrRatio ?? 1.2)) + 0.5 * clamp01(1 - (rangePctile10 ?? 1));
    results.push({
      id: 'E2',
      label: GROUP_LABELS.E2,
      status,
      detail: `ATR14/ATR50=${atrRatio === null ? 'UNKNOWN' : atrRatio.toFixed(2)} / 10봉레인지백분위=${rangePctile10 === null ? 'UNKNOWN' : rangePctile10.toFixed(2)}`,
      value: atrRatio,
      threshold: 'atrRatio<=0.80 또는 rangePctile10<=0.35',
      score: clamp01(score),
    });
  }

  // E3 거래량·거래대금
  {
    const cA = volRatio !== null ? volRatio >= 1.5 : null;
    const cB = volExpandCount !== null ? volExpandCount >= 2 : null;
    const status = tOr(tri(cA), tri(cB));
    const score = 0.6 * clamp01(((volRatio ?? 1) - 1) / 2) + 0.4 * clamp01((volExpandCount ?? 0) / 5);
    results.push({
      id: 'E3',
      label: GROUP_LABELS.E3,
      status,
      detail: `volRatio20=${volRatio === null ? 'UNKNOWN' : volRatio.toFixed(2)} / 최근5봉 상위40% 거래량 개수=${volExpandCount === null ? 'UNKNOWN' : volExpandCount}`,
      value: volRatio,
      threshold: 'volRatio>=1.5 또는 volExpand>=2',
      score: clamp01(score),
    });
  }

  // E4 수급·포지셔닝
  {
    const unavailable = lane.unavailableGroups.E4;
    if (unavailable) {
      results.push({
        id: 'E4',
        label: GROUP_LABELS.E4,
        status: 'U',
        detail: `미확보(${unavailable}) — 대리 지표 사용 안 함`,
        value: null,
        threshold: 'KR: 기관/외국인 z20>=1 또는 동반 순매수',
        score: null,
      });
    } else if (!lane.hasFlows) {
      results.push({
        id: 'E4',
        label: GROUP_LABELS.E4,
        status: 'U',
        detail: '수급 데이터 없음',
        value: null,
        threshold: 'KR: 기관/외국인 z20>=1 또는 동반 순매수',
        score: null,
      });
    } else {
      const zi = snap.flowInstZ20;
      const zf = snap.flowForZ20;
      const both = snap.flowBothNetBuy;
      if (snap.flowDate === null) {
        results.push({
          id: 'E4',
          label: GROUP_LABELS.E4,
          status: 'U',
          detail: '수급 이력 없음/지연',
          value: null,
          threshold: 'KR: 기관/외국인 z20>=1 또는 동반 순매수',
          score: null,
        });
      } else {
        const status = tOr(tri(zi !== null ? zi >= 1 : null), tri(zf !== null ? zf >= 1 : null), tri(both));
        const maxZ = Math.max(zi ?? 0, zf ?? 0);
        results.push({
          id: 'E4',
          label: GROUP_LABELS.E4,
          status,
          detail: `기관z20=${zi === null ? 'UNKNOWN' : zi.toFixed(2)} / 외국인z20=${zf === null ? 'UNKNOWN' : zf.toFixed(2)} / 동반순매수=${String(both)} / 기준일=${snap.flowDate}`,
          value: maxZ,
          threshold: 'z20>=1 또는 동반 순매수 (i-1영업일까지)',
          score: clamp01(maxZ / 2),
        });
      }
    }
  }

  // E5 VWAP·가격대
  {
    const ok = snap.vwap !== null && snap.pocProxy !== null
      && Number.isFinite(snap.vwap) && Number.isFinite(snap.pocProxy);
    if (!ok) {
      results.push({
        id: 'E5',
        label: GROUP_LABELS.E5,
        status: 'U',
        detail: `60m 보조봉 부족(${snap.auxBars}봉) — VWAP/POC 계산 불가`,
        value: null,
        threshold: 'close>VWAP 그리고 close>=POC(proxy)',
        score: null,
      });
    } else {
      const vwap = snap.vwap as number;
      const poc = snap.pocProxy as number;
      const status = tAnd(tri(close > vwap), tri(close >= poc));
      const dist = close > 0 ? (close - vwap) / close : 0;
      const score = 0.5 * clamp01(0.5 + dist / 0.05) + 0.5 * (close >= poc ? 1 : 0);
      results.push({
        id: 'E5',
        label: GROUP_LABELS.E5,
        status,
        detail: `close>VWAP=${close > vwap} / close>=POCproxy=${close >= poc} (VWAP=${vwap.toPrecision(8)}, POCproxy=${poc.toPrecision(8)}, 대리값)`,
        value: dist,
        threshold: 'close>VWAP 그리고 close>=POC(거래량가중 중위가 대리)',
        score: clamp01(score),
      });
    }
  }

  // E6 추세전환
  {
    const macdTurn = snap.macdHist !== null && snap.macdHistPrev !== null
      ? snap.macdHist > 0 && snap.macdHistPrev <= 0
      : null;
    const macdPos = snap.macdHist !== null && snap.macdHist > 0;
    const status = tOr(tri(snap.ema20SlopeUp), tri(macdTurn), tri(snap.rsiRebound));
    const score = (
      (snap.ema20SlopeUp ? 1 : 0)
      + (macdPos ? 1 : 0)
      + (snap.rsiRebound ? 1 : 0)
    ) / 3;
    results.push({
      id: 'E6',
      label: GROUP_LABELS.E6,
      status,
      detail: `EMA20기울기↑=${String(snap.ema20SlopeUp)} / MACD히스토그램>0=${String(macdPos)} / RSI반등=${String(snap.rsiRebound)}`,
      value: snap.rsi14,
      threshold: 'EMA기울기↑ 또는 MACD 반전 또는 RSI 반등',
      score: clamp01(score),
    });
  }

  return results;
}

// ───────────────────────── 게이트 ─────────────────────────
export interface GateResult {
  data: Tri;
  liquidity: Tri;
  price: Tri;
  volCap: Tri;
  details: Record<string, string>;
}

export function evaluateGates(
  snap: Snapshot,
  lane: LaneConfig,
  medianDailyValue: number | null,
): GateResult {
  const dataOk = snap.bars >= lane.minHistory
    && snap.lastBarTime > 0
    && snap.close > 0
    && Number.isFinite(snap.volume);
  const liquidity = medianDailyValue === null ? 'U' : tri(medianDailyValue >= lane.liqMin);
  const price = tri(snap.close > 0);
  const volCap = snap.ret20 === null ? 'U' : tri(snap.ret20 <= lane.volCap20);
  return {
    data: snap.bars === 0 ? 'U' : tri(dataOk),
    liquidity,
    price,
    volCap,
    details: {
      minHistory: `${snap.bars}/${lane.minHistory}`,
      liquidity: medianDailyValue === null ? 'UNKNOWN' : `${medianDailyValue} vs ${lane.liqMin}`,
      volCap: snap.ret20 === null ? 'UNKNOWN' : snap.ret20.toFixed(4),
    },
  };
}

export function gatesAllTrue(g: GateResult): boolean {
  return g.data === 'T' && g.liquidity === 'T' && g.price === 'T' && g.volCap === 'T';
}

// ───────────────────────── SETUP / 확인 / 무효화 ─────────────────────────
export interface SetupResult {
  status: Tri;
  detail: string;
}

export function evaluateSetup(snap: Snapshot, groups: GroupResult[]): SetupResult {
  const e2 = groups.find((g) => g.id === 'E2');
  const nearLow = snap.lowN !== null && snap.atr14 !== null
    ? tri(snap.close >= snap.lowN + 0.5 * snap.atr14)
    : 'U';
  const notExtended = snap.lowN !== null && snap.atr14 !== null
    ? tri(snap.close <= snap.lowN + 3 * snap.atr14)
    : 'U';
  const compression = tOr(e2 ? e2.status : 'U', tri(snap.rangePctile10 !== null ? snap.rangePctile10 <= 0.5 : null));
  const structure = tOr(
    tri(snap.highN !== null ? snap.close >= 0.9 * snap.highN : null),
    tri(snap.ema20SlopeUp),
  );
  const status = tAnd(nearLow, notExtended, compression, structure);
  return {
    status,
    detail: `저점근접=${nearLow} / 과확장아님=${notExtended} / 압축또는평탄=${compression} / 구조회복=${structure}`,
  };
}

export interface ConfirmChecks {
  c1Breakout: Tri;
  c2Volume: Tri;
  c3FlowOrStrength: Tri;
  c4VwapPoc: Tri;
  details: Record<string, string>;
}

export function evaluateConfirms(
  snap: Snapshot,
  groups: GroupResult[],
  lane: LaneConfig,
  rsRank: number | null,
): ConfirmChecks {
  const e3 = groups.find((g) => g.id === 'E3');
  const e4 = groups.find((g) => g.id === 'E4');
  const e5 = groups.find((g) => g.id === 'E5');
  const e4Usable = isGroupEnabled(lane, 'E4') && e4 !== undefined;
  const c3 = tOr(e4Usable ? e4.status : 'U', tri(rsRank !== null ? rsRank >= 0.8 : null));
  return {
    c1Breakout: tri(snap.maxHighPrevM !== null ? snap.close > snap.maxHighPrevM : null),
    c2Volume: e3 ? e3.status : 'U',
    c3FlowOrStrength: c3,
    c4VwapPoc: e5 ? e5.status : 'U',
    details: {
      c1: snap.maxHighPrevM === null ? 'UNKNOWN' : `close ${snap.close} vs prevMaxHigh ${snap.maxHighPrevM}`,
      c3: e4Usable ? `E4 또는 rs>=0.80` : `rs>=0.80 (E4 미사용)`,
    },
  };
}

export interface InvalidationResult {
  status: Tri;
  triggers: Array<{ code: string; condition: string; currentValue: string; distancePct: number | null; active: boolean }>;
}

export interface StoredCandidate {
  state: CandidateState;
  anchorTime: number;
  anchorBase: number;
  anchorAtr: number;
  swingLow: number;
  lastScanAt: number;
  lastStateChangeAt: number;
  peakState: 'WATCH' | 'EARLY' | 'CONFIRM';
  cooldownUntil: number;
}

export function evaluateInvalidation(
  snap: Snapshot,
  lane: LaneConfig,
  prev: StoredCandidate | null,
): InvalidationResult {
  const triggers: InvalidationResult['triggers'] = [];
  const swingOk = snap.swingLow !== null && snap.atr14 !== null;
  const swingLevel = swingOk ? (snap.swingLow as number) - 0.5 * (snap.atr14 as number) : null;
  triggers.push({
    code: 'SWING_LOW_BREAK',
    condition: 'close < 최근 구조저점 - 0.5×ATR',
    currentValue: swingLevel === null ? 'UNKNOWN' : String(swingLevel),
    distancePct: swingLevel !== null && snap.close > 0 ? (snap.close - swingLevel) / snap.close : null,
    active: swingLevel !== null ? snap.close < swingLevel : false,
  });
  if (prev) {
    const failLevel = prev.anchorBase * (1 - lane.failPct);
    triggers.push({
      code: 'ANCHOR_FAIL_PCT',
      condition: `close < 기준가×(1-${lane.failPct})`,
      currentValue: String(failLevel),
      distancePct: snap.close > 0 ? (snap.close - failLevel) / snap.close : null,
      active: snap.close < failLevel,
    });
    const atrLevel = prev.anchorBase - lane.failAtrMult * prev.anchorAtr;
    triggers.push({
      code: 'ANCHOR_FAIL_ATR',
      condition: `close < 기준가 - ${lane.failAtrMult}×ATR(진입시점)`,
      currentValue: String(atrLevel),
      distancePct: snap.close > 0 ? (snap.close - atrLevel) / snap.close : null,
      active: snap.close < atrLevel,
    });
  }
  const status: Tri = triggers.some((t) => t.active) ? 'T' : 'F';
  return { status, triggers };
}

// ───────────────────────── 상태 결정 ─────────────────────────
export interface StateContext {
  lane: LaneConfig;
  gates: GateResult;
  setup: SetupResult;
  groups: GroupResult[];
  confirms: ConfirmChecks;
  invalidation: InvalidationResult;
  prev: StoredCandidate | null;
  newsBarsSinceAnchor: number;
  now: number;
}

export interface StateDecision {
  state: CandidateState;
  reason: string;
  reasonCodes: string[];
}

export function countTrueGroups(groups: GroupResult[], lane: LaneConfig): number {
  return groups.filter((g) => isGroupEnabled(lane, g.id) && g.status === 'T').length;
}

export function decideState(ctx: StateContext): StateDecision {
  const { lane, gates, setup, groups, confirms, invalidation, prev, now } = ctx;
  const active = prev !== null && ACTIVE_STATES.includes(prev.state);
  const tGroups = countTrueGroups(groups, lane);
  const coreTrue = groups.some(
    (g) => (g.id === 'E1' || g.id === 'E2' || g.id === 'E6') && g.status === 'T',
  );
  const gateValues: Tri[] = [gates.data, gates.liquidity, gates.price, gates.volCap];

  // 무효화는 "이전에 관찰 중이던 후보"에만 적용한다. 후보 이력이 없는 종목이
  // 구조저점 아래에 있다는 이유만으로 INVALIDATED 가 되면 상태 전이/모집단 집계가 오염된다.
  if (active && invalidation.status === 'T') {
    return { state: 'INVALIDATED', reason: '무효화 조건 성립', reasonCodes: ['INVALIDATED_TRIGGER'] };
  }
  if (active && prev !== null && ctx.newsBarsSinceAnchor > lane.ttlBars) {
    return { state: 'EXPIRED', reason: `관찰 기간(${lane.ttlBars}봉) 초과`, reasonCodes: ['TTL_EXCEEDED'] };
  }
  if (gateValues.includes('F')) {
    const codes = [] as string[];
    if (gates.data === 'F') codes.push('GATE_DATA');
    if (gates.liquidity === 'F') codes.push('GATE_LIQUIDITY');
    if (gates.price === 'F') codes.push('GATE_PRICE');
    if (gates.volCap === 'F') codes.push('GATE_VOLCAP');
    return { state: 'NONE', reason: '필수 게이트 미충족', reasonCodes: codes };
  }
  if (gateValues.includes('U')) {
    const codes = [] as string[];
    if (gates.data === 'U') codes.push('GATE_DATA_UNKNOWN');
    if (gates.liquidity === 'U') codes.push('GATE_LIQUIDITY_UNKNOWN');
    if (gates.price === 'U') codes.push('GATE_PRICE_UNKNOWN');
    if (gates.volCap === 'U') codes.push('GATE_VOLCAP_UNKNOWN');
    if (active && prev !== null) {
      return { state: prev.state, reason: '게이트 판정불가 → 상태 동결', reasonCodes: [...codes, 'STATE_FROZEN'] };
    }
    return { state: 'NONE', reason: '게이트 판정불가(UNKNOWN은 통과 아님)', reasonCodes: codes };
  }
  // 무효화·만료된 뒤에는 쿨다운이 끝날 때까지 같은 종목을 새 후보로 재등록하지 않는다.
  if (prev !== null && prev.cooldownUntil > now && !ACTIVE_STATES.includes(prev.state)) {
    return { state: 'NONE', reason: '무효화/만료 후 재진입 대기', reasonCodes: ['COOLDOWN'] };
  }

  const confirmTrue = [confirms.c1Breakout, confirms.c2Volume, confirms.c3FlowOrStrength, confirms.c4VwapPoc]
    .filter((x) => x === 'T').length;
  const priceConfirm = confirms.c1Breakout === 'T' || confirms.c4VwapPoc === 'T';

  if (confirmTrue >= 2 && priceConfirm && setup.status === 'T' && tGroups >= 2 && coreTrue) {
    return {
      state: 'CONFIRM',
      reason: `확인요소 ${confirmTrue}개 성립(가격확인 포함)`,
      reasonCodes: ['CONFIRM_OK'],
    };
  }
  if (setup.status === 'T' && tGroups >= 2 && coreTrue) {
    return {
      state: 'EARLY',
      reason: `초기징후 ${tGroups}개 성립, 추가 확인 부족`,
      reasonCodes: ['EARLY_OK'],
    };
  }
  if (setup.status === 'T' && tGroups >= 1) {
    return { state: 'WATCH', reason: '구조는 성립하나 증거 1개 이하', reasonCodes: ['WATCH_WEAK_EVIDENCE'] };
  }
  if (setup.status === 'U' && tGroups >= 1) {
    return { state: 'WATCH', reason: '구조 판정불가(U) + 증거 존재 → 관찰', reasonCodes: ['WATCH_SETUP_UNKNOWN'] };
  }
  return { state: 'NONE', reason: '후보 조건 미충족', reasonCodes: ['NO_SETUP_OR_EVIDENCE'] };
}

// ───────────────────────── 점수 ─────────────────────────
export interface ScoreBreakdown {
  total: number;
  confidence: number;
  components: Array<{ group: GroupId; weight: number; score: number | null; status: Tri; contribution: number | null; excluded: string | null }>;
  penalties: Array<{ code: string; points: number; note: string }>;
  evaluatedWeight: number;
  methodVersion: string;
}

export function computeScore(
  groups: GroupResult[],
  lane: LaneConfig,
  snap: Snapshot,
  medianDailyValue: number | null,
  stale: boolean,
): ScoreBreakdown {
  const components: ScoreBreakdown['components'] = [];
  let wSum = 0;
  let wsSum = 0;
  let enabledCount = 0;
  let evaluatedCount = 0;

  for (const g of groups) {
    const weight = lane.weights[g.id];
    const unavailable = lane.unavailableGroups[g.id];
    if (unavailable) {
      components.push({ group: g.id, weight, score: null, status: g.status, contribution: null, excluded: unavailable });
      continue;
    }
    if (weight <= 0) {
      components.push({ group: g.id, weight, score: null, status: g.status, contribution: null, excluded: 'WEIGHT_ZERO' });
      continue;
    }
    enabledCount++;
    if (g.status === 'U' || g.score === null) {
      components.push({ group: g.id, weight, score: null, status: g.status, contribution: null, excluded: 'STATUS_UNKNOWN' });
      continue;
    }
    evaluatedCount++;
    wSum += weight;
    wsSum += weight * g.score;
    components.push({ group: g.id, weight, score: g.score, status: g.status, contribution: null, excluded: null });
  }

  const raw = wSum > 0 ? wsSum / wSum : 0;
  for (const c of components) {
    if (c.score !== null && wSum > 0) c.contribution = Math.round(100 * (c.weight * c.score) / wSum * 10) / 10;
  }

  const penalties: ScoreBreakdown['penalties'] = [];
  if (snap.atrPct !== null && snap.atrPct > 0.08) {
    penalties.push({ code: 'VOLATILITY_HIGH', points: 5, note: `ATR%=${(snap.atrPct * 100).toFixed(2)}>8%` });
  }
  if (medianDailyValue !== null && medianDailyValue < lane.liqMin * 2) {
    penalties.push({ code: 'LIQUIDITY_NEAR_MIN', points: 5, note: `중위거래대금<${lane.liqMin * 2}` });
  }
  if (stale) penalties.push({ code: 'DATA_STALE', points: 5, note: '마지막 봉 신선도 기준 초과' });
  penalties.push({ code: 'ADJUSTMENT_UNVERIFIED', points: 3, note: '가격 조정(분할·병합) 메타데이터 미보유' });
  if (snap.bars < lane.minHistory * 1.5) {
    penalties.push({ code: 'NEW_LISTING', points: 3, note: `히스토리 ${snap.bars}봉` });
  }

  const penaltyTotal = Math.min(25, penalties.reduce((a, b) => a + b.points, 0));
  const total = Math.max(0, Math.min(100, Math.round((100 * raw - penaltyTotal) * 10) / 10));
  const confidence = enabledCount > 0 ? Math.round((evaluatedCount / enabledCount) * 1000) / 1000 : 0;

  return {
    total,
    confidence,
    components,
    penalties,
    evaluatedWeight: Math.round(wSum * 1000) / 1000,
    methodVersion: 'score-v1',
  };
}
