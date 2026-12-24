/**
 * 전문 트레이딩 차트 보조지표 계산 (실제 OHLCV 캔들만 사용, 값이 부족한 구간은 null).
 * TradingView에서 널리 쓰는 지표 중 서버 추가 호출 없이 캔들만으로 계산 가능한 것들.
 * 모든 함수는 입력 캔들과 같은 길이의 배열을 돌려준다(계산 불가 구간은 null).
 */
export type ProCandle = { time: number; open: number; high: number; low: number; close: number; volume: number };
export type ProSeries = Array<number | null>;

function isNum(v: number | null | undefined): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function trueRange(candles: ReadonlyArray<ProCandle>, i: number): number {
  const c = candles[i];
  if (i === 0) return c.high - c.low;
  const pc = candles[i - 1].close;
  return Math.max(c.high - c.low, Math.abs(c.high - pc), Math.abs(c.low - pc));
}

function smaOf(values: ReadonlyArray<number>, period: number, i: number): number | null {
  if (i < period - 1) return null;
  let s = 0;
  for (let k = i - period + 1; k <= i; k += 1) s += values[k];
  return s / period;
}

/** Wilder 평활 (RSI·ATR·ADX 공통) */
function wilderSeries(values: ReadonlyArray<number>, period: number, startIndex: number): ProSeries {
  const out: ProSeries = new Array(values.length).fill(null);
  let prev: number | null = null;
  let seed = 0;
  for (let i = startIndex; i < values.length; i += 1) {
    const v = values[i];
    if (prev == null) {
      seed += v;
      if (i - startIndex + 1 === period) { prev = seed / period; out[i] = prev; }
    } else {
      prev = (prev * (period - 1) + v) / period;
      out[i] = prev;
    }
  }
  return out;
}

/** ATR(14) — Wilder. 가격 단위. */
export function atrSeries(candles: ReadonlyArray<ProCandle>, period = 14): ProSeries {
  if (candles.length < period + 1) return new Array(candles.length).fill(null);
  const tr = candles.map((_, i) => trueRange(candles, i));
  return wilderSeries(tr, period, 1);
}

/** 슈퍼트렌드 (기본 10, 3) — 추세 방향과 추세선. */
export function superTrend(candles: ReadonlyArray<ProCandle>, period = 10, multiplier = 3): { line: ProSeries; direction: Array<1 | -1 | null> } {
  const n = candles.length;
  const line: ProSeries = new Array(n).fill(null);
  const direction: Array<1 | -1 | null> = new Array(n).fill(null);
  const atr = atrSeries(candles, period);
  let finalUpper: number | null = null;
  let finalLower: number | null = null;
  let dir: 1 | -1 | null = null;
  for (let i = 0; i < n; i += 1) {
    const a = atr[i];
    if (a == null) continue;
    const mid = (candles[i].high + candles[i].low) / 2;
    const basicUpper = mid + multiplier * a;
    const basicLower = mid - multiplier * a;
    let finalUp: number;
    let finalDn: number;
    if (finalUpper == null || finalLower == null) {
      finalUp = basicUpper; finalDn = basicLower;
    } else {
      const prevClose = candles[i - 1].close;
      finalUp = basicUpper < finalUpper || prevClose > finalUpper ? basicUpper : finalUpper;
      finalDn = basicLower > finalLower || prevClose < finalLower ? basicLower : finalLower;
    }
    const prevDir = dir;
    if (prevDir == null) dir = candles[i].close >= mid ? 1 : -1;
    else if (prevDir === 1) dir = candles[i].close < finalDn ? -1 : 1;
    else dir = candles[i].close > finalUp ? 1 : -1;
    finalUpper = finalUp; finalLower = finalDn;
    line[i] = dir === 1 ? finalDn : finalUp;
    direction[i] = dir;
  }
  return { line, direction };
}

/** 일목균형표 (9, 26, 52) — 선행스팬 A/B는 26봉 앞으로 이동해 그린다. */
export function ichimoku(candles: ReadonlyArray<ProCandle>, tenkanPeriod = 9, kijunPeriod = 26, senkouBPeriod = 52): {
  tenkan: ProSeries; kijun: ProSeries; spanA: ProSeries; spanB: ProSeries;
} {
  const n = candles.length;
  const midRange = (period: number, i: number): number | null => {
    if (i < period - 1) return null;
    let hi = -Infinity, lo = Infinity;
    for (let k = i - period + 1; k <= i; k += 1) { hi = Math.max(hi, candles[k].high); lo = Math.min(lo, candles[k].low); }
    return (hi + lo) / 2;
  };
  const tenkan: ProSeries = new Array(n).fill(null);
  const kijun: ProSeries = new Array(n).fill(null);
  const rawA: ProSeries = new Array(n).fill(null);
  const rawB: ProSeries = new Array(n).fill(null);
  for (let i = 0; i < n; i += 1) {
    tenkan[i] = midRange(tenkanPeriod, i);
    kijun[i] = midRange(kijunPeriod, i);
    if (isNum(tenkan[i]) && isNum(kijun[i])) rawA[i] = ((tenkan[i] as number) + (kijun[i] as number)) / 2;
    rawB[i] = midRange(senkouBPeriod, i);
  }
  const shift = kijunPeriod;
  const spanA: ProSeries = new Array(n).fill(null);
  const spanB: ProSeries = new Array(n).fill(null);
  for (let i = 0; i < n; i += 1) {
    if (i - shift >= 0) { spanA[i] = rawA[i - shift]; spanB[i] = rawB[i - shift]; }
  }
  return { tenkan, kijun, spanA, spanB };
}

/** 스토캐스틱 (14, 3, 3) — K/D 0~100 */
export function stochastic(candles: ReadonlyArray<ProCandle>, kPeriod = 14, kSmooth = 3, dSmooth = 3): { k: ProSeries; d: ProSeries } {
  const n = candles.length;
  const raw: ProSeries = new Array(n).fill(null);
  for (let i = 0; i < n; i += 1) {
    if (i < kPeriod - 1) continue;
    let hi = -Infinity, lo = Infinity;
    for (let j = i - kPeriod + 1; j <= i; j += 1) { hi = Math.max(hi, candles[j].high); lo = Math.min(lo, candles[j].low); }
    raw[i] = hi === lo ? 50 : ((candles[i].close - lo) / (hi - lo)) * 100;
  }
  const smooth = (src: ProSeries, period: number): ProSeries => {
    const out: ProSeries = new Array(n).fill(null);
    for (let i = 0; i < n; i += 1) {
      if (i < period - 1) continue;
      let s = 0, ok = true;
      for (let j = i - period + 1; j <= i; j += 1) { const v = src[j]; if (!isNum(v)) { ok = false; break; } s += v; }
      if (ok) out[i] = s / period;
    }
    return out;
  };
  const k = smooth(raw, kSmooth);
  const d = smooth(k, dSmooth);
  return { k, d };
}

/** ADX / +DI / -DI (14) — 추세 강도 0~100, 20 미만은 추세 약함. */
export function adx(candles: ReadonlyArray<ProCandle>, period = 14): { adx: ProSeries; pdi: ProSeries; ndi: ProSeries } {
  const n = candles.length;
  const out: { adx: ProSeries; pdi: ProSeries; ndi: ProSeries } = { adx: new Array(n).fill(null), pdi: new Array(n).fill(null), ndi: new Array(n).fill(null) };
  if (n < period * 2 + 1) return out;
  const tr: number[] = [], pdm: number[] = [], ndm: number[] = [];
  for (let i = 1; i < n; i += 1) {
    const up = candles[i].high - candles[i - 1].high;
    const dn = candles[i - 1].low - candles[i].low;
    tr.push(trueRange(candles, i));
    pdm.push(up > dn && up > 0 ? up : 0);
    ndm.push(dn > up && dn > 0 ? dn : 0);
  }
  const str = wilderSeries(tr, period, 0);
  const spdm = wilderSeries(pdm, period, 0);
  const sndm = wilderSeries(ndm, period, 0);
  const dx: ProSeries = new Array(n).fill(null);
  for (let i = 1; i < n; i += 1) {
    const a = str[i - 1], p = spdm[i - 1], m = sndm[i - 1];
    if (!isNum(a) || a <= 0 || !isNum(p) || !isNum(m)) continue;
    const pdi = (100 * p) / a, ndi = (100 * m) / a;
    out.pdi[i] = pdi; out.ndi[i] = ndi;
    dx[i] = pdi + ndi > 0 ? (100 * Math.abs(pdi - ndi)) / (pdi + ndi) : null;
  }
  // ADX = Wilder 평활(DX)
  let prev: number | null = null, seed = 0, cnt = 0;
  for (let i = 1; i < n; i += 1) {
    const v = dx[i];
    if (!isNum(v)) continue;
    if (prev == null) {
      seed += v; cnt += 1;
      if (cnt === period) { prev = seed / period; out.adx[i] = prev; }
    } else {
      prev = (prev * (period - 1) + v) / period;
      out.adx[i] = prev;
    }
  }
  return out;
}

/** CCI (20) — 보통 ±100 밖을 과열/과매도로 본다. */
export function cciSeries(candles: ReadonlyArray<ProCandle>, period = 20): ProSeries {
  const n = candles.length;
  const out: ProSeries = new Array(n).fill(null);
  const tp = candles.map((c) => (c.high + c.low + c.close) / 3);
  for (let i = period - 1; i < n; i += 1) {
    const ma = smaOf(tp, period, i);
    if (ma == null) continue;
    let dev = 0;
    for (let k = i - period + 1; k <= i; k += 1) dev += Math.abs(tp[k] - ma);
    const meanDev = dev / period;
    out[i] = meanDev === 0 ? 0 : (tp[i] - ma) / (0.015 * meanDev);
  }
  return out;
}

/** 윌리엄스 %R (14) — -100~0. -20 위는 과매수, -80 아래는 과매도. */
export function williamsR(candles: ReadonlyArray<ProCandle>, period = 14): ProSeries {
  const n = candles.length;
  const out: ProSeries = new Array(n).fill(null);
  for (let i = period - 1; i < n; i += 1) {
    let hi = -Infinity, lo = Infinity;
    for (let k = i - period + 1; k <= i; k += 1) { hi = Math.max(hi, candles[k].high); lo = Math.min(lo, candles[k].low); }
    out[i] = hi === lo ? -50 : ((hi - candles[i].close) / (hi - lo)) * -100;
  }
  return out;
}

/** MFI (14) — 거래량 가중 RSI, 0~100. 80 이상 과매수, 20 이하 과매도. */
export function mfiSeries(candles: ReadonlyArray<ProCandle>, period = 14): ProSeries {
  const n = candles.length;
  const out: ProSeries = new Array(n).fill(null);
  const pos = new Array(n).fill(0), neg = new Array(n).fill(0);
  for (let i = 1; i < n; i += 1) {
    const tp = (candles[i].high + candles[i].low + candles[i].close) / 3;
    const ptp = (candles[i - 1].high + candles[i - 1].low + candles[i - 1].close) / 3;
    const mf = tp * (candles[i].volume > 0 ? candles[i].volume : 0);
    if (tp > ptp) pos[i] = mf; else if (tp < ptp) neg[i] = mf;
  }
  let ps = 0, ns = 0;
  for (let i = 1; i < n; i += 1) {
    ps += pos[i]; ns += neg[i];
    if (i >= period + 1) { ps -= pos[i - period]; ns -= neg[i - period]; }
    if (i < period) continue;
    out[i] = ns === 0 ? 100 : 100 - 100 / (1 + ps / ns);
  }
  return out;
}

/** 돈치안 채널 (20) — 상단/하단 = 직전 N봉 최고/최저(당일 제외), 중단 = 평균. */
export function donchian(candles: ReadonlyArray<ProCandle>, period = 20): { upper: ProSeries; middle: ProSeries; lower: ProSeries } {
  const n = candles.length;
  const upper: ProSeries = new Array(n).fill(null);
  const lower: ProSeries = new Array(n).fill(null);
  const middle: ProSeries = new Array(n).fill(null);
  for (let i = period; i < n; i += 1) {
    let hi = -Infinity, lo = Infinity;
    for (let k = i - period; k < i; k += 1) { hi = Math.max(hi, candles[k].high); lo = Math.min(lo, candles[k].low); }
    upper[i] = hi; lower[i] = lo; middle[i] = (hi + lo) / 2;
  }
  return { upper, middle, lower };
}

/** 배열의 마지막 유효값 */
export function lastValue(series: ProSeries): number | null {
  for (let i = series.length - 1; i >= 0; i -= 1) if (isNum(series[i])) return series[i] as number;
  return null;
}
