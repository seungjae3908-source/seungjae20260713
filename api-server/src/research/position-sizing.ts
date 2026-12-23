/**
 * 사이징 권고 — 원장 신호를 '몇 % 비중으로 볼 것인가'로 환산한다(주문 없음).
 *
 * 왜 필요한가:
 *  - 지금 원장은 "신호가 맞았나"만 기록한다. 실제 운용은 '얼마나'가 성과의 절반이다.
 *  - 횡단면 검증에서 변동성 타깃(연 12%) + 드로다운 감속(10% → 0.3배)이 MDD를
 *    -54.7% → -25.9% 로 줄였다(2026-12-14 실측). 그 로직을 원장 쪽에도 같은 규칙으로 둔다.
 *
 * 경계:
 *  - 이 모듈은 주문을 내지 않는다. 화면·보고에 쓰는 '권고 비중'만 계산한다.
 *  - 값이 없으면 null. 0%나 100%로 위장하지 않는다.
 *  - 표본이 부족한 단계에서는 '권고'라는 단어를 쓰되 근거(연변동성·드로다운)를 함께 남긴다.
 */
import type { Candle } from '../research/ml-split';

export interface SizingPolicy {
  /** 연 변동성 목표(%). 기본 12. */
  targetVolAnnualPct: number;
  /** 비중 상한(레버리지 금지). 기본 1.0 */
  maxWeight: number;
  /** 비중 하한. 기본 0.2 */
  minWeight: number;
  /** 드로다운 감속 시작(%). 기본 10 */
  drawdownStartPct: number;
  /** 감속 최소 배수. 기본 0.3 */
  drawdownMinScale: number;
  /** 실현 변동성 측정 봉 수. 기본 20 */
  volWindow: number;
}

export const DEFAULT_SIZING_POLICY: SizingPolicy = {
  targetVolAnnualPct: 12,
  maxWeight: 1,
  minWeight: 0.2,
  drawdownStartPct: 10,
  drawdownMinScale: 0.3,
  volWindow: 20,
};

function stdev(values: readonly number[]): number | null {
  if (values.length < 2) return null;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const variance = values.reduce((a, b) => a + (b - mean) ** 2, 0) / (values.length - 1);
  return Math.sqrt(variance);
}

/** 봉 수익률 표준편차 → 연 변동성(%). 1D=252, 4H=252*6, 1H=252*24 로 스케일. */
export function annualizedVolPct(candles: readonly Candle[], timeframe: string, window = 20): number | null {
  if (candles.length < window + 1) return null;
  const closes = candles.slice(-(window + 1)).map((candle) => candle.close);
  const returns: number[] = [];
  for (let index = 1; index < closes.length; index += 1) {
    if (!(closes[index - 1] > 0) || !(closes[index] > 0)) continue;
    returns.push(closes[index] / closes[index - 1] - 1);
  }
  const sd = stdev(returns);
  if (sd == null) return null;
  const barsPerYear = timeframe === '1D' ? 252 : timeframe === '4H' ? 252 * 6 : timeframe === '1H' ? 252 * 24 : 252;
  return Math.round(sd * Math.sqrt(barsPerYear) * 10000) / 100;
}

/** 현재 드로다운(고점 대비 %) — 원장 결산 순손익 누적 기준. */
export function drawdownPctFromNets(nets: readonly number[]): number {
  let equity = 0;
  let peak = 0;
  let maxDrawdown = 0;
  for (const net of nets) {
    equity += net;
    peak = Math.max(peak, equity);
    maxDrawdown = Math.max(maxDrawdown, peak - equity);
  }
  return Math.round(maxDrawdown * 100) / 100;
}

export interface SizingAdvice {
  /** 권고 비중(0~1). 계산 불가면 null. */
  weight: number | null;
  /** 연 변동성(%). */
  annualVolPct: number | null;
  /** 변동성 목표로만 계산한 비중. */
  volWeight: number | null;
  /** 드로다운 감속 배수(0~1). */
  drawdownScale: number;
  /** 적용한 정책 요약(화면·보고용). */
  policyNote: string;
}

/**
 * 권고 비중 = clamp(목표변동성 / 실현변동성, min, max) × 드로다운 감속.
 * 실현 변동성이 0 이하이거나 계산 불가면 null(임의 기본값 금지).
 */
export function recommendWeight(input: {
  candles: readonly Candle[];
  timeframe: string;
  currentDrawdownPct: number | null;
  policy?: Partial<SizingPolicy>;
}): SizingAdvice {
  const policy = { ...DEFAULT_SIZING_POLICY, ...input.policy };
  const annualVol = annualizedVolPct(input.candles, input.timeframe, policy.volWindow);
  const policyNote = `변동성목표 ${policy.targetVolAnnualPct}% · 드로다운 감속 ${policy.drawdownStartPct}%→${policy.drawdownMinScale}배`;
  // 감속 배수는 변동성 계산과 무관하게 항상 계산한다(변동성 불가라고 해서 감속을 1로 두면 위험이 커진다).
  const drawdown = input.currentDrawdownPct ?? 0;
  const excess = Math.max(0, drawdown - policy.drawdownStartPct);
  const drawdownScale = Math.max(policy.drawdownMinScale, 1 - excess / 100);
  if (annualVol == null || !(annualVol > 0)) {
    return {
      weight: null,
      annualVolPct: annualVol,
      volWeight: null,
      drawdownScale: Math.round(drawdownScale * 1000) / 1000,
      policyNote,
    };
  }
  const raw = policy.targetVolAnnualPct / annualVol;
  const volWeight = Math.max(policy.minWeight, Math.min(policy.maxWeight, raw));
  const weight = Math.round(Math.max(0, Math.min(policy.maxWeight, volWeight * drawdownScale)) * 1000) / 1000;
  return {
    weight,
    annualVolPct: annualVol,
    volWeight: Math.round(volWeight * 1000) / 1000,
    drawdownScale: Math.round(drawdownScale * 1000) / 1000,
    policyNote,
  };
}
