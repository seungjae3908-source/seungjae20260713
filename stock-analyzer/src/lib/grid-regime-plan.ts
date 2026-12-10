/**
 * 시장 상태 판정 + 그리드/추세 계획 계산기 (주문 없음).
 *
 * 목적: "지금 이 시장이 횡보인지 추세인지"를 확정봉만으로 판정하고,
 * 그에 맞는 방식(그리드 ↔ 추세)과 파라미터를 화면에 보여준다.
 *
 * 정직 규칙:
 * - 봉이 부족하면 계산하지 않고 '판정 불가'를 돌려준다(추정값을 만들지 않는다).
 * - 이 모듈은 주문을 내지 않는다. 계획(숫자)만 만든다.
 * - 지표는 확정봉 종가 기준이며, 값이 없으면 null 로 남긴다.
 */

export type Candle = { time: number; open: number; high: number; low: number; close: number; volume?: number | null };

export type RegimeKind = 'RANGE' | 'TREND_UP' | 'TREND_DOWN' | 'UNCLEAR' | 'INSUFFICIENT';

export type GridPlan = {
  kind: 'GRID';
  cells: number;
  gapPercent: number;
  leverage: number;
  capitalSharePercent: number;
  notionalCapKrw: number;
  lowerPrice: number;
  upperPrice: number;
  stopPrice: number;
  perCellKrw: number;
  roundTripCostPercent: number;
  netPerCellPercent: number;
  note: string;
};

export type TrendPlan = {
  kind: 'TREND';
  direction: 'LONG' | 'SHORT';
  entryStyle: string;
  stopPrice: number;
  targetPrice: number;
  riskPerUnit: number;
  note: string;
};

export type RegimeDecision = {
  regime: RegimeKind;
  label: string;
  adx: number | null;
  plusDi: number | null;
  minusDi: number | null;
  bandwidthPercent: number | null;
  bandwidthBaselinePercent: number | null;
  atrPercent: number | null;
  ma20SlopePercent: number | null;
  close: number | null;
  plan: GridPlan | TrendPlan | null;
  reasons: string[];
  enoughCandles: boolean;
};

const finite = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

function trueRanges(candles: readonly Candle[]): number[] {
  const out: number[] = [];
  for (let index = 1; index < candles.length; index += 1) {
    const current = candles[index]!;
    const previous = candles[index - 1]!;
    out.push(Math.max(
      current.high - current.low,
      Math.abs(current.high - previous.close),
      Math.abs(current.low - previous.close),
    ));
  }
  return out;
}

/** Wilder ADX(14). 확정봉만 사용한다. */
export function adx14(candles: readonly Candle[]): { adx: number; plusDi: number; minusDi: number } | null {
  const period = 14;
  if (candles.length < period * 3 + 1) return null;
  let trSum = 0;
  let plusSum = 0;
  let minusSum = 0;
  const dx: number[] = [];
  let smoothTr: number | null = null;
  let smoothPlus: number | null = null;
  let smoothMinus: number | null = null;

  for (let index = 1; index < candles.length; index += 1) {
    const current = candles[index]!;
    const previous = candles[index - 1]!;
    const up = current.high - previous.high;
    const down = previous.low - current.low;
    const plusDm = up > down && up > 0 ? up : 0;
    const minusDm = down > up && down > 0 ? down : 0;
    const tr = Math.max(
      current.high - current.low,
      Math.abs(current.high - previous.close),
      Math.abs(current.low - previous.close),
    );
    if (index <= period) {
      trSum += tr;
      plusSum += plusDm;
      minusSum += minusDm;
      continue;
    }
    if (smoothTr == null) {
      smoothTr = trSum;
      smoothPlus = plusSum;
      smoothMinus = minusSum;
    }
    smoothTr = smoothTr - smoothTr / period + tr;
    smoothPlus = (smoothPlus ?? 0) - (smoothPlus ?? 0) / period + plusDm;
    smoothMinus = (smoothMinus ?? 0) - (smoothMinus ?? 0) / period + minusDm;
    if (smoothTr <= 0) continue;
    const plusDi = (smoothPlus! / smoothTr) * 100;
    const minusDi = (smoothMinus! / smoothTr) * 100;
    const sum = plusDi + minusDi;
    if (sum > 0) dx.push((Math.abs(plusDi - minusDi) / sum) * 100);
  }
  if (dx.length < period) return null;

  // Wilder 평활로 ADX 마무리
  let adx = dx.slice(0, period).reduce((sum, value) => sum + value, 0) / period;
  for (let index = period; index < dx.length; index += 1) {
    adx = (adx * (period - 1) + dx[index]!) / period;
  }
  const last = candles.length - 1;
  const smooth = smoothTr ?? 0;
  if (smooth <= 0) return null;
  const previous = candles[last - 1]!;
  const plusDi = ((smoothPlus ?? 0) / smooth) * 100;
  const minusDi = ((smoothMinus ?? 0) / smooth) * 100;
  void previous;
  return { adx, plusDi, minusDi };
}

export function atrPercent14(candles: readonly Candle[]): number | null {
  const ranges = trueRanges(candles);
  if (ranges.length < 14) return null;
  const window = ranges.slice(-14);
  const atr = window.reduce((sum, value) => sum + value, 0) / window.length;
  const close = finite(candles.at(-1)?.close);
  if (close == null || close <= 0) return null;
  return (atr / close) * 100;
}

/** 볼린저(20, 2σ) 밴드 폭 %와 그 20봉 평균. */
export function bollingerWidth(candles: readonly Candle[]): { width: number; baseline: number } | null {
  const closes = candles.map((row) => row.close).filter((value) => Number.isFinite(value));
  if (closes.length < 40) return null;
  const widths: number[] = [];
  for (let end = 20; end <= closes.length; end += 1) {
    const window = closes.slice(end - 20, end);
    const mean = window.reduce((sum, value) => sum + value, 0) / window.length;
    const variance = window.reduce((sum, value) => sum + (value - mean) ** 2, 0) / window.length;
    const sd = Math.sqrt(variance);
    if (mean <= 0) continue;
    widths.push(((mean + 2 * sd) - (mean - 2 * sd)) / mean * 100);
  }
  if (widths.length < 21) return null;
  const current = widths.at(-1)!;
  const baseline = widths.slice(-21, -1).reduce((sum, value) => sum + value, 0) / 20;
  return { width: current, baseline };
}

export function ma20SlopePercent(candles: readonly Candle[]): number | null {
  const closes = candles.map((row) => row.close);
  if (closes.length < 26) return null;
  const ma = (end: number) => closes.slice(end - 20, end).reduce((sum, value) => sum + value, 0) / 20;
  const now = ma(closes.length);
  const before = ma(closes.length - 5);
  if (before <= 0) return null;
  return ((now - before) / before) * 100;
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

function rangeOf(candles: readonly Candle[], lookback = 30) {
  const window = candles.slice(-lookback);
  return {
    low: Math.min(...window.map((row) => row.low)),
    high: Math.max(...window.map((row) => row.high)),
  };
}

/** 시장 상태 판정 + 방식 계획. */
export function decideRegime(
  candles: readonly Candle[],
  capitalKrw: number | null,
  options?: { leverage?: number; capitalSharePercent?: number },
): RegimeDecision {
  const enoughCandles = candles.length >= 60;
  const base: RegimeDecision = {
    regime: 'INSUFFICIENT', label: '판정 불가', adx: null, plusDi: null, minusDi: null,
    bandwidthPercent: null, bandwidthBaselinePercent: null, atrPercent: null, ma20SlopePercent: null,
    close: finite(candles.at(-1)?.close), plan: null,
    reasons: enoughCandles ? [] : [`확정봉이 ${candles.length}개뿐입니다. 60개 이상 필요합니다.`],
    enoughCandles,
  };
  if (!enoughCandles) return base;

  const trend = adx14(candles);
  const atrPct = atrPercent14(candles);
  const band = bollingerWidth(candles);
  const slope = ma20SlopePercent(candles);
  const close = base.close;

  const reasons: string[] = [];
  if (!trend) reasons.push('ADX를 계산할 봉이 부족합니다.');
  if (atrPct == null) reasons.push('ATR을 계산할 봉이 부족합니다.');
  if (!band) reasons.push('볼린저 폭을 계산할 봉이 부족합니다.');

  let regime: RegimeKind = 'UNCLEAR';
  if (trend && band) {
    const narrowing = band.width <= band.baseline;
    if (trend.adx < 20 && narrowing) {
      regime = 'RANGE';
      reasons.push(`ADX ${trend.adx.toFixed(1)} < 20 이고 볼린저 폭 ${band.width.toFixed(2)}% ≤ 평균 ${band.baseline.toFixed(2)}% → 횡보`);
    } else if (trend.adx >= 25) {
      regime = trend.plusDi >= trend.minusDi ? 'TREND_UP' : 'TREND_DOWN';
      reasons.push(`ADX ${trend.adx.toFixed(1)} ≥ 25 (${trend.plusDi >= trend.minusDi ? '+DI 우위' : '−DI 우위'}) → 추세`);
    } else {
      reasons.push(`ADX ${trend.adx.toFixed(1)} · 폭 ${band.width.toFixed(2)}% 로 경계 구간 → 관망`);
    }
  }

  let plan: GridPlan | TrendPlan | null = null;
  const range = rangeOf(candles);

  if (regime === 'RANGE' && trend && atrPct != null && close != null) {
    const cells = Math.round(clamp(10 + (20 - trend.adx) / 2, 10, 20));
    const gapPercent = clamp(atrPct * 0.5, 0.8, 1.5);
    // 사용자 확정: 그리드도 레버리지 2배, 총자본의 70%를 투입한다.
    const GRID_CAPITAL_SHARE = Math.min(1, Math.max(0.05, (options?.capitalSharePercent ?? 70) / 100));
    // 선물만 레버리지를 쓴다(현물·주식은 1배). 사용자 확정: 선물 2배, 총자본 70%.
    const GRID_LEVERAGE = Math.max(1, Math.min(3, options?.leverage ?? 2));
    const gridCapital = capitalKrw != null && capitalKrw > 0 ? capitalKrw * GRID_CAPITAL_SHARE : 0;
    const perCell = gridCapital > 0 ? gridCapital / cells : 0;
    // 열린 칸의 명목 합계 상한: 자본 × 2 (레버리지 2배 상한과 같은 뜻)
    const notionalCap = capitalKrw != null && capitalKrw > 0 ? capitalKrw * GRID_LEVERAGE : 0;
    // 왕복 비용: 진입+청산 수수료 0.08% + 슬리피지 0.05%
    const roundTripCostPercent = 0.13;
    plan = {
      kind: 'GRID',
      cells,
      gapPercent: Number(gapPercent.toFixed(2)),
      leverage: GRID_LEVERAGE,
      capitalSharePercent: Math.round(GRID_CAPITAL_SHARE * 100),
      notionalCapKrw: Math.round(notionalCap),
      lowerPrice: Number(range.low.toFixed(close >= 1000 ? 0 : 4)),
      upperPrice: Number(range.high.toFixed(close >= 1000 ? 0 : 4)),
      stopPrice: Number((range.low * (1 - (gapPercent * 1.5) / 100)).toFixed(close >= 1000 ? 0 : 4)),
      perCellKrw: Math.round(perCell),
      roundTripCostPercent,
      netPerCellPercent: Number((gapPercent - roundTripCostPercent).toFixed(2)),
      note: `총자본 ${Math.round(GRID_CAPITAL_SHARE * 100)}%(${Math.round(gridCapital).toLocaleString('ko-KR')}원) · 레버리지 ${GRID_LEVERAGE}배 · 명목 상한 ${Math.round(notionalCap).toLocaleString('ko-KR')}원. `
        + `한 칸 ${gapPercent.toFixed(2)}% · 왕복비용 ${roundTripCostPercent}% → 칸당 순이익 ${(gapPercent - roundTripCostPercent).toFixed(2)}%. `
        + `명목 상한을 넘으면 신규 칸을 중지하고, 범위 이탈 시 그리드 전체를 정지합니다.`,
    };
  } else if ((regime === 'TREND_UP' || regime === 'TREND_DOWN') && atrPct != null && close != null) {
    const direction = regime === 'TREND_UP' ? 'LONG' : 'SHORT';
    const atr = (atrPct / 100) * close;
    const stopPrice = direction === 'LONG' ? close - 2 * atr : close + 2 * atr;
    const targetPrice = direction === 'LONG' ? close + 4 * atr : close - 4 * atr;
    plan = {
      kind: 'TREND',
      direction,
      entryStyle: direction === 'LONG'
        ? 'MA20 되돌림에서 거래량 1.5배 확인 후 진입'
        : 'MA20 반등 실패 + 거래량 1.5배 확인 후 진입',
      stopPrice: Number(stopPrice.toFixed(close >= 1000 ? 0 : 4)),
      targetPrice: Number(targetPrice.toFixed(close >= 1000 ? 0 : 4)),
      riskPerUnit: Number((2 * atr).toFixed(close >= 1000 ? 0 : 4)),
      note: '2×ATR 손절 · 1R 절반 익절 후 나머지는 추세 유지. 역방향 전환 시 그리드 금지.',
    };
  }

  const LABELS: Record<RegimeKind, string> = {
    RANGE: '횡보 · 그리드',
    TREND_UP: '상승추세 · 추세추종',
    TREND_DOWN: '하락추세 · 추세추종',
    UNCLEAR: '경계 · 관망',
    INSUFFICIENT: '판정 불가',
  };
  const label = LABELS[regime];

  return { ...base, regime, label, adx: trend?.adx ?? null, plusDi: trend?.plusDi ?? null,
    minusDi: trend?.minusDi ?? null, bandwidthPercent: band?.width ?? null,
    bandwidthBaselinePercent: band?.baseline ?? null, atrPercent: atrPct, ma20SlopePercent: slope,
    plan, reasons };
}
