// 지표 아이디어 연구소 (Indicator Idea Lab) v1
// 공개된 기술적 지표 아이디어(깃허브·트레이딩뷰 등에서 널리 쓰이는 개념)를 우리 코드로 직접
// 구현하고, 우리가 가진 실제 캔들로 '다음 봉 진입 → 고정 지평 청산' 순수익(왕복비용 차감)을
// 검증한다. 미래 데이터를 쓰지 않는다(신호는 i번째 마감봉까지의 값, 진입은 i+1번째 봉 시가).
// 통과 기준을 모두 만족한 규칙만 survivor 로 남기고, 그 지표들로 작은 로지스틱 모델을
// 시간순 분할(앞 70% 학습 / 뒤 30% 검증)로 학습해 검증 구간 성적을 정직하게 기록한다.
//
// 이 산출물은 연구 기록이며 주문 권한·수익 보장이 아니다(executionAuthority NONE).
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { compileGroqProposalsV1 } from './groq-proposal-rules-v1.mjs';

export const INDICATOR_LAB_CONTRACT_V1 = 'indicator-idea-lab/v1';
export const INDICATOR_LAB_DIRECTIONS = Object.freeze(['LONG', 'SHORT']);

/** 시장별 기본 비용표 위치(승인된 비용표). 비용표를 읽지 못하면 평가하지 않는다. */
export const DEFAULT_COST_TABLE_PATH_V1 = '/root/seungjae20260713/market-prediction-lab/docs/research-loop/costs.json';

const LANE_COST_KEY = Object.freeze({
  FUTURES: Object.freeze({ '60m': 'crypto-futures-1h', '4H': 'crypto-futures-1h' }),
  SPOT: Object.freeze({ '4H': 'spot-upbit-4h', '60m': 'spot-upbit-4h' }),
  KR: Object.freeze({ '1D': 'kr-stock-1d', '60m': 'kr-stock-1h' }),
  US: Object.freeze({ '1D': 'us-stock-1d', '60m': 'us-stock-1h' }),
});

/** 청산까지 몇 봉을 기다리는지(보유 기간). 시장·시간봉마다 고정. */
export const HORIZON_BARS_V1 = Object.freeze({ '60m': 6, '4H': 3, '1D': 5 });

const MIN_SERIES_BARS = 300;
const GATE = Object.freeze({
  minSignals: 60,
  minSymbols: 6,
  minTStat: 2,
  minPositiveShare: 0.5,
});
const MAX_SERIES_PER_LANE = 60;

function round(value, digits = 6) {
  if (!Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}
function mean(values) {
  if (!values.length) return NaN;
  let sum = 0;
  for (const value of values) sum += value;
  return sum / values.length;
}
function stdev(values) {
  if (values.length < 2) return NaN;
  const m = mean(values);
  let acc = 0;
  for (const value of values) acc += (value - m) ** 2;
  return Math.sqrt(acc / (values.length - 1));
}
function tStat(values) {
  if (values.length < 3) return 0;
  const sd = stdev(values);
  if (!(sd > 0)) return 0;
  return mean(values) / (sd / Math.sqrt(values.length));
}

// ───────────────────────── 지표 계산(우리 구현) ─────────────────────────
function smaAt(src, n, i) {
  if (i + 1 < n) return NaN;
  let sum = 0;
  for (let k = i - n + 1; k <= i; k += 1) sum += src[k];
  return sum / n;
}
function emaSeries(src, n) {
  const out = new Array(src.length).fill(NaN);
  if (!src.length) return out;
  const alpha = 2 / (n + 1);
  let prev = src[0];
  out[0] = prev;
  for (let i = 1; i < src.length; i += 1) {
    prev = src[i] * alpha + prev * (1 - alpha);
    out[i] = prev;
  }
  return out;
}
function rsiSeries(close, n) {
  const out = new Array(close.length).fill(NaN);
  let gain = 0;
  let loss = 0;
  for (let i = 1; i < close.length; i += 1) {
    const change = close[i] - close[i - 1];
    const g = Math.max(change, 0);
    const l = Math.max(-change, 0);
    if (i <= n) {
      gain += g; loss += l;
      if (i === n) {
        gain /= n; loss /= n;
        out[i] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
      }
      continue;
    }
    gain = (gain * (n - 1) + g) / n;
    loss = (loss * (n - 1) + l) / n;
    out[i] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
  }
  return out;
}
function trueRangeSeries(high, low, close) {
  const tr = new Array(close.length).fill(NaN);
  for (let i = 0; i < close.length; i += 1) {
    if (i === 0) { tr[0] = high[0] - low[0]; continue; }
    tr[i] = Math.max(high[i] - low[i], Math.abs(high[i] - close[i - 1]), Math.abs(low[i] - close[i - 1]));
  }
  return tr;
}
function wilderSeries(src, n) {
  const out = new Array(src.length).fill(NaN);
  let prev = NaN;
  for (let i = 0; i < src.length; i += 1) {
    if (!Number.isFinite(src[i])) continue;
    if (i < n) {
      if (i === n - 1) {
        let sum = 0;
        for (let k = 0; k < n; k += 1) sum += src[k];
        prev = sum / n;
        out[i] = prev;
      }
      continue;
    }
    prev = (prev * (n - 1) + src[i]) / n;
    out[i] = prev;
  }
  return out;
}
function adxSeries(high, low, close, n = 14) {
  const plusDm = new Array(close.length).fill(0);
  const minusDm = new Array(close.length).fill(0);
  for (let i = 1; i < close.length; i += 1) {
    const upMove = high[i] - high[i - 1];
    const downMove = low[i - 1] - low[i];
    plusDm[i] = upMove > downMove && upMove > 0 ? upMove : 0;
    minusDm[i] = downMove > upMove && downMove > 0 ? downMove : 0;
  }
  const tr = wilderSeries(trueRangeSeries(high, low, close), n);
  const plus = wilderSeries(plusDm, n);
  const minus = wilderSeries(minusDm, n);
  const dx = new Array(close.length).fill(NaN);
  const plusDi = new Array(close.length).fill(NaN);
  const minusDi = new Array(close.length).fill(NaN);
  for (let i = 0; i < close.length; i += 1) {
    if (!(tr[i] > 0)) continue;
    plusDi[i] = 100 * plus[i] / tr[i];
    minusDi[i] = 100 * minus[i] / tr[i];
    const denom = plusDi[i] + minusDi[i];
    dx[i] = denom > 0 ? 100 * Math.abs(plusDi[i] - minusDi[i]) / denom : 0;
  }
  const adx = wilderSeries(dx.map((v) => (Number.isFinite(v) ? v : 0)), n);
  return { adx, plusDi, minusDi };
}
function stochasticSeries(high, low, close, n = 14, d = 3) {
  const k = new Array(close.length).fill(NaN);
  for (let i = n - 1; i < close.length; i += 1) {
    let highest = -Infinity;
    let lowest = Infinity;
    for (let idx = i - n + 1; idx <= i; idx += 1) {
      if (high[idx] > highest) highest = high[idx];
      if (low[idx] < lowest) lowest = low[idx];
    }
    k[i] = highest > lowest ? 100 * (close[i] - lowest) / (highest - lowest) : 50;
  }
  const dLine = new Array(close.length).fill(NaN);
  for (let i = 0; i < close.length; i += 1) {
    const slice = k.slice(i - d + 1, i + 1);
    if (slice.length === d && slice.every((v) => Number.isFinite(v))) dLine[i] = mean(slice);
  }
  return { k, d: dLine };
}
function obvSeries(close, volume) {
  const out = new Array(close.length).fill(0);
  for (let i = 1; i < close.length; i += 1) {
    const sign = close[i] > close[i - 1] ? 1 : close[i] < close[i - 1] ? -1 : 0;
    out[i] = out[i - 1] + sign * (Number.isFinite(volume[i]) ? volume[i] : 0);
  }
  return out;
}
function cmfSeries(high, low, close, volume, n = 20) {
  const mfv = new Array(close.length).fill(0);
  for (let i = 0; i < close.length; i += 1) {
    const range = high[i] - low[i];
    const multiplier = range > 0 ? ((close[i] - low[i]) - (high[i] - close[i])) / range : 0;
    mfv[i] = multiplier * (Number.isFinite(volume[i]) ? volume[i] : 0);
  }
  const out = new Array(close.length).fill(NaN);
  for (let i = n - 1; i < close.length; i += 1) {
    let vol = 0;
    let flow = 0;
    for (let idx = i - n + 1; idx <= i; idx += 1) {
      vol += Number.isFinite(volume[idx]) ? volume[idx] : 0;
      flow += mfv[idx];
    }
    out[i] = vol > 0 ? flow / vol : NaN;
  }
  return out;
}
function mfiSeries(high, low, close, volume, n = 14) {
  const pos = new Array(close.length).fill(0);
  const neg = new Array(close.length).fill(0);
  for (let i = 1; i < close.length; i += 1) {
    const typical = (high[i] + low[i] + close[i]) / 3;
    const prevTypical = (high[i - 1] + low[i - 1] + close[i - 1]) / 3;
    const flow = typical * (Number.isFinite(volume[i]) ? volume[i] : 0);
    if (typical > prevTypical) pos[i] = flow;
    else if (typical < prevTypical) neg[i] = flow;
  }
  const out = new Array(close.length).fill(NaN);
  for (let i = n; i < close.length; i += 1) {
    let p = 0;
    let ng = 0;
    for (let idx = i - n + 1; idx <= i; idx += 1) { p += pos[idx]; ng += neg[idx]; }
    out[i] = ng === 0 ? 100 : 100 - 100 / (1 + p / ng);
  }
  return out;
}
function aroonSeries(high, low, n = 25) {
  const up = new Array(high.length).fill(NaN);
  const down = new Array(high.length).fill(NaN);
  for (let i = n; i < high.length; i += 1) {
    let hiIdx = i;
    let loIdx = i;
    for (let idx = i - n; idx <= i; idx += 1) {
      if (high[idx] >= high[hiIdx]) hiIdx = idx;
      if (low[idx] <= low[loIdx]) loIdx = idx;
    }
    up[i] = 100 * (n - (i - hiIdx)) / n;
    down[i] = 100 * (n - (i - loIdx)) / n;
  }
  return { up, down };
}
function superTrendSeries(high, low, close, n = 10, factor = 3) {
  const atr = wilderSeries(trueRangeSeries(high, low, close), n);
  const dir = new Array(close.length).fill(NaN);
  const line = new Array(close.length).fill(NaN);
  let upper = NaN;
  let lower = NaN;
  let trend = 1;
  for (let i = 0; i < close.length; i += 1) {
    if (!Number.isFinite(atr[i])) continue;
    const mid = (high[i] + low[i]) / 2;
    const basicUpper = mid + factor * atr[i];
    const basicLower = mid - factor * atr[i];
    upper = Number.isFinite(upper) ? (basicUpper < upper || close[i - 1] > upper ? basicUpper : upper) : basicUpper;
    lower = Number.isFinite(lower) ? (basicLower > lower || close[i - 1] < lower ? basicLower : lower) : basicLower;
    if (trend === 1 && close[i] < lower) { trend = -1; upper = basicUpper; }
    else if (trend === -1 && close[i] > upper) { trend = 1; lower = basicLower; }
    dir[i] = trend;
    line[i] = trend === 1 ? lower : upper;
  }
  return { dir, line, atr };
}

/** 한 종목 시계열에서 모든 지표 값을 계산한다(닫힌 봉 기준, 미래 데이터 없음). */
export function computeIndicatorFeaturesV1(rows) {
  const open = rows.map((r) => r.open);
  const close = rows.map((r) => r.close);
  const high = rows.map((r) => r.high);
  const low = rows.map((r) => r.low);
  const volume = rows.map((r) => (Number.isFinite(r.volume) ? r.volume : 0));
  const ema5 = emaSeries(close, 5);
  const ema9 = emaSeries(close, 9);
  const ema20 = emaSeries(close, 20);
  const ema21 = emaSeries(close, 21);
  const ema50 = emaSeries(close, 50);
  const ema12 = emaSeries(close, 12);
  const ema26 = emaSeries(close, 26);
  const macd = ema12.map((v, i) => v - ema26[i]);
  const macdSignal = emaSeries(macd, 9);
  const macdHist = macd.map((v, i) => v - macdSignal[i]);
  const rsi14 = rsiSeries(close, 14);
  const rsi2 = rsiSeries(close, 2);
  const atr = wilderSeries(trueRangeSeries(high, low, close), 14);
  const { adx, plusDi, minusDi } = adxSeries(high, low, close, 14);
  const stoch = stochasticSeries(high, low, close, 14, 3);
  const obv = obvSeries(close, volume);
  const cmf = cmfSeries(high, low, close, volume, 20);
  const mfi = mfiSeries(high, low, close, volume, 14);
  const aroon = aroonSeries(high, low, 25);
  const superTrend = superTrendSeries(high, low, close, 10, 3);

  const bbUpper = new Array(close.length).fill(NaN);
  const bbLower = new Array(close.length).fill(NaN);
  const bbPctB = new Array(close.length).fill(NaN);
  const bbWidthPct = new Array(close.length).fill(NaN);
  for (let i = 19; i < close.length; i += 1) {
    const slice = close.slice(i - 19, i + 1);
    const m = mean(slice);
    const sd = stdev(slice);
    if (!Number.isFinite(sd)) continue;
    bbUpper[i] = m + 2 * sd;
    bbLower[i] = m - 2 * sd;
    const width = bbUpper[i] - bbLower[i];
    bbPctB[i] = width > 0 ? (close[i] - bbLower[i]) / width : NaN;
    bbWidthPct[i] = m > 0 ? width / m : NaN;
  }
  const kcUpper = new Array(close.length).fill(NaN);
  const kcLower = new Array(close.length).fill(NaN);
  for (let i = 19; i < close.length; i += 1) {
    if (!Number.isFinite(atr[i])) continue;
    const m = smaAt(close, 20, i);
    kcUpper[i] = m + 2 * atr[i];
    kcLower[i] = m - 2 * atr[i];
  }
  const donchianHigh = new Array(close.length).fill(NaN);
  const donchianLow = new Array(close.length).fill(NaN);
  for (let i = 20; i < close.length; i += 1) {
    let hi = -Infinity;
    let lo = Infinity;
    for (let idx = i - 20; idx < i; idx += 1) {
      if (high[idx] > hi) hi = high[idx];
      if (low[idx] < lo) lo = low[idx];
    }
    donchianHigh[i] = hi;
    donchianLow[i] = lo;
  }
  const vwap20 = new Array(close.length).fill(NaN);
  const obvSlope5 = new Array(close.length).fill(NaN);
  const obvSlope10 = new Array(close.length).fill(NaN);
  const atrPct = new Array(close.length).fill(NaN);
  const volumeRatio = new Array(close.length).fill(NaN);
  const roc10 = new Array(close.length).fill(NaN);
  for (let i = 0; i < close.length; i += 1) {
    if (i >= 19) {
      let pv = 0;
      let vv = 0;
      for (let idx = i - 19; idx <= i; idx += 1) {
        const typical = (high[idx] + low[idx] + close[idx]) / 3;
        pv += typical * volume[idx];
        vv += volume[idx];
      }
      vwap20[i] = vv > 0 ? pv / vv : smaAt(close, 20, i);
    }
    if (i >= 5) obvSlope5[i] = obv[i] - obv[i - 5];
    if (i >= 10) obvSlope10[i] = obv[i] - obv[i - 10];
    if (i >= 14 && Number.isFinite(atr[i]) && close[i] > 0) atrPct[i] = atr[i] / close[i];
    if (i >= 20) {
      const base = smaAt(volume, 20, i - 1);
      volumeRatio[i] = base > 0 ? volume[i] / base : NaN;
    }
    if (i >= 10 && close[i - 10] > 0) roc10[i] = (close[i] - close[i - 10]) / close[i - 10];
  }
  const atrPctRank100 = percentileRank(atrPct, 100);

  return {
    open, close, high, low, volume,
    ema5, ema9, ema20, ema21, ema50,
    ma5: close.map((_, i) => smaAt(close, 5, i)),
    ma10: close.map((_, i) => smaAt(close, 10, i)),
    ma20: close.map((_, i) => smaAt(close, 20, i)),
    ma50: close.map((_, i) => smaAt(close, 50, i)),
    ma200: close.map((_, i) => smaAt(close, 200, i)),
    macd, macdHist, rsi14, rsi2, atr, atrPct, atrPctRank100, adx, plusDi, minusDi,
    stochK: stoch.k, stochD: stoch.d, obv, obvSlope5, obvSlope10, cmf, mfi, aroonUp: aroon.up, aroonDown: aroon.down,
    superTrendDir: superTrend.dir, bbUpper, bbLower, bbPctB, bbWidthPct,
    kcUpper, kcLower, donchianHigh, donchianLow, vwap20, volumeRatio, roc10,
  };
}

/** 지난 window 봉 중 현재 값보다 작거나 같은 값의 비율(0~1). */
function percentileRank(series, window) {
  const out = new Array(series.length).fill(NaN);
  for (let i = 0; i < series.length; i += 1) {
    if (!Number.isFinite(series[i])) continue;
    const from = Math.max(0, i - window + 1);
    let count = 0;
    let total = 0;
    for (let idx = from; idx <= i; idx += 1) {
      if (!Number.isFinite(series[idx])) continue;
      total += 1;
      if (series[idx] <= series[i]) count += 1;
    }
    out[i] = total >= 20 ? count / total : NaN;
  }
  return out;
}

function crossedAbove(a, b, i) {
  return Number.isFinite(a[i]) && Number.isFinite(b[i]) && Number.isFinite(a[i - 1]) && Number.isFinite(b[i - 1])
    && a[i - 1] <= b[i - 1] && a[i] > b[i];
}
function crossedBelow(a, b, i) {
  return Number.isFinite(a[i]) && Number.isFinite(b[i]) && Number.isFinite(a[i - 1]) && Number.isFinite(b[i - 1])
    && a[i - 1] >= b[i - 1] && a[i] < b[i];
}

/**
 * 지표 아이디어 목록. 모두 공개적으로 널리 알려진 개념을 참고해 우리 코드로 새로 구현했다
 * (깃허브·트레이딩뷰 공개 스크립트의 코드를 복사하지 않는다). side 는 이 규칙이 매수(LONG)
 * 또는 매도(SHORT) 진입에 쓰이는 방향이다.
 */
export const INDICATOR_RULE_CATALOG_V1 = Object.freeze([
  { id: 'rsi14_oversold_reversal', label: 'RSI(14) 30 아래에서 반등', origin: 'CLASSIC_RSI', side: 'LONG',
    test: (f, i) => f.rsi14[i - 1] < 30 && f.rsi14[i] > f.rsi14[i - 1] },
  { id: 'rsi2_extreme_oversold', label: 'RSI(2) 5 아래 극단 과매도', origin: 'CONNORS_RSI2', side: 'LONG',
    test: (f, i) => f.rsi2[i] < 5 },
  { id: 'rsi14_overbought_fade', label: 'RSI(14) 70 위에서 하락 전환', origin: 'CLASSIC_RSI', side: 'SHORT',
    test: (f, i) => f.rsi14[i] > 70 && f.rsi14[i] < f.rsi14[i - 1] },
  { id: 'ema9_cross_above_21', label: 'EMA9이 EMA21을 상향 돌파', origin: 'EMA_CROSS', side: 'LONG',
    test: (f, i) => crossedAbove(f.ema9, f.ema21, i) },
  { id: 'ema9_cross_below_21', label: 'EMA9이 EMA21을 하향 돌파', origin: 'EMA_CROSS', side: 'SHORT',
    test: (f, i) => crossedBelow(f.ema9, f.ema21, i) },
  { id: 'macd_hist_turn_up', label: 'MACD 히스토그램 0 상향 돌파', origin: 'MACD', side: 'LONG',
    test: (f, i) => f.macdHist[i - 1] <= 0 && f.macdHist[i] > 0 },
  { id: 'macd_hist_turn_down', label: 'MACD 히스토그램 0 하향 돌파', origin: 'MACD', side: 'SHORT',
    test: (f, i) => f.macdHist[i - 1] >= 0 && f.macdHist[i] < 0 },
  { id: 'bb_lower_band_reclaim', label: '볼린저 아래 밴드 닿고 양봉 마감', origin: 'BOLLINGER', side: 'LONG',
    test: (f, i) => f.low[i] <= f.bbLower[i] && f.close[i] > f.close[i - 1] },
  { id: 'bb_upper_breakout', label: '볼린저 상단 돌파', origin: 'BOLLINGER', side: 'LONG',
    test: (f, i) => f.bbUpper[i - 1] > 0 && f.close[i - 1] <= f.bbUpper[i - 1] && f.close[i] > f.bbUpper[i] },
  { id: 'bb_squeeze_breakout_up', label: '볼린저 수축 뒤 상단 돌파', origin: 'TTM_SQUEEZE', side: 'LONG',
    test: (f, i) => Number.isFinite(f.bbWidthPct[i - 1]) && Number.isFinite(f.kcUpper[i - 1]) && (f.bbUpper[i - 1] - f.bbLower[i - 1]) < (f.kcUpper[i - 1] - f.kcLower[i - 1]) && f.close[i] > f.bbUpper[i] },
  { id: 'keltner_breakout_up', label: '켈트너 상단 돌파', origin: 'KELTNER', side: 'LONG',
    test: (f, i) => Number.isFinite(f.kcUpper[i]) && f.close[i - 1] <= f.kcUpper[i - 1] && f.close[i] > f.kcUpper[i] },
  { id: 'donchian20_breakout_up', label: '돈치안 20봉 최고가 돌파', origin: 'DONCHIAN_TURTLE', side: 'LONG',
    test: (f, i) => Number.isFinite(f.donchianHigh[i]) && f.close[i] > f.donchianHigh[i] },
  { id: 'supertrend_flip_up', label: '슈퍼트렌드 상승 전환', origin: 'SUPERTREND', side: 'LONG',
    test: (f, i) => f.superTrendDir[i] === 1 && f.superTrendDir[i - 1] === -1 },
  { id: 'supertrend_flip_down', label: '슈퍼트렌드 하락 전환', origin: 'SUPERTREND', side: 'SHORT',
    test: (f, i) => f.superTrendDir[i] === -1 && f.superTrendDir[i - 1] === 1 },
  { id: 'adx_trend_up', label: 'ADX 25 이상 + 상승 추세 우위', origin: 'ADX', side: 'LONG',
    test: (f, i) => f.adx[i] > 25 && f.plusDi[i] > f.minusDi[i] },
  { id: 'stoch_cross_up_oversold', label: '스토캐스틱 20 아래에서 골든크로스', origin: 'STOCHASTIC', side: 'LONG',
    test: (f, i) => f.stochK[i] < 20 && crossedAbove(f.stochK, f.stochD, i) },
  { id: 'obv_confirm_up', label: '가격 상승 + OBV 10봉 기울기 양수', origin: 'OBV', side: 'LONG',
    test: (f, i) => f.close[i] > f.close[i - 1] && f.obvSlope10[i] > 0 },
  { id: 'cmf_positive', label: '자금흐름(CMF) 0.1 이상', origin: 'CMF', side: 'LONG',
    test: (f, i) => f.cmf[i] > 0.1 },
  { id: 'mfi_oversold_reversal', label: 'MFI 20 아래에서 반등', origin: 'MFI', side: 'LONG',
    test: (f, i) => f.mfi[i - 1] < 20 && f.mfi[i] > f.mfi[i - 1] },
  { id: 'volume_surge_breakout', label: '거래량 2배 + 전봉 고가 돌파', origin: 'VOLUME_BREAKOUT', side: 'LONG',
    test: (f, i) => f.volumeRatio[i] > 2 && f.close[i] > f.high[i - 1] },
  { id: 'roc10_dip_reversal', label: '10봉 수익률 -5% 이하 뒤 반등봉', origin: 'MOMENTUM_REVERSAL', side: 'LONG',
    test: (f, i) => f.roc10[i] < -0.05 && f.close[i] > f.close[i - 1] },
  { id: 'vwap20_reclaim', label: '20봉 VWAP 위로 회복', origin: 'VWAP', side: 'LONG',
    test: (f, i) => crossedAbove(f.close, f.vwap20, i) },
  { id: 'aroon_up_strong', label: '아룬 상승 70 이상 + 하락 30 이하', origin: 'AROON', side: 'LONG',
    test: (f, i) => f.aroonUp[i] > 70 && f.aroonDown[i] < 30 },
  { id: 'atr_compression_breakout', label: 'ATR 변동성 낮은 상태 + 전봉 고가 돌파', origin: 'VOLATILITY_BREAKOUT', side: 'LONG',
    test: (f, i) => f.atrPctRank100[i] < 0.3 && f.close[i] > f.high[i - 1] },
  { id: 'trend_confluence_up', label: 'EMA50 위 + EMA9>EMA21 + 전봉 고가 돌파', origin: 'TREND_CONFLUENCE', side: 'LONG',
    test: (f, i) => f.close[i] > f.ema50[i] && f.ema9[i] > f.ema21[i] && f.close[i] > f.high[i - 1] },
  { id: 'trend_confluence_down', label: 'EMA50 아래 + EMA9<EMA21 + 전봉 저가 이탈', origin: 'TREND_CONFLUENCE', side: 'SHORT',
    test: (f, i) => f.close[i] < f.ema50[i] && f.ema9[i] < f.ema21[i] && f.close[i] < f.low[i - 1] },
].filter((rule) => typeof rule.test === 'function'));

/** 모델 학습에 쓰는 수치 특징(전부 해당 봉까지의 값). */
export const MODEL_FEATURE_IDS_V1 = Object.freeze([
  'rsi14', 'rsi2', 'macdHistNorm', 'bbPctB', 'atrPct', 'adx', 'stochK', 'cmf', 'mfi', 'roc10',
  'donchianPos', 'keltnerPos', 'vwapDist', 'obvSlopeNorm', 'volumeRatio', 'ema9_21Ratio', 'ema50Slope', 'aroonUpMinusDown',
]);

export function modelFeatureVectorV1(f, i) {
  const close = f.close[i];
  if (!(close > 0)) return null;
  const values = [
    f.rsi14[i], f.rsi2[i],
    close > 0 ? f.macdHist[i] / close : NaN,
    f.bbPctB[i], f.atrPct[i], f.adx[i], f.stochK[i], f.cmf[i], f.mfi[i], f.roc10[i],
    Number.isFinite(f.donchianHigh[i]) && f.donchianHigh[i] > f.donchianLow[i]
      ? (close - f.donchianLow[i]) / (f.donchianHigh[i] - f.donchianLow[i]) : NaN,
    Number.isFinite(f.kcUpper[i]) && f.kcUpper[i] > f.kcLower[i]
      ? (close - f.kcLower[i]) / (f.kcUpper[i] - f.kcLower[i]) : NaN,
    Number.isFinite(f.vwap20[i]) && f.vwap20[i] > 0 ? (close - f.vwap20[i]) / f.vwap20[i] : NaN,
    Number.isFinite(f.obvSlope10[i]) ? Math.tanh(f.obvSlope10[i] / (Math.abs(f.obv[i]) + 1)) : NaN,
    f.volumeRatio[i],
    Number.isFinite(f.ema21[i]) && f.ema21[i] > 0 ? f.ema9[i] / f.ema21[i] - 1 : NaN,
    Number.isFinite(f.ema50[i - 5]) && f.ema50[i - 5] > 0 ? f.ema50[i] / f.ema50[i - 5] - 1 : NaN,
    Number.isFinite(f.aroonUp[i]) && Number.isFinite(f.aroonDown[i]) ? (f.aroonUp[i] - f.aroonDown[i]) / 100 : NaN,
  ];
  if (values.some((v) => !Number.isFinite(v))) return null;
  return values;
}

/**
 * 규칙 하나를 시계열 묶음에서 평가한다. 진입은 신호 다음 봉 시가, 청산은 진입 후 horizon 봉 뒤 시가.
 * 앞/뒤 절반(H1/H2) 성적을 따로 내서 한쪽 구간에서만 좋은 규칙을 걸러낸다.
 */
export function evaluateRuleV1({ rule, series, horizonBars, costBps }) {
  const signals = [];
  for (const item of series) {
    const { features, rows, symbol } = item;
    const lastIndex = rows.length - 1 - (horizonBars + 1);
    for (let i = 60; i <= lastIndex; i += 1) {
      let fired = false;
      try { fired = Boolean(rule.test(features, i)); } catch { fired = false; }
      if (!fired) continue;
      const entry = rows[i + 1].open;
      const exit = rows[i + 1 + horizonBars].open;
      if (!(entry > 0) || !(exit > 0)) continue;
      const gross = rule.side === 'SHORT' ? (entry - exit) / entry : (exit - entry) / entry;
      const net = gross - costBps / 10_000;
      signals.push({ symbol, index: i, gross, net });
    }
  }
  const n = signals.length;
  const symbols = new Set(signals.map((s) => s.symbol)).size;
  if (n === 0) {
    return { n: 0, symbols: 0, meanNet: null, meanGross: null, tStat: null, positiveShare: null,
      h1MeanNet: null, h2MeanNet: null, h1TStat: null, h2TStat: null,
      status: 'REJECTED', reasons: ['NO_SIGNALS'] };
  }
  const nets = signals.map((s) => s.net);
  const mid = Math.floor(n / 2);
  const h1 = nets.slice(0, mid);
  const h2 = nets.slice(mid);
  const reasons = [];
  if (n < GATE.minSignals) reasons.push(`FEW_SIGNALS(${n}<${GATE.minSignals})`);
  if (symbols < GATE.minSymbols) reasons.push(`FEW_SYMBOLS(${symbols}<${GATE.minSymbols})`);
  const overallT = tStat(nets);
  if (!(overallT >= GATE.minTStat)) reasons.push(`LOW_TSTAT(${round(overallT, 2)})`);
  if (h1.length >= 10 && !(mean(h1) > 0)) reasons.push('H1_NOT_POSITIVE');
  if (h2.length >= 10 && !(mean(h2) > 0)) reasons.push('H2_NOT_POSITIVE');
  const positiveShare = nets.filter((v) => v > 0).length / n;
  if (!(positiveShare >= GATE.minPositiveShare)) reasons.push('POSITIVE_SHARE_LOW');
  return {
    n,
    symbols,
    meanNet: round(mean(nets)),
    meanGross: round(mean(signals.map((s) => s.gross))),
    tStat: round(overallT, 3),
    positiveShare: round(positiveShare, 3),
    h1MeanNet: h1.length ? round(mean(h1)) : null,
    h2MeanNet: h2.length ? round(mean(h2)) : null,
    h1TStat: h1.length ? round(tStat(h1), 3) : null,
    h2TStat: h2.length ? round(tStat(h2), 3) : null,
    status: reasons.length === 0 ? 'SURVIVOR' : 'REJECTED',
    reasons,
  };
}

function aucScore(labels, scores) {
  const pairs = labels.map((label, i) => ({ label, score: scores[i] }));
  let positives = 0;
  let negatives = 0;
  for (const p of pairs) { if (p.label === 1) positives += 1; else negatives += 1; }
  if (!positives || !negatives) return null;
  let wins = 0;
  for (const a of pairs) {
    if (a.label !== 1) continue;
    for (const b of pairs) {
      if (b.label !== 0) continue;
      if (a.score > b.score) wins += 1;
      else if (a.score === b.score) wins += 0.5;
    }
  }
  return wins / (positives * negatives);
}

/**
 * 작은 로지스틱 회귀를 직접 구현해 학습한다(외부 ML 라이브러리 없음).
 * 시간순 앞 70%로 학습하고 뒤 30%로 검증한다(무작위 섞기 금지 — 미래 누출 방지).
 */
export function trainLogisticModelV1({ samples, splitRatio = 0.7, epochs = 180, learningRate = 0.15, l2 = 0.001 }) {
  if (!samples.length) return { trained: false, reason: 'NO_SAMPLES' };
  const order = samples.slice().sort((a, b) => a.time - b.time);
  const split = Math.floor(order.length * splitRatio);
  const train = order.slice(0, split);
  const validation = order.slice(split);
  if (train.length < 100 || validation.length < 50) {
    return { trained: false, reason: `INSUFFICIENT_SAMPLES(${train.length}/${validation.length})`, trainSamples: train.length, validationSamples: validation.length };
  }
  const dim = train[0].x.length;
  const means = new Array(dim).fill(0);
  const sds = new Array(dim).fill(0);
  for (const row of train) for (let j = 0; j < dim; j += 1) means[j] += row.x[j];
  for (let j = 0; j < dim; j += 1) means[j] /= train.length;
  for (const row of train) for (let j = 0; j < dim; j += 1) sds[j] += (row.x[j] - means[j]) ** 2;
  for (let j = 0; j < dim; j += 1) sds[j] = Math.sqrt(sds[j] / train.length) || 1;
  const normalize = (x) => x.map((v, j) => (v - means[j]) / sds[j]);
  const trainX = train.map((r) => normalize(r.x));
  const validX = validation.map((r) => normalize(r.x));
  const weights = new Array(dim).fill(0);
  let bias = 0;
  const sigmoid = (z) => 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, z))));
  for (let epoch = 0; epoch < epochs; epoch += 1) {
    const gradW = new Array(dim).fill(0);
    let gradB = 0;
    for (let i = 0; i < trainX.length; i += 1) {
      let z = bias;
      for (let j = 0; j < dim; j += 1) z += weights[j] * trainX[i][j];
      const err = sigmoid(z) - train[i].y;
      gradB += err;
      for (let j = 0; j < dim; j += 1) gradW[j] += err * trainX[i][j];
    }
    const m = trainX.length;
    bias -= learningRate * (gradB / m);
    for (let j = 0; j < dim; j += 1) weights[j] -= learningRate * (gradW[j] / m + l2 * weights[j]);
  }
  const score = (x) => { let z = bias; for (let j = 0; j < dim; j += 1) z += weights[j] * x[j]; return sigmoid(z); };
  const trainScores = trainX.map(score);
  const validScores = validX.map(score);
  const trainLabels = train.map((r) => r.y);
  const validLabels = validation.map((r) => r.y);
  const trainAuc = aucScore(trainLabels, trainScores);
  const validationAuc = aucScore(validLabels, validScores);
  const topShare = 0.1;
  const sortedValid = validScores.map((s, i) => ({ s, label: validLabels[i] })).sort((a, b) => b.s - a.s);
  const top = sortedValid.slice(0, Math.max(1, Math.floor(sortedValid.length * topShare)));
  const baseRate = validLabels.filter((v) => v === 1).length / validLabels.length;
  const topHitRate = top.filter((r) => r.label === 1).length / top.length;
  const featureWeights = Object.fromEntries(MODEL_FEATURE_IDS_V1.slice(0, dim).map((id, j) => [id, round(weights[j], 5)]));
  const topFeatures = Object.entries(featureWeights)
    .sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]))
    .slice(0, 6)
    .map(([id, weight]) => ({ id, weight }));
  return {
    trained: true,
    trainSamples: train.length,
    validationSamples: validation.length,
    trainAuc: trainAuc == null ? null : round(trainAuc, 4),
    validationAuc: validationAuc == null ? null : round(validationAuc, 4),
    validationBaseRate: round(baseRate, 4),
    validationTop10HitRate: round(topHitRate, 4),
    topFeatures,
    epochs,
  };
}

/** 한 시장·시간봉 묶음에서 규칙 평가와 모델 학습을 수행한다. */
export function evaluateLaneV1({ lane, timeframe, series, costBps, rules = INDICATOR_RULE_CATALOG_V1, horizonBars }) {
  const allowShort = lane === 'FUTURES';
  const results = [];
  for (const rule of rules) {
    if (rule.side === 'SHORT' && !allowShort) continue;
    const evaluation = evaluateRuleV1({ rule, series, horizonBars, costBps });
    results.push({
      ruleId: rule.id, label: rule.label, origin: rule.origin, side: rule.side,
      lane, timeframe, costBps, horizonBars, ...evaluation,
    });
  }
  // 학습 표본: 모든 특징이 있는 봉 → 다음 지평 순수익 > 0 여부(방향별).
  const samples = [];
  for (const item of series) {
    const { rows, features, symbol } = item;
    const lastIndex = rows.length - 1 - (horizonBars + 1);
    for (let i = 60; i <= lastIndex; i += 7) {
      const x = modelFeatureVectorV1(features, i);
      if (!x) continue;
      const entry = rows[i + 1].open;
      const exit = rows[i + 1 + horizonBars].open;
      if (!(entry > 0) || !(exit > 0)) continue;
      const netLong = (exit - entry) / entry - costBps / 10_000;
      samples.push({ time: rows[i].time, symbol, x, y: netLong > 0 ? 1 : 0 });
    }
  }
  const model = trainLogisticModelV1({ samples });
  return { results, model: { lane, timeframe, horizonBars, costBps, sampleCount: samples.length, ...model } };
}

async function readJsonFile(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}
async function sha256File(path) {
  const buf = await readFile(path);
  return createHash('sha256').update(buf).digest('hex');
}

/** 승인된 비용표에서 시장별 왕복 비용(bps)을 읽는다. 없으면 평가하지 않는다. */
export async function loadApprovedCostsV1(costTablePath = DEFAULT_COST_TABLE_PATH_V1) {
  const table = await readJsonFile(costTablePath);
  const sha256 = await sha256File(costTablePath);
  const markets = table?.markets ?? {};
  const costByLaneTimeframe = {};
  for (const [lane, map] of Object.entries(LANE_COST_KEY)) {
    costByLaneTimeframe[lane] = {};
    for (const [timeframe, key] of Object.entries(map)) {
      const bps = markets?.[key]?.roundTripBps;
      if (typeof bps !== 'number' || !Number.isFinite(bps) || bps < 0) {
        throw new Error(`COST_TABLE_MARKET_MISSING:${key}`);
      }
      costByLaneTimeframe[lane][timeframe] = { key, roundTripBps: bps };
    }
  }
  return { path: costTablePath, sha256, modelVersion: table?.modelVersion ?? null, updatedAt: table?.updatedAt ?? null, costByLaneTimeframe };
}

async function readDirJsonFiles(dir) {
  let names;
  try { names = await readdir(dir); } catch { return []; }
  return names.filter((name) => name.endsWith('.json') && name !== 'manifest.json').sort();
}

/** 캔들 파일을 읽어 시장·시간봉별로 묶는다. 300봉 미만 파일은 버린다. */
export async function loadIndicatorUniverseV1({ candleDir, stocksDir, maxSeriesPerLane = MAX_SERIES_PER_LANE } = {}) {
  const buckets = new Map();
  const push = (lane, timeframe, symbol, rows) => {
    if (!Array.isArray(rows) || rows.length < MIN_SERIES_BARS) return;
    const key = `${lane}:${timeframe}`;
    if (!buckets.has(key)) buckets.set(key, []);
    const list = buckets.get(key);
    if (list.length >= maxSeriesPerLane) return;
    list.push({ symbol, rows });
  };
  for (const name of await readDirJsonFiles(candleDir)) {
    try {
      const data = await readJsonFile(join(candleDir, name));
      const lane = data.lane === 'FUTURES' ? 'FUTURES' : data.lane === 'SPOT' ? 'SPOT' : null;
      if (!lane || !data.timeframe) continue;
      push(lane, String(data.timeframe), String(data.symbol ?? name), data.rows);
    } catch { /* 손상 파일은 건너뛴다 */ }
  }
  for (const lane of ['KR', 'US']) {
    for (const name of await readDirJsonFiles(join(stocksDir, lane))) {
      try {
        const data = await readJsonFile(join(stocksDir, lane, name));
        const timeframe = data.timeframe ?? (name.includes('_1D') ? '1D' : name.includes('_60m') ? '60m' : null);
        if (!timeframe) continue;
        push(lane, String(timeframe), String(data.symbol ?? name), data.rows);
      } catch { /* 손상 파일은 건너뛴다 */ }
    }
  }
  return buckets;
}

async function readJsonLinesFile(path) {
  try {
    const text = await readFile(path, 'utf8');
    const rows = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try { rows.push(JSON.parse(line)); } catch { /* 손상 줄은 건너뛴다 */ }
    }
    return rows;
  } catch { return []; }
}

/**
 * 그록(무료 AI) 지표 제안을 자동으로 우리 규칙으로 편입한다.
 * 보관 이력(proposals.jsonl)과 최신 결과(latest.json)를 함께 읽고, 알아볼 수 없는 문장은 사유와 함께 건너뛴다.
 */
export async function loadGroqAutoRulesV1({ groqDir } = {}) {
  const proposals = [];
  if (groqDir) {
    for (const row of await readJsonLinesFile(join(groqDir, 'proposals.jsonl'))) {
      if (row && typeof row === 'object') proposals.push({ name: row.name, entryRule: row.entryRule, side: row.side, idea: row.idea });
    }
    try {
      const latest = JSON.parse(await readFile(join(groqDir, 'latest.json'), 'utf8'));
      if (latest?.status === 'COMPLETED' && Array.isArray(latest.proposals)) {
        for (const row of latest.proposals) proposals.push({ name: row.name, entryRule: row.entryRule, side: row.side, idea: row.idea });
      }
    } catch { /* 최신 결과가 없으면 보관 이력만 사용한다 */ }
  }
  const { rules, skipped, stats } = compileGroqProposalsV1(proposals);
  return { rules, skipped, stats };
}

function latestTimeOf(series) {
  let latest = 0;
  for (const item of series) {
    const t = item.rows[item.rows.length - 1]?.time ?? 0;
    if (t > latest) latest = t;
  }
  return latest;
}

/**
 * 지표 연구 한 사이클. 캔들을 읽어 규칙 평가 → 통과 규칙 선별 → 모델 학습 → 산출물 기록.
 * 평가 근거(비용표)를 읽지 못하면 조용히 0건 성공을 쓰지 않고 실패한다.
 */
export async function runIndicatorIdeaLabV1(input = {}) {
  const candleDir = input.candleDir ?? '/opt/stock-app/data/ml/indicator-research/candles';
  const stocksDir = input.stocksDir ?? '/opt/stock-app/data/ml/indicator-research/candles-stocks';
  const costTablePath = input.costTablePath ?? DEFAULT_COST_TABLE_PATH_V1;
  const outPath = input.outPath ?? null;
  const nowMs = input.now ?? Date.now();
  const costs = await loadApprovedCostsV1(costTablePath);
  const buckets = await loadIndicatorUniverseV1({ candleDir, stocksDir, maxSeriesPerLane: input.maxSeriesPerLane });
  // 그록 제안 자동 편입 — 사람 손 없이 매시간 이력에서 규칙을 다시 만든다.
  const stateRoot = input.stateRoot ?? (outPath ? dirname(dirname(outPath)) : null);
  const groqDir = input.groqDir ?? (stateRoot ? join(stateRoot, 'groq-research') : null);
  const auto = await loadGroqAutoRulesV1({ groqDir });
  const catalog = [...INDICATOR_RULE_CATALOG_V1, ...auto.rules];

  const results = [];
  const models = [];
  const universe = [];
  let latestCandleTime = 0;
  let attempts = 0;
  for (const [key, series] of [...buckets.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const [lane, timeframe] = key.split(':');
    const horizonBars = HORIZON_BARS_V1[timeframe];
    const cost = costs.costByLaneTimeframe[lane]?.[timeframe];
    if (!horizonBars || !cost) continue;
    const prepared = [];
    for (const item of series) {
      prepared.push({ symbol: item.symbol, rows: item.rows, features: computeIndicatorFeaturesV1(item.rows) });
    }
    const laneResult = evaluateLaneV1({ lane, timeframe, series: prepared, costBps: cost.roundTripBps, horizonBars, rules: catalog });
    results.push(...laneResult.results);
    models.push(laneResult.model);
    attempts += laneResult.results.length;
    const lastTime = latestTimeOf(series);
    if (lastTime > latestCandleTime) latestCandleTime = lastTime;
    universe.push({ lane, timeframe, symbols: prepared.length, bars: prepared.reduce((sum, item) => sum + item.rows.length, 0), latestTime: lastTime ? new Date(lastTime).toISOString() : null });
  }

  const survivors = results
    .filter((row) => row.status === 'SURVIVOR')
    .sort((a, b) => (b.tStat ?? -99) - (a.tStat ?? -99));
  const topCandidates = results
    .slice()
    .sort((a, b) => (b.tStat ?? -99) - (a.tStat ?? -99))
    .slice(0, 12);

  const payload = {
    contract: INDICATOR_LAB_CONTRACT_V1,
    schemaVersion: 1,
    generatedAt: new Date(nowMs).toISOString(),
    durationMs: null,
    dataAsOf: latestCandleTime ? new Date(latestCandleTime).toISOString() : null,
    dataAgeMs: latestCandleTime ? nowMs - latestCandleTime : null,
    costTable: { path: costs.path, sha256: costs.sha256, modelVersion: costs.modelVersion, updatedAt: costs.updatedAt, source: 'market-prediction-lab/docs/research-loop/costs.json' },
    effort: {
      rulesInCatalog: catalog.length,
      baseRules: INDICATOR_RULE_CATALOG_V1.length,
      groqProposalsRead: auto.stats.proposals,
      groqRulesCompiled: auto.stats.compiled,
      groqRulesSkipped: auto.stats.skipped,
      attempts,
      multipleTestingNote: '시도 횟수를 attempts 에 기록한다. 통과 기준은 t>=2, 앞/뒤 절반 모두 플러스, 표본 60 이상, 종목 6개 이상.',
    },
    groqAutoRules: {
      proposalsRead: auto.stats.proposals,
      compiled: auto.stats.compiled,
      skipped: auto.stats.skipped,
      ruleIds: auto.rules.map((rule) => rule.id),
      skippedDetails: auto.skipped.slice(0, 20),
      automatic: true,
      note: '그록 무료 AI 제안 문장을 우리 지표 코드로 자동 변환한 규칙입니다. 알아볼 수 없는 문장은 지어내지 않고 건너뛰며 사유를 남깁니다. 평가는 다른 규칙과 같은 기준으로 합니다.',
    },
    gates: GATE,
    universe,
    results,
    survivors,
    topCandidates,
    models,
    methodology: {
      entry: '신호가 난 봉(i) 다음 봉(i+1) 시가 진입',
      exit: `진입 후 HORIZON_BARS 봉 뒤 시가 청산(60m:6봉, 4H:3봉, 1D:5봉)`,
      cost: '승인 비용표 roundTripBps 왕복 차감(수수료·세금·스프레드·슬리피지 합산 가정)',
      lookAhead: '모든 지표는 i번째 마감봉까지의 값만 사용. 미래 봉 참조 없음.',
      split: '앞 절반(H1)/뒤 절반(H2) 모두 플러스여야 생존. 모델은 시간순 앞 70% 학습/뒤 30% 검증.',
      caveat: '같은 종목에서 신호가 연달아 겹칠 수 있어 t-통계량은 독립 표본 가정보다 낙관적일 수 있다. 생존 규칙도 실제 거래 전 종목별·기간별 확인이 필요하다.',
      survivorship: '주식 캔들 목록은 현재 상장 종목 기준이라 생존편향이 있을 수 있다.',
      ideas: '깃허브·트레이딩뷰 등에 공개된 지표 개념을 참고해 우리 코드로 새로 구현. 코드 복사 없음.',
      autoIncluded: '무료 AI(그록) 제안은 GROQ_AUTO 규칙으로 자동 변환해 카탈로그에 합치고 같은 비용·같은 통과 기준으로 평가한다.',
    },
    executionAuthority: 'NONE',
    profitabilityClaimAllowed: false,
    disclaimer: '연구 기록입니다. 실제 주문 권한이 없고 수익을 보장하지 않습니다.',
  };
  payload.durationMs = Date.now() - nowMs;

  if (outPath) {
    await mkdir(dirname(outPath), { recursive: true, mode: 0o750 });
    const tmp = `${outPath}.tmp-${process.pid}-${Date.now()}`;
    await writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o640 });
    await rename(tmp, outPath);
  }
  return payload;
}
