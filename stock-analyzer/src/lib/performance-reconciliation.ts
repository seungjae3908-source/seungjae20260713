/**
 * performance-reconciliation.ts — 성과 지표 독립 재계산·상호검증(quantstats 대응, 순수).
 *
 * 왜 필요한가(P2-OSS-POC-CCXT-QUANTSTATS):
 *   백테스트 성과 숫자(Sharpe/Sortino/MaxDD/Calmar)는 서버가 계산해 화면에 그대로 표시된다.
 *   계산이 한 곳에서만 이뤄지면 버그가 있어도 "그럴듯한 숫자"로 보여 사용자가 속는다.
 *   여기서는 equityCurve 만으로 같은 지표를 다시 계산해 서버 값과 대조한다.
 *   불일치가 크면 화면에 경고를 띄우고, 검증되지 않은 성과를 신뢰하지 않게 한다.
 *
 * 안전: 이 모듈은 숫자만 다룬다. 주문/자금 관련 코드는 존재하지 않는다.
 */

export const PERFORMANCE_RECONCILIATION_CONTRACT = 'app-performance-reconciliation/v1';

export type EquityPoint = { timestamp: number; equity: number };

export type RecomputeOptions = {
  /** 연율화 기준 기간 수(1D=365, 1H=8760 …). 기본 252(거래일). */
  periodsPerYear?: number;
  /** 무위험 수익률(기간당). 기본 0. */
  riskFreePerPeriod?: number;
};

export type RecomputeResult = {
  sampleCount: number;
  /** 표본이 없으면 null(0 으로 속이지 않는다). */
  totalReturnPercent: number | null;
  maximumDrawdownPercent: number | null;
  sharpeRatio: number | null;
  sortinoRatio: number | null;
  calmarRatio: number | null;
  annualizedReturnPercent: number | null;
};

function finiteSeries(points: readonly EquityPoint[]): number[] {
  return points
    .filter((point) => point && Number.isFinite(point.equity) && point.equity > 0)
    .sort((left, right) => left.timestamp - right.timestamp)
    .map((point) => point.equity);
}

function mean(values: number[]): number {
  return values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;
}

function stdev(values: number[], sampleMean = mean(values)): number {
  if (values.length < 2) return 0;
  const variance = values.reduce((sum, value) => sum + (value - sampleMean) ** 2, 0) / (values.length - 1);
  return Math.sqrt(Math.max(0, variance));
}

/**
 * 하방 편차(다운사이드 데빌리에이션): 음의 수익률 제곱 평균의 제곱근.
 * 표본이 1개여도 정의된다(표본 표준편차로 계산하면 0 이 되어 Sortino 가 사라진다).
 */
function downsideDeviation(values: number[]): number {
  if (values.length === 0) return 0;
  const squares = values.map((value) => Math.min(0, value) ** 2);
  return Math.sqrt(squares.reduce((sum, value) => sum + value, 0) / values.length);
}

/** equity curve 로부터 기간 수익률 배열을 만든다. */
export function periodReturns(points: readonly EquityPoint[]): number[] {
  const equity = finiteSeries(points);
  const returns: number[] = [];
  for (let index = 1; index < equity.length; index += 1) {
    returns.push(equity[index] / equity[index - 1] - 1);
  }
  return returns;
}

export function computeMaximumDrawdownPercent(points: readonly EquityPoint[]): number {
  const equity = finiteSeries(points);
  let peak = equity[0] ?? 0;
  let maxDrawdown = 0;
  for (const value of equity) {
    if (value > peak) peak = value;
    if (peak > 0) maxDrawdown = Math.max(maxDrawdown, (peak - value) / peak);
  }
  return maxDrawdown * 100;
}

/**
 * 서버와 독립적으로 성과 지표를 재계산한다.
 * 표본이 부족하면 null 을 돌려준다(0 으로 속이지 않는다).
 */
export function recomputePerformance(points: readonly EquityPoint[], options: RecomputeOptions = {}): RecomputeResult {
  const periodsPerYear = Math.max(1, Number(options.periodsPerYear ?? 252));
  const riskFree = Number(options.riskFreePerPeriod ?? 0);
  const equity = finiteSeries(points);
  const returns = periodReturns(points);
  const first = equity[0] ?? null;
  const last = equity.at(-1) ?? null;
  if (returns.length === 0) {
    // 표본이 없으면 어떤 성과 지표도 주장하지 않는다.
    return {
      sampleCount: 0,
      totalReturnPercent: null,
      maximumDrawdownPercent: null,
      sharpeRatio: null,
      sortinoRatio: null,
      calmarRatio: null,
      annualizedReturnPercent: null,
    };
  }
  const totalReturnPercent = first && last ? (last / first - 1) * 100 : null;
  const maximumDrawdownPercent = computeMaximumDrawdownPercent(points);

  const excess = returns.map((value) => value - riskFree);
  const averageExcess = mean(excess);
  const deviation = stdev(returns);
  const downside = downsideDeviation(excess);
  const sharpeRatio = returns.length >= 2 && deviation > 0
    ? (averageExcess / deviation) * Math.sqrt(periodsPerYear)
    : null;
  const sortinoRatio = returns.length >= 2 && downside > 0
    ? (averageExcess / downside) * Math.sqrt(periodsPerYear)
    : null;

  // 연율화 수익률: 기하 평균 기준(표본이 2개 이상일 때만).
  const annualizedReturnPercent = returns.length >= 1 && first && last
    ? ((last / first) ** (periodsPerYear / returns.length) - 1) * 100
    : null;
  const calmarRatio = annualizedReturnPercent != null && maximumDrawdownPercent != null && maximumDrawdownPercent > 0
    ? annualizedReturnPercent / maximumDrawdownPercent
    : null;

  return {
    sampleCount: returns.length,
    totalReturnPercent,
    maximumDrawdownPercent,
    sharpeRatio,
    sortinoRatio,
    calmarRatio,
    annualizedReturnPercent,
  };
}

export type MetricComparison = {
  key: 'totalReturnPercent' | 'maximumDrawdownPercent' | 'sharpeRatio' | 'sortinoRatio' | 'calmarRatio';
  server: number | null;
  recomputed: number | null;
  delta: number | null;
  ok: boolean;
};

export type ReconciliationReport = {
  contract: typeof PERFORMANCE_RECONCILIATION_CONTRACT;
  ok: boolean;
  checked: number;
  mismatches: MetricComparison[];
  comparisons: MetricComparison[];
};

/**
 * 서버가 계산한 성과값과 재계산값을 대조한다.
 * 허용 오차는 "상대 오차(%) 또는 절대 오차" 중 큰 쪽을 쓴다(작은 값에서 과민 반응 방지).
 */
export function reconcileBacktestPerformance(server: {
  totalReturnPercent?: number | null;
  maximumDrawdownPercent?: number | null;
  sharpeRatio?: number | null;
  sortinoRatio?: number | null;
  calmarRatio?: number | null;
  equityCurve?: readonly EquityPoint[] | null;
}, options: RecomputeOptions & { tolerancePercent?: number } = {}): ReconciliationReport {
  const tolerancePercent = Math.max(0.1, Number(options.tolerancePercent ?? 5));
  const recomputed = recomputePerformance(server.equityCurve ?? [], options);
  if (recomputed.sampleCount === 0) {
    // equity curve 가 없으면 "검증 불가"다 — 검증됨으로 표시하지 않는다.
    return { contract: PERFORMANCE_RECONCILIATION_CONTRACT, ok: false, checked: 0, mismatches: [], comparisons: [] };
  }

  const pairs: Array<[MetricComparison['key'], number | null | undefined, number | null]> = [
    ['totalReturnPercent', server.totalReturnPercent, recomputed.totalReturnPercent],
    ['maximumDrawdownPercent', server.maximumDrawdownPercent, recomputed.maximumDrawdownPercent],
    ['sharpeRatio', server.sharpeRatio, recomputed.sharpeRatio],
    ['sortinoRatio', server.sortinoRatio, recomputed.sortinoRatio],
    ['calmarRatio', server.calmarRatio, recomputed.calmarRatio],
  ];

  const comparisons: MetricComparison[] = [];
  for (const [key, serverValue, recomputedValue] of pairs) {
    const hasServer = serverValue != null && Number.isFinite(serverValue);
    const hasRecomputed = recomputedValue != null && Number.isFinite(recomputedValue);
    if (!hasServer && !hasRecomputed) continue;
    const delta = hasServer && hasRecomputed ? Number(recomputedValue) - Number(serverValue) : null;
    let ok = true;
    if (hasServer !== hasRecomputed) {
      // 한쪽만 계산됐다면 표본 부족이다(불일치로 단정하지 않되, 검증됨으로 치지 않는다).
      ok = false;
    } else if (delta != null) {
      const base = Math.abs(Number(serverValue));
      const relative = base > 0 ? Math.abs(delta) / base * 100 : 0;
      ok = relative <= tolerancePercent || Math.abs(delta) <= tolerancePercent / 100;
    }
    comparisons.push({ key, server: hasServer ? Number(serverValue) : null, recomputed: hasRecomputed ? recomputedValue : null, delta, ok });
  }

  const mismatches = comparisons.filter((entry) => !entry.ok);
  return {
    contract: PERFORMANCE_RECONCILIATION_CONTRACT,
    ok: comparisons.length > 0 && mismatches.length === 0,
    checked: comparisons.length,
    mismatches,
    comparisons,
  };
}

/** 화면 표시용 한 줄 요약(불일치 시 경고 문구 포함). */
export function formatReconciliationSummary(report: ReconciliationReport): string {
  if (report.checked === 0) return '성과 지표 검증: equity curve 가 없어 대조할 수 없습니다.';
  if (report.ok) return `성과 지표 검증: ${report.checked}개 항목 서버 계산과 일치(독립 재계산).`;
  const detail = report.mismatches
    .map((entry) => `${entry.key}(서버 ${entry.server ?? '-'} / 재계산 ${entry.recomputed ?? '-'})`)
    .join(', ');
  return `⚠️ 성과 지표 불일치 ${report.mismatches.length}건 — ${detail}`;
}
