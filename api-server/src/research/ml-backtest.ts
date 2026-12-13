/**
 * 비용 반영 단일 포지션 백테스트 — "ML 점수가 실제로 돈이 되는가"를 관측한다.
 *
 * 규칙:
 *  - 확정 봉만 쓴다. 진입은 신호 다음 봉 시가, 청산은 손절/목표/지평 종가 중 먼저 닿는 쪽.
 *  - 비용은 왕복 bps 로 뺀다. 비용표(costs.json)의 sha256 이 승인 기록에 없으면
 *    costApproved=false 이고, 이 결과는 관측값일 뿐 승격 근거가 아니다.
 *  - 표본 30건 미만은 INSUFFICIENT (판정 불가). 0 으로 채우지 않는다.
 *  - 어떤 경우에도 verdict 는 OBSERVATION_ONLY 를 넘지 않는다(실주문 판단 아님).
 */
import type { Candle } from './ml-split';

export interface BacktestOptions {
  horizon: number;
  /** 왕복 비용(bps). 12 = 0.12% */
  costRoundTripBps: number;
  /** 손절 폭(%). 미지정 시 손절 없음. */
  stopPct?: number;
  /** 목표 폭(%). 미지정 시 목표 없음(지평 종가 청산). */
  takePct?: number;
  /**
   * 추세 체제 필터 — 진입 시점 종가가 N봉 단순이동평균 위일 때만 롱 진입한다.
   * ML 이 '터질 후보'를 골라도 시장이 하락 체제면 롱은 진다(실측: 코인 1H 전 청산규칙 마이너스).
   */
  regimeSma?: number | null;
  /**
   * 포지션 방향. short 이면 하락에 베팅한다(선물 전용 가정).
   * 손절/목표 부호가 뒤집히고, 체제 필터는 '종가 < SMA' 일 때만 진입한다.
   */
  direction?: 'LONG' | 'SHORT';
}

export interface ThresholdResult {
  threshold: number;
  trades: number;
  wins: number;
  winRate: number | null;
  avgGrossPct: number | null;
  avgNetPct: number | null;
  /** 기대값(건당 순손익, %). */
  expectancyPct: number | null;
  profitFactor: number | null;
  maxDrawdownPct: number | null;
  verdict: 'INSUFFICIENT' | 'NO_EDGE' | 'COST_DOMINATED' | 'OBSERVATION_ONLY';
}

function pct(value: number): number {
  return Number.isFinite(value) ? Math.round(value * 1000) / 1000 : null as unknown as number;
}

export function evaluateThreshold(
  input: {
    timestamps: readonly string[];
    probabilities: readonly number[];
    candles: readonly Candle[];
  },
  threshold: number,
  options: BacktestOptions,
): ThresholdResult {
  // 확률은 '봉 시각'으로 맞춘다. 배열 인덱스로 섞으면 피처 시작 오프셋(lookback)만큼
  // 진입 시점이 밀려 거래 건수가 실제보다 적게 나온다(실측 버그).
  const probabilityByTs = new Map<string, number>();
  for (let index = 0; index < input.timestamps.length; index += 1) {
    probabilityByTs.set(input.timestamps[index], input.probabilities[index]);
  }
  const costPct = options.costRoundTripBps / 100;
  const isShort = options.direction === 'SHORT';
  // 체제 필터용 이동평균(확정 봉만).
  let regimeSma: Array<number | null> | null = null;
  if (options.regimeSma != null && options.regimeSma > 0) {
    const period = Math.floor(options.regimeSma);
    regimeSma = new Array(input.candles.length).fill(null);
    let sum = 0;
    for (let index = 0; index < input.candles.length; index += 1) {
      sum += input.candles[index].close;
      if (index >= period) sum -= input.candles[index - period].close;
      if (index >= period - 1) regimeSma[index] = sum / period;
    }
  }

  const nets: number[] = [];
  const grosses: number[] = [];
  let wins = 0;

  let k = 0;
  while (k < input.candles.length) {
    const probability = probabilityByTs.get(input.candles[k].ts);
    if (probability == null || !(probability >= threshold)) {
      k += 1;
      continue;
    }
    if (regimeSma) {
      const smaValue = regimeSma[k];
      const aligned = smaValue != null && (isShort
        ? input.candles[k].close < smaValue
        : input.candles[k].close > smaValue);
      if (!aligned) {
        k += 1;
        continue; // 체제와 반대 방향 신호는 버린다(신호가 아니라 체제가 문제일 때)
      }
    }
    const entryIndex = k + 1;
    const entry = input.candles[entryIndex]?.open;
    if (!entry || !(entry > 0)) {
      k += 1;
      continue;
    }
    const lastIndex = Math.min(entryIndex + options.horizon, input.candles.length - 1);
    let exitIndex = lastIndex;
    let grossPct: number | null = null;
    for (let j = entryIndex; j <= lastIndex; j += 1) {
      const bar = input.candles[j];
      const lowPct = ((bar.low - entry) / entry) * 100;
      const highPct = ((bar.high - entry) / entry) * 100;
      // 숏은 손절/목표가 반대다: 위로 가면 손절, 아래로 가면 목표.
      if (options.stopPct != null && (isShort ? highPct >= options.stopPct : lowPct <= -options.stopPct)) {
        grossPct = -options.stopPct;
        exitIndex = j;
        break;
      }
      if (options.takePct != null && (isShort ? lowPct <= -options.takePct : highPct >= options.takePct)) {
        grossPct = options.takePct;
        exitIndex = j;
        break;
      }
    }
    if (grossPct == null) {
      const exitClose = input.candles[exitIndex]?.close;
      if (!exitClose) {
        k += 1;
        continue;
      }
      grossPct = (isShort ? (entry - exitClose) / entry : (exitClose - entry) / entry) * 100;
    }
    const netPct = grossPct - costPct;
    grosses.push(grossPct);
    nets.push(netPct);
    if (netPct > 0) wins += 1;
    k = exitIndex + 1; // 겹치는 포지션 금지
  }

  const trades = nets.length;
  if (trades === 0) {
    return { threshold, trades: 0, wins: 0, winRate: null, avgGrossPct: null, avgNetPct: null, expectancyPct: null, profitFactor: null, maxDrawdownPct: null, verdict: 'INSUFFICIENT' };
  }
  const avgNet = nets.reduce((a, b) => a + b, 0) / trades;
  const avgGross = grosses.reduce((a, b) => a + b, 0) / trades;
  const gains = nets.filter((value) => value > 0).reduce((a, b) => a + b, 0);
  const losses = Math.abs(nets.filter((value) => value <= 0).reduce((a, b) => a + b, 0));

  let equity = 0;
  let peak = 0;
  let maxDrawdown = 0;
  for (const net of nets) {
    equity += net;
    peak = Math.max(peak, equity);
    maxDrawdown = Math.max(maxDrawdown, peak - equity);
  }

  const verdict: ThresholdResult['verdict'] = trades < 30
    ? 'INSUFFICIENT'
    : avgNet <= 0
      ? (avgGross > 0 ? 'COST_DOMINATED' : 'NO_EDGE')
      : 'OBSERVATION_ONLY';

  return {
    threshold,
    trades,
    wins,
    winRate: wins / trades,
    avgGrossPct: pct(avgGross),
    avgNetPct: pct(avgNet),
    expectancyPct: pct(avgNet),
    profitFactor: losses > 0 ? Math.round((gains / losses) * 100) / 100 : null,
    maxDrawdownPct: pct(maxDrawdown),
    verdict,
  };
}

/**
 * 확률 분포 기반 임계값 — 사건이 드문 모델(기저율 5%)은 0.5 같은 고정 임계값이 의미 없다.
 * 상위 q 분위(0.99/0.97/0.95/0.90/0.80)를 써서 "상위 몇 %만 골랐을 때"를 본다.
 */
export function quantileThresholds(probabilities: readonly number[], quantiles: readonly number[] = [0.99, 0.97, 0.95, 0.9, 0.8]): number[] {
  const sorted = [...probabilities].filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
  if (!sorted.length) return [];
  return quantiles.map((q) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(q * (sorted.length - 1))))]);
}

export function sweepThresholds(
  input: { timestamps: readonly string[]; probabilities: readonly number[]; candles: readonly Candle[] },
  options: BacktestOptions & { thresholds?: number[] } = { horizon: 12, costRoundTripBps: 12 },
): ThresholdResult[] {
  const thresholds = options.thresholds ?? [0.4, 0.5, 0.55, 0.6, 0.65, 0.7];
  return thresholds.map((threshold) => evaluateThreshold(input, threshold, options));
}

/** 승인된 비용표만 'gate' 로 인정한다. 없으면 관측값으로만 표시한다. */
export function costApprovalState(input: {
  tableSha256: string;
  approvedShas: readonly string[];
}): { costApproved: boolean; note: string } {
  const approved = input.approvedShas.includes(input.tableSha256);
  return approved
    ? { costApproved: true, note: '승인된 비용표 sha256 과 일치합니다.' }
    : { costApproved: false, note: '비용표 sha256 이 승인 기록에 없습니다. 이 결과는 관측값이며 승격 근거가 아닙니다.' };
}
