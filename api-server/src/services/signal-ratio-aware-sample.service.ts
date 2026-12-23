/**
 * P3-SIGNAL-EVAL-RATIO-AWARE-SAMPLE-STATUS (27차)
 *
 * 표본 상태를 세 축으로 **분리**한다.
 *  1) 데이터 근거(data evidence): tradableBarRatio가 있는가/완전한가. 배율 자체는 판정하지 않는다.
 *  2) 독립 Outcome 수: signalId 기준 고유 확정 건수. 중복 레코드는 독립 표본이 아니다.
 *  3) 통계적 충분성: 선언된 minimumSampleSize(설정값) 대비 — 이 값도 '충분하다'는 과학적 보증이 아니다.
 *
 * 임의 임계값(70%/80%/90% 등)으로 비율의 정상/불량을 판정하지 않는다. 비율은 서술 통계로만 보고하고,
 * 기준이 확정되지 않은 항목은 UNVERIFIED / INSUFFICIENT_DATA_EVIDENCE로 남긴다.
 * 이 모듈은 승률·수익성·체결 가능성·유동성의 증거를 만들지 않는다.
 */

export type RatioAwareDataEvidence = 'COMPLETE' | 'INSUFFICIENT_DATA_EVIDENCE' | 'UNVERIFIED';
export type RatioAwareStatisticalSufficiency = 'REACHED' | 'INSUFFICIENT_SAMPLE';
export type RatioAwareVerdict = 'READY_FOR_REVIEW' | 'INSUFFICIENT_SAMPLE' | 'INSUFFICIENT_DATA_EVIDENCE' | 'UNVERIFIED';

/** 비율 값 하나에 대한 증거(원천 정규화 provenance에서 온다). */
export type RatioEvidenceEntry = Readonly<{
  ratio: number | null;
  unavailableReason?: string | null;
  denominatorSlots?: number | null;
  /** 29차 — 증거의 granularity/봉 간격(선택). 없으면 granularity 분리 집계에서 미분류로 남는다. */
  granularity?: string | null;
  barMs?: number | null;
}>;

export type RatioAwareSampleStatus = Readonly<{
  verdict: RatioAwareVerdict;
  dataEvidence: RatioAwareDataEvidence;
  statisticalSufficiency: RatioAwareStatisticalSufficiency;
  minimumSampleSize: number;
  /** 확정 Outcome 레코드 수(중복 포함). */
  outcomeRecords: number;
  /** signalId 기준 고유 확정 Outcome 수 — 통계적 충분성 판정에 쓰는 값. */
  independentOutcomes: number;
  /** 독립 표본으로 세지 않은 중복 레코드 수. */
  duplicateOutcomeRecords: number;
  ratioCoverage: Readonly<{
    uniqueSignals: number;
    withRatio: number;
    withoutEvidence: number;
    nullRatio: number;
    nullReasons: Readonly<Record<string, number>>;
  }>;
  /** 서술 통계 — 판정에 쓰지 않는다. 비율이 하나도 없으면 null. */
  ratioDistribution: Readonly<{ min: number; median: number; max: number; mean: number }> | null;
  /** 이 상태가 판정하지 않는 것들(임의 기준 금지의 명시). */
  notJudged: readonly string[];
  meaning: 'DESCRIPTIVE_ONLY_NO_THRESHOLD';
}>;

export const RATIO_AWARE_NOT_JUDGED = Object.freeze([
  'RATIO_THRESHOLD',
  'TRADABILITY',
  'FILL_PROBABILITY',
  'LIQUIDITY',
  'SLIPPAGE',
  'PROFITABILITY',
]);

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function distributionOf(values: readonly number[]): RatioAwareSampleStatus['ratioDistribution'] {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 0 ? (sorted[middle - 1]! + sorted[middle]!) / 2 : sorted[middle]!;
  return Object.freeze({
    min: round4(sorted[0]!),
    median: round4(median),
    max: round4(sorted[sorted.length - 1]!),
    mean: round4(values.reduce((sum, value) => sum + value, 0) / values.length),
  });
}

export function classifyRatioAwareSample(input: {
  outcomes: readonly Readonly<{ signalId: string }>[];
  evidenceBySignalId?: Readonly<Record<string, RatioEvidenceEntry | undefined>>;
  minimumSampleSize: number;
}): RatioAwareSampleStatus {
  const minimum = Math.max(1, Math.floor(input.minimumSampleSize || 1));
  const evidence = input.evidenceBySignalId ?? {};
  const uniqueSignals = [...new Set(input.outcomes.map((row) => row.signalId))];

  let withRatio = 0; let withoutEvidence = 0; let nullRatio = 0;
  const nullReasons: Record<string, number> = {};
  const ratios: number[] = [];
  for (const signalId of uniqueSignals) {
    const entry = evidence[signalId];
    if (!entry) { withoutEvidence += 1; continue; }
    if (entry.ratio == null) {
      nullRatio += 1;
      const reason = typeof entry.unavailableReason === 'string' && entry.unavailableReason.trim()
        ? entry.unavailableReason
        : 'UNKNOWN_REASON';
      nullReasons[reason] = (nullReasons[reason] ?? 0) + 1;
      continue;
    }
    withRatio += 1;
    ratios.push(entry.ratio);
  }

  // 근거 판정은 '값의 크기'가 아니라 '증거의 유무/완전성'만 본다.
  const dataEvidence: RatioAwareDataEvidence = uniqueSignals.length === 0 || withRatio === 0
    ? 'UNVERIFIED'
    : withoutEvidence > 0 || nullRatio > 0
      ? 'INSUFFICIENT_DATA_EVIDENCE'
      : 'COMPLETE';
  const statisticalSufficiency: RatioAwareStatisticalSufficiency =
    uniqueSignals.length >= minimum ? 'REACHED' : 'INSUFFICIENT_SAMPLE';
  const verdict: RatioAwareVerdict = dataEvidence === 'UNVERIFIED'
    ? 'UNVERIFIED'
    : dataEvidence === 'INSUFFICIENT_DATA_EVIDENCE'
      ? 'INSUFFICIENT_DATA_EVIDENCE'
      : statisticalSufficiency === 'INSUFFICIENT_SAMPLE'
        ? 'INSUFFICIENT_SAMPLE'
        : 'READY_FOR_REVIEW';

  return Object.freeze({
    verdict,
    dataEvidence,
    statisticalSufficiency,
    minimumSampleSize: minimum,
    outcomeRecords: input.outcomes.length,
    independentOutcomes: uniqueSignals.length,
    duplicateOutcomeRecords: Math.max(0, input.outcomes.length - uniqueSignals.length),
    ratioCoverage: Object.freeze({
      uniqueSignals: uniqueSignals.length,
      withRatio,
      withoutEvidence,
      nullRatio,
      nullReasons: Object.freeze(nullReasons),
    }),
    ratioDistribution: distributionOf(ratios),
    notJudged: RATIO_AWARE_NOT_JUDGED,
    meaning: 'DESCRIPTIVE_ONLY_NO_THRESHOLD',
  });
}
