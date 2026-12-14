/**
 * ML 피처 엔지니어링 — 확정 봉만 쓴다(미래 참조 금지).
 *
 * 규칙:
 *  - 모든 피처는 i번째 봉 "까지"의 값만 쓴다. i+1 이상은 레이블 계산에만 쓰고,
 *    레이블은 학습/평가 단계에서만 소비한다(피처 벡터에는 절대 섞지 않는다).
 *  - 계산 불가(이력 부족)면 그 행은 버린다. 0으로 채워 넣지 않는다.
 *  - 피처 이름과 순서는 FEATURE_NAMES 로 고정한다. 모델 가중치는 이 순서에 묶인다.
 */
import type { Candle } from './ml-split';

export const FEATURE_NAMES = [
  'ret1',
  'ret3',
  'ret5',
  'vol10',
  'rsi14',
  'macdHist',
  'atrPct',
  'volZ20',
  'rangePos',
  'distSma20',
  'distSma60',
  'sma20Slope',
  'bodyPct',
  'gapPct',
  'drawdown60',
  'distHigh60',
  'volTrend',
  // 중기 추세·체결가·연속성·변동성 체제·비대칭 하방 — 한 봉의 wick 이 아니라 상태를 본다.
  'roc20',
  'vwapDist20',
  'upStreak',
  'rangeExp',
  'rsiSlope',
  'downVol',
] as const;

export type FeatureName = (typeof FEATURE_NAMES)[number];

export interface FeatureRow {
  ts: string;
  x: number[];
  /** 전방(pre-surge) 레이블. 계산 불가 구간은 null. */
  y: number | null;
}

export type TradeDirection = 'long' | 'short';

export interface FeatureOptions {
  /** long = 상승(pre-surge) 레이블, short = 하락(pre-drop) 레이블. */
  direction?: TradeDirection;
  /**
   * 레이블 방식.
   *  - 'surge': horizon 안에 targetPct 이상 움직였는지(방향 무관 손익 아님)
   *  - 'triple': 3중 장벽 — 목표 먼저 닿으면 1, 손절 먼저 닿으면 0, 둘 다 아니면 버림(null).
   *    실제 청산규칙과 레이블을 일치시켜 '맞히는 문제'와 '버는 문제'를 같게 만든다.
   */
  labelMode?: 'surge' | 'triple';
  /** triple 레이블의 장벽 폭(%). */
  barrierStopPct?: number;
  barrierTakePct?: number;
  /** 피처 계산에 필요한 최소 이력(봉 개수). */
  lookback: number;
  /** 레이블 지평(봉 개수). */
  horizon: number;
  /** '터지기'로 볼 전방 상승률(%). */
  targetPct: number;
  /** 이미 오른 뒤 따라사는 것을 막는 과거 상승률 상한(%). */
  chaseGuardPct: number;
}

export const DEFAULT_FEATURE_OPTIONS: FeatureOptions = {
  direction: 'long',
  labelMode: 'surge',
  barrierStopPct: 1.5,
  barrierTakePct: 3,
  lookback: 60,
  horizon: 12,
  targetPct: 2,
  chaseGuardPct: 5,
};

function finite(value: number): boolean {
  return typeof value === 'number' && Number.isFinite(value);
}

export function sma(values: readonly number[], period: number): Array<number | null> {
  const out: Array<number | null> = new Array(values.length).fill(null);
  let sum = 0;
  for (let i = 0; i < values.length; i += 1) {
    sum += values[i];
    if (i >= period) sum -= values[i - period];
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

function ema(values: readonly number[], period: number): number[] {
  const k = 2 / (period + 1);
  const out: number[] = [];
  let prev = values[0] ?? 0;
  for (let i = 0; i < values.length; i += 1) {
    prev = i === 0 ? (values[0] ?? 0) : values[i] * k + prev * (1 - k);
    out.push(prev);
  }
  return out;
}

export function rsiSeries(values: readonly number[], period = 14): Array<number | null> {
  const out: Array<number | null> = new Array(values.length).fill(null);
  let gain = 0;
  let loss = 0;
  for (let i = 1; i < values.length; i += 1) {
    const diff = values[i] - values[i - 1];
    const up = Math.max(0, diff);
    const down = Math.max(0, -diff);
    if (i <= period) {
      gain += up;
      loss += down;
      if (i === period) {
        const avgGain = gain / period;
        const avgLoss = loss / period;
        out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
      }
      continue;
    }
    gain = (gain * (period - 1) + up) / period;
    loss = (loss * (period - 1) + down) / period;
    out[i] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
  }
  return out;
}

export function atrSeries(candles: readonly Candle[], period = 14): Array<number | null> {
  const out: Array<number | null> = new Array(candles.length).fill(null);
  const trs: number[] = [];
  for (let i = 0; i < candles.length; i += 1) {
    const c = candles[i];
    const prevClose = i === 0 ? c.open : candles[i - 1].close;
    const tr = Math.max(c.high - c.low, Math.abs(c.high - prevClose), Math.abs(c.low - prevClose));
    trs.push(tr);
    if (i >= period) {
      const window = trs.slice(i - period + 1, i + 1);
      out[i] = window.reduce((a, b) => a + b, 0) / period;
    }
  }
  return out;
}

function stdev(values: readonly number[]): number {
  if (values.length < 2) return 0;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const variance = values.reduce((a, b) => a + (b - mean) ** 2, 0) / (values.length - 1);
  return Math.sqrt(Math.max(0, variance));
}

/**
 * 레이블: horizon 봉 안에 targetPct 이상 상승(고가 기준)이 왔는지.
 * 이미 chaseGuardPct 넘게 오른 뒤라면 0(따라사기 금지) — ml-split.labelPreSurge 와 같은 규칙.
 */
export function labelForwardSurge(
  candles: readonly Candle[],
  horizon: number,
  targetPct: number,
  chaseGuardPct: number,
): Array<number | null> {
  const out: Array<number | null> = new Array(candles.length).fill(null);
  for (let i = 0; i < candles.length; i += 1) {
    if (i + horizon >= candles.length) continue; // 미래가 아직 없음 → 레이블 없음(0 아님)
    const base = candles[i].close;
    if (!finite(base) || base <= 0) continue;
    const past = candles[Math.max(0, i - horizon)].close;
    const pastGain = ((base - past) / past) * 100;
    if (finite(pastGain) && pastGain >= chaseGuardPct) {
      out[i] = 0;
      continue;
    }
    let hit = 0;
    for (let j = i + 1; j <= i + horizon; j += 1) {
      if (((candles[j].high - base) / base) * 100 >= targetPct) {
        hit = 1;
        break;
      }
    }
    out[i] = hit;
  }
  return out;
}

/**
 * 숏 레이블: horizon 봉 안에 targetPct 이상 하락(저가 기준)이 왔는지.
 * 이미 크게 빠진 뒤라면 0(추격 숏 금지) — 롱의 chaseGuard 와 대칭 규칙이다.
 */
export function labelForwardDrop(
  candles: readonly Candle[],
  horizon: number,
  targetPct: number,
  chaseGuardPct: number,
): Array<number | null> {
  const out: Array<number | null> = new Array(candles.length).fill(null);
  for (let i = 0; i < candles.length; i += 1) {
    if (i + horizon >= candles.length) continue;
    const base = candles[i].close;
    if (!finite(base) || base <= 0) continue;
    const past = candles[Math.max(0, i - horizon)].close;
    const pastDrop = -((base - past) / past) * 100;
    if (finite(pastDrop) && pastDrop >= chaseGuardPct) {
      out[i] = 0;
      continue;
    }
    let hit = 0;
    for (let j = i + 1; j <= i + horizon; j += 1) {
      if (((base - candles[j].low) / base) * 100 >= targetPct) {
        hit = 1;
        break;
      }
    }
    out[i] = hit;
  }
  return out;
}

/**
 * 3중 장벽 레이블 — 청산규칙과 같은 문제를 학습한다.
 *  목표(takePct)에 먼저 닿으면 1, 손절(stopPct)에 먼저 닿으면 0,
 *  지평 안에 둘 다 안 닿으면 null(정보 없음 — 억지로 0/1을 만들지 않는다).
 *  같은 봉 안에서 둘 다 닿으면 보수적으로 손절 먼저(0)로 본다.
 */
export function labelTripleBarrier(
  candles: readonly Candle[],
  horizon: number,
  stopPct: number,
  takePct: number,
  direction: TradeDirection = 'long',
): Array<number | null> {
  const out: Array<number | null> = new Array(candles.length).fill(null);
  for (let i = 0; i < candles.length; i += 1) {
    if (i + horizon >= candles.length) continue;
    const base = candles[i].close;
    if (!finite(base) || base <= 0) continue;
    let label: number | null = null;
    for (let j = i + 1; j <= i + horizon; j += 1) {
      const bar = candles[j];
      const upPct = ((bar.high - base) / base) * 100;
      const downPct = ((base - bar.low) / base) * 100;
      if (direction === 'short') {
        if (upPct >= stopPct) { label = 0; break; }      // 손절 먼저
        if (downPct >= takePct) { label = 1; break; }     // 목표 먼저
      } else {
        if (downPct >= stopPct) { label = 0; break; }
        if (upPct >= takePct) { label = 1; break; }
      }
    }
    out[i] = label;
  }
  return out;
}

/**
 * 종목 단위 지표 캐시 — featureAt 이 행마다 전체 지표를 다시 계산하던 문제를 고친다.
 *
 * 실측(2026-12-14): 2,999봉에서 buildFeatureMatrix 1회 = 19,089ms.
 *  ml-score 가 27종목을 채점하면 8분을 넘겨 180초 타임아웃에 걸리고,
 *  후보 파일이 갱신되지 않은 채 낡은 값이 남았다(자동화가 조용히 멈추는 형태).
 *  지표는 봉 배열마다 한 번만 계산하면 충분하다(같은 배열 참조를 키로 쓴 WeakMap).
 *
 * 주의: 봉 배열은 불변이어야 한다(학습·채점 경로는 모두 새 배열을 만든다).
 */
type IndicatorCache = {
  closes: number[];
  volumes: number[];
  sma20: Array<number | null>;
  sma60: Array<number | null>;
  rsi14: Array<number | null>;
  atr14: Array<number | null>;
  atr5: Array<number | null>;
  atr20: Array<number | null>;
  ema12: number[];
  ema26: number[];
  macdHist: number[];
};
const indicatorCache = new WeakMap<readonly Candle[], IndicatorCache>();

function indicatorsFor(candles: readonly Candle[]): IndicatorCache {
  const cached = indicatorCache.get(candles);
  if (cached) return cached;
  const closes = candles.map((c) => c.close);
  const volumes = candles.map((c) => c.volume);
  const ema12 = ema(closes, 12);
  const ema26 = ema(closes, 26);
  const macd = ema12.map((value, index) => value - ema26[index]);
  const signal = ema(macd, 9);
  const value: IndicatorCache = {
    closes,
    volumes,
    sma20: sma(closes, 20),
    sma60: sma(closes, 60),
    rsi14: rsiSeries(closes, 14),
    atr14: atrSeries(candles, 14),
    atr5: atrSeries(candles, 5),
    atr20: atrSeries(candles, 20),
    ema12,
    ema26,
    macdHist: macd.map((item, index) => item - signal[index]),
  };
  indicatorCache.set(candles, value);
  return value;
}

/** i번째 봉까지의 피처. 이력이 부족하거나 값이 비정상이면 null. */
export function featureAt(candles: readonly Candle[], i: number): number[] | null {
  if (i < DEFAULT_FEATURE_OPTIONS.lookback) return null;
  const indicators = indicatorsFor(candles);
  const { closes, volumes } = indicators;
  const c = candles[i];
  if (!finite(c.close) || c.close <= 0) return null;

  const window = candles.slice(Math.max(0, i - 60), i + 1);
  const windowCloses = window.map((row) => row.close);
  const rets: number[] = [];
  for (let k = 1; k < windowCloses.length; k += 1) {
    const prev = windowCloses[k - 1];
    if (!finite(prev) || prev <= 0) return null;
    rets.push(windowCloses[k] / prev - 1);
  }
  if (rets.length < 10) return null;

  const sma20 = indicators.sma20[i];
  const sma60 = indicators.sma60[i];
  const sma20Prev = indicators.sma20[i - 5];
  const rsi = indicators.rsi14[i];
  const rsiPrev = indicators.rsi14[i - 5];
  const atr = indicators.atr14[i];
  const atr5 = indicators.atr5[i];
  const atr20 = indicators.atr20[i];
  const macdHist = indicators.macdHist[i];

  const volWindow = volumes.slice(Math.max(0, i - 19), i + 1);
  const volMean = volWindow.reduce((a, b) => a + b, 0) / volWindow.length;
  const volSd = stdev(volWindow);

  const last20 = candles.slice(Math.max(0, i - 19), i + 1);
  const high20 = Math.max(...last20.map((row) => row.high));
  const low20 = Math.min(...last20.map((row) => row.low));
  const high60 = Math.max(...window.map((row) => row.high));

  const x = [
    rets.at(-1) ?? 0,
    (windowCloses.at(-1) as number) / (windowCloses.at(-4) as number) - 1,
    (windowCloses.at(-1) as number) / (windowCloses.at(-6) as number) - 1,
    stdev(rets.slice(-10)),
    rsi ?? 50,
    macdHist,
    atr != null && c.close > 0 ? atr / c.close : 0,
    volSd > 0 ? (volumes[i] - volMean) / volSd : 0,
    high20 > low20 ? (c.close - low20) / (high20 - low20) : 0.5,
    sma20 != null && sma20 > 0 ? c.close / sma20 - 1 : 0,
    sma60 != null && sma60 > 0 ? c.close / sma60 - 1 : 0,
    sma20 != null && sma20Prev != null && sma20Prev > 0 ? sma20 / sma20Prev - 1 : 0,
    c.high > c.low ? (c.close - c.open) / (c.high - c.low) : 0,
    // 갭: 전일 종가 대비 시가. 뉴스·공시 반응을 봉 안에서 바로 잡는다.
    i > 0 && candles[i - 1].close > 0 ? c.open / candles[i - 1].close - 1 : 0,
    // 60봉 최고 대비 현재 낙폭(0=고점, 1=바닥권).
    high60 > 0 ? 1 - c.close / high60 : 0,
    // 60봉 최고까지 거리(음수면 신고가 부근).
    high60 > 0 ? c.close / high60 - 1 : 0,
    // 거래량 추세: 최근 5봉 평균 / 20봉 평균. 1보다 크면 거래가 붙는 중.
    (() => {
      const last5 = volumes.slice(Math.max(0, i - 4), i + 1);
      const last20 = volumes.slice(Math.max(0, i - 19), i + 1);
      const avg5 = last5.reduce((a, b) => a + b, 0) / Math.max(1, last5.length);
      const avg20 = last20.reduce((a, b) => a + b, 0) / Math.max(1, last20.length);
      return avg20 > 0 ? Math.min(5, avg5 / avg20) : 1;
    })(),
    // 20봉 수익률 — 단기 되돌림/추세 지속을 구분한다.
    i >= 20 && closes[i - 20] > 0 ? closes[i] / closes[i - 20] - 1 : 0,
    // 20봉 VWAP 대비 거리 — 거래량 가중 체결가보다 위/아래인지(매수세 우위).
    (() => {
      const last = candles.slice(Math.max(0, i - 19), i + 1);
      let pv = 0;
      let vol = 0;
      for (const row of last) {
        const typical = (row.high + row.low + row.close) / 3;
        pv += typical * row.volume;
        vol += row.volume;
      }
      if (!(vol > 0)) return 0;
      const vwap = pv / vol;
      return vwap > 0 ? c.close / vwap - 1 : 0;
    })(),
    // 연속 상승 봉 수(0~1 정규화) — 추세 초입인지 과열인지.
    (() => {
      let streak = 0;
      for (let k = i; k > 0 && streak < 5; k -= 1) {
        if (candles[k].close > candles[k - 1].close) streak += 1;
        else break;
      }
      return streak / 5;
    })(),
    // 변동성 체제: 단기 ATR / 장기 ATR. 1보다 크면 변동이 확대되는 중.
    atr5 != null && atr20 != null && atr20 > 0 ? Math.min(3, atr5 / atr20) : 1,
    // RSI 기울기(5봉) — 과매수/과매도 탈출 방향.
    rsi != null && rsiPrev != null ? (rsi - rsiPrev) / 100 : 0,
    // 하방 변동성 비율 — 같은 변동성이라도 아래로 크게 흔들리면 위험하다.
    (() => {
      const downs = rets.filter((value) => value < 0);
      const all = stdev(rets);
      if (!(all > 0) || downs.length < 2) return 0.5;
      return Math.min(2, stdev(downs) / all);
    })(),
  ];
  if (x.some((value) => !finite(value))) return null;
  return x;
}

/** 학습 행렬. 이력 부족 행은 제외하고, 레이블 없는(미래 미확정) 행은 y=null 로 남긴다. */
export function buildFeatureMatrix(
  candles: readonly Candle[],
  options: Partial<FeatureOptions> = {},
): FeatureRow[] {
  const opts = { ...DEFAULT_FEATURE_OPTIONS, ...options };
  const labels = opts.labelMode === 'triple'
    ? labelTripleBarrier(
      candles,
      opts.horizon,
      opts.barrierStopPct ?? 1.5,
      opts.barrierTakePct ?? 3,
      opts.direction ?? 'long',
    )
    : opts.direction === 'short'
      ? labelForwardDrop(candles, opts.horizon, opts.targetPct, opts.chaseGuardPct)
      : labelForwardSurge(candles, opts.horizon, opts.targetPct, opts.chaseGuardPct);
  const rows: FeatureRow[] = [];
  for (let i = opts.lookback; i < candles.length; i += 1) {
    const x = featureAt(candles, i);
    if (!x) continue;
    rows.push({ ts: candles[i].ts, x, y: labels[i] });
  }
  return rows;
}

/** 학습에 바로 쓸 수 있는 행(레이블 확정분)만. */
export function labeledRows(rows: readonly FeatureRow[]): Array<{ ts: string; x: number[]; y: number }> {
  return rows.filter((row): row is { ts: string; x: number[]; y: number } => row.y === 0 || row.y === 1);
}
