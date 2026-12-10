/**
 * P3-SIGNAL-EVAL-GRANULARITY-ISOLATION (29차)
 *
 * 5m·15m·1h처럼 봉 간격(granularity)이 다른 표본을 **한 덩어리로 합치지 않는다**.
 *
 * 규칙
 *  1) 그룹 키는 granularity 라벨이며, 각 그룹은 자기 barMs·슬롯 분모·비율·표본 수만 갖는다.
 *     그룹을 가로지르는 '전체 비율(combined ratio)'은 만들지 않는다(combinedRatio = null + 사유).
 *  2) 같은 signalId가 여러 granularity에 나타나면 독립 표본으로 **중복 계수하지 않는다**.
 *     각 그룹은 overlapSignals로 표시하고, 전역 독립 수는 signalId 고유값이다.
 *  3) granularity 라벨이 없거나 표에 없는 값이면 그룹을 추측해 만들지 않고 unassigned로 남긴다(UNVERIFIED).
 *  4) 증거 barMs가 표준 barMs와 다르면 barMsMismatch로 세고 그 그룹의 데이터 근거를 INSUFFICIENT로 낮춘다
 *     (라벨과 실제 봉 간격이 어긋난 표본을 정상 표본으로 세지 않는다).
 *  5) 비율 크기로 정상/불량을 판정하지 않는다. 서술 통계만 제공한다.
 *
 * 이 모듈은 승률·수익성·체결 가능성·유동성의 증거를 만들지 않는다.
 */

export type GranularityDataEvidence = 'COMPLETE' | 'INSUFFICIENT_DATA_EVIDENCE' | 'UNVERIFIED';
export type GranularityStatisticalSufficiency = 'REACHED' | 'INSUFFICIENT_SAMPLE';
export type GranularityGroupVerdict = 'READY_FOR_REVIEW' | 'INSUFFICIENT_SAMPLE' | 'INSUFFICIENT_DATA_EVIDENCE' | 'UNVERIFIED';
export type GranularitySampleIndependence = 'INDEPENDENT' | 'CROSS_GRANULARITY_AMBIGUOUS';

/** 지원하는 봉 간격. 라벨을 모르면 값을 추측하지 않는다. */
export const GRANULARITY_BAR_MS: Readonly<Record<string, number>> = Object.freeze({
  '1m': 60_000,
  '3m': 180_000,
  '5m': 300_000,
  '15m': 900_000,
  '30m': 1_800_000,
  '1h': 3_600_000,
  '2h': 7_200_000,
  '4h': 14_400_000,
  '6h': 21_600_000,
  '12h': 43_200_000,
  '1d': 86_400_000,
});

export function granularityBarMsOf(label: unknown): number | null {
  if (typeof label !== 'string') return null;
  const key = label.trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(GRANULARITY_BAR_MS, key) ? GRANULARITY_BAR_MS[key]! : null;
}

export type GranularityEvidenceEntry = Readonly<{
  granularity?: string | null;
  barMs?: number | null;
  ratio?: number | null;
  denominatorSlots?: number | null;
  unavailableReason?: string | null;
}>;

export type GranularityOutcomeRow = Readonly<{
  signalId: string;
  granularity?: string | null;
  barMs?: number | null;
  ratio?: number | null;
  denominatorSlots?: number | null;
  unavailableReason?: string | null;
}>;

export type GranularityRatioSummary = Readonly<{
  uniqueSignals: number;
  withRatio: number;
  nullRatio: number;
  withoutEvidence: number;
  nullReasons: Readonly<Record<string, number>>;
  /** 분모를 아는 신호만 더한다. 하나라도 모르면 null(0으로 대체하지 않는다). */
  denominatorSlotsTotal: number | null;
  denominatorSlotsKnown: number;
}>;

export type GranularityGroup = Readonly<{
  granularity: string;
  barMs: number;
  outcomeRecords: number;
  independentOutcomes: number;
  duplicateOutcomeRecords: number;
  overlapSignals: number;
  barMsMismatches: number;
  conflictingEvidenceSignals: number;
  ratio: GranularityRatioSummary;
  ratioDistribution: Readonly<{ min: number; median: number; max: number; mean: number }> | null;
  sampleIndependence: GranularitySampleIndependence;
  dataEvidence: GranularityDataEvidence;
  statisticalSufficiency: GranularityStatisticalSufficiency;
  verdict: GranularityGroupVerdict;
  meaning: 'GRANULARITY_GROUP_DESCRIPTIVE_ONLY';
}>;

export type GranularityIsolationStatus = Readonly<{
  groups: readonly GranularityGroup[];
  unassigned: Readonly<{
    outcomeRecords: number;
    independentOutcomes: number;
    overlapSignals: number;
    reason: 'GRANULARITY_UNKNOWN_OR_MISSING';
    verdict: 'UNVERIFIED';
  }>;
  totals: Readonly<{
    outcomeRecords: number;
    independentOutcomes: number;
    duplicateOutcomeRecords: number;
    groups: number;
  }>;
  crossGranularityDuplicateSignals: number;
  crossGranularityDuplicateRecords: number;
  /** 그룹 독립 수 합 + 미분류 − 교차 중복 = 전역 독립 수 (항등식). */
  identity: Readonly<{
    groupIndependentSum: number;
    crossGranularityDuplicateSignals: number;
    unassignedOverlapSignals: number;
    independentOutcomes: number;
    holds: boolean;
  }>;
  /** 혼합 집계 금지의 명시 — 그룹을 합친 단일 비율은 만들지 않는다. */
  combinedRatio: null;
  combinedRatioReason: 'MIXED_GRANULARITY_AGGREGATION_NOT_ALLOWED';
  minimumSampleSize: number;
  notJudged: readonly string[];
  meaning: 'GRANULARITY_ISOLATED_DESCRIPTIVE_ONLY';
}>;

export const GRANULARITY_NOT_JUDGED = Object.freeze([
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

function distributionOf(values: readonly number[]): GranularityGroup['ratioDistribution'] {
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

type ResolvedEvidence = Readonly<{ ratio: number | null; denominatorSlots: number | null; reason: string | null; barMs: number | null; present: boolean }>;

function evidenceOf(row: GranularityOutcomeRow, fallback: GranularityEvidenceEntry | undefined): ResolvedEvidence {
  const merged = {
    ratio: row.ratio !== undefined ? row.ratio : fallback?.ratio,
    denominatorSlots: row.denominatorSlots !== undefined ? row.denominatorSlots : fallback?.denominatorSlots,
    unavailableReason: row.unavailableReason !== undefined ? row.unavailableReason : fallback?.unavailableReason,
    barMs: row.barMs !== undefined ? row.barMs : fallback?.barMs,
  };
  const present = merged.ratio !== undefined || merged.denominatorSlots !== undefined || merged.unavailableReason !== undefined;
  const ratio = typeof merged.ratio === 'number' && Number.isFinite(merged.ratio) ? merged.ratio : null;
  const denominatorSlots = typeof merged.denominatorSlots === 'number' && Number.isFinite(merged.denominatorSlots)
    ? merged.denominatorSlots
    : null;
  const reason = typeof merged.unavailableReason === 'string' && merged.unavailableReason.trim()
    ? merged.unavailableReason
    : null;
  const barMs = typeof merged.barMs === 'number' && Number.isFinite(merged.barMs) ? merged.barMs : null;
  return Object.freeze({ ratio, denominatorSlots, reason, barMs, present });
}

/**
 * granularity별로 표본·근거를 분리 집계한다. 그룹을 합친 비율/표본 수는 만들지 않는다.
 */
export function classifyGranularityIsolatedSample(input: {
  outcomes: readonly GranularityOutcomeRow[];
  evidenceBySignalId?: Readonly<Record<string, GranularityEvidenceEntry | undefined>>;
  minimumSampleSize?: number;
}): GranularityIsolationStatus {
  const minimum = Math.max(1, Math.floor(input.minimumSampleSize ?? 1));
  const evidence = input.evidenceBySignalId ?? {};

  type Bucket = {
    granularity: string;
    records: number;
    signals: Map<string, { records: number; evidence: ResolvedEvidence | null; evidenceConflict: boolean; barMsMismatch: boolean }>;
  };
  const buckets = new Map<string, Bucket>();
  const unassignedSignals = new Map<string, number>();
  let unassignedRecords = 0;
  let recordsTotal = 0;

  for (const row of input.outcomes) {
    const signalId = String(row.signalId);
    recordsTotal += 1;
    const label = typeof row.granularity === 'string' && row.granularity.trim()
      ? row.granularity
      : typeof evidence[signalId]?.granularity === 'string' && evidence[signalId]!.granularity!.trim()
        ? evidence[signalId]!.granularity!
        : null;
    const canonical = label ? label.trim().toLowerCase() : null;
    const barMs = granularityBarMsOf(canonical);
    if (!canonical || barMs == null) {
      // 라벨을 모르면 그룹을 만들지 않는다(추측 금지).
      unassignedRecords += 1;
      unassignedSignals.set(signalId, (unassignedSignals.get(signalId) ?? 0) + 1);
      continue;
    }
    let bucket = buckets.get(canonical);
    if (!bucket) bucket = { granularity: canonical, records: 0, signals: new Map() };
    buckets.set(canonical, bucket);
    bucket.records += 1;
    const resolved = evidenceOf(row, evidence[signalId]);
    const existing = bucket.signals.get(signalId);
    const barMsMismatch = resolved.barMs != null && resolved.barMs !== barMs;
    if (!existing) {
      bucket.signals.set(signalId, { records: 1, evidence: resolved.present ? resolved : null, evidenceConflict: false, barMsMismatch });
      continue;
    }
    existing.records += 1;
    existing.barMsMismatch = existing.barMsMismatch || barMsMismatch;
    if (resolved.present) {
      if (!existing.evidence) existing.evidence = resolved;
      else if (existing.evidence.ratio !== resolved.ratio
        || existing.evidence.denominatorSlots !== resolved.denominatorSlots
        || existing.evidence.reason !== resolved.reason) {
        // 같은 granularity인데 근거가 엇갈리면 하나를 골라 덮지 않고 충돌로 남긴다.
        existing.evidenceConflict = true;
      }
    }
  }

  const signalGroups = new Map<string, Set<string>>();
  for (const [granularity, bucket] of buckets) {
    for (const signalId of bucket.signals.keys()) {
      const set = signalGroups.get(signalId) ?? new Set<string>();
      set.add(granularity);
      signalGroups.set(signalId, set);
    }
  }
  const crossDuplicateSignals = [...signalGroups.values()].filter((set) => set.size > 1).length;
  let crossDuplicateRecords = 0;
  for (const [signalId, set] of signalGroups) {
    if (set.size <= 1) continue;
    for (const granularity of set) crossDuplicateRecords += buckets.get(granularity)!.signals.get(signalId)!.records;
  }

  const groups: GranularityGroup[] = [];
  let groupIndependentSum = 0;
  for (const [granularity, bucket] of [...buckets.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const barMs = GRANULARITY_BAR_MS[granularity]!;
    const signals = [...bucket.signals.entries()];
    groupIndependentSum += signals.length;
    const overlapSignals = signals.filter(([signalId]) => (signalGroups.get(signalId)?.size ?? 0) > 1).length;
    const barMsMismatches = signals.filter(([, value]) => value.barMsMismatch).length;
    const conflictingEvidenceSignals = signals.filter(([, value]) => value.evidenceConflict).length;

    const nullReasons: Record<string, number> = {};
    const ratios: number[] = [];
    let withRatio = 0; let nullRatio = 0; let withoutEvidence = 0;
    let denominatorSum = 0; let denominatorKnown = 0; let denominatorUnknown = false;
    for (const [, value] of signals) {
      const entry = value.evidence;
      if (!entry) { withoutEvidence += 1; continue; }
      if (entry.ratio == null) {
        nullRatio += 1;
        const reason = entry.reason ?? 'UNKNOWN_REASON';
        nullReasons[reason] = (nullReasons[reason] ?? 0) + 1;
      } else {
        withRatio += 1;
        ratios.push(entry.ratio);
      }
      if (entry.denominatorSlots == null) denominatorUnknown = true;
      else { denominatorSum += entry.denominatorSlots; denominatorKnown += 1; }
    }

    const dataEvidence: GranularityDataEvidence = signals.length === 0 || withRatio === 0
      ? 'UNVERIFIED'
      : withoutEvidence > 0 || nullRatio > 0 || barMsMismatches > 0 || conflictingEvidenceSignals > 0
        ? 'INSUFFICIENT_DATA_EVIDENCE'
        : 'COMPLETE';
    const statisticalSufficiency: GranularityStatisticalSufficiency = signals.length >= minimum ? 'REACHED' : 'INSUFFICIENT_SAMPLE';
    const sampleIndependence: GranularitySampleIndependence = overlapSignals > 0 ? 'CROSS_GRANULARITY_AMBIGUOUS' : 'INDEPENDENT';
    const verdict: GranularityGroupVerdict = dataEvidence === 'UNVERIFIED'
      ? 'UNVERIFIED'
      : dataEvidence === 'INSUFFICIENT_DATA_EVIDENCE'
        ? 'INSUFFICIENT_DATA_EVIDENCE'
        : statisticalSufficiency === 'INSUFFICIENT_SAMPLE'
          ? 'INSUFFICIENT_SAMPLE'
          : sampleIndependence === 'CROSS_GRANULARITY_AMBIGUOUS'
            ? 'INSUFFICIENT_DATA_EVIDENCE'
            : 'READY_FOR_REVIEW';

    groups.push(Object.freeze({
      granularity,
      barMs,
      outcomeRecords: bucket.records,
      independentOutcomes: signals.length,
      duplicateOutcomeRecords: Math.max(0, bucket.records - signals.length),
      overlapSignals,
      barMsMismatches,
      conflictingEvidenceSignals,
      ratio: Object.freeze({
        uniqueSignals: signals.length,
        withRatio,
        nullRatio,
        withoutEvidence,
        nullReasons: Object.freeze(nullReasons),
        denominatorSlotsTotal: denominatorKnown === 0 || denominatorUnknown ? null : denominatorSum,
        denominatorSlotsKnown: denominatorKnown,
      }),
      ratioDistribution: distributionOf(ratios),
      sampleIndependence,
      dataEvidence,
      statisticalSufficiency,
      verdict,
      meaning: 'GRANULARITY_GROUP_DESCRIPTIVE_ONLY' as const,
    }));
  }

  const unassignedIndependent = unassignedSignals.size;
  const unassignedOverlapSignals = [...unassignedSignals.keys()].filter((signalId) => (signalGroups.get(signalId)?.size ?? 0) > 0).length;
  const allSignalIds = new Set<string>([...signalGroups.keys(), ...unassignedSignals.keys()]);
  const independentOutcomes = allSignalIds.size;
  const expected = groupIndependentSum + unassignedIndependent - crossDuplicateSignals - unassignedOverlapSignals;

  return Object.freeze({
    groups: Object.freeze(groups),
    unassigned: Object.freeze({
      outcomeRecords: unassignedRecords,
      independentOutcomes: unassignedIndependent,
      overlapSignals: unassignedOverlapSignals,
      reason: 'GRANULARITY_UNKNOWN_OR_MISSING' as const,
      verdict: 'UNVERIFIED' as const,
    }),
    totals: Object.freeze({
      outcomeRecords: recordsTotal,
      independentOutcomes,
      duplicateOutcomeRecords: Math.max(0, recordsTotal - independentOutcomes),
      groups: groups.length,
    }),
    crossGranularityDuplicateSignals: crossDuplicateSignals,
    crossGranularityDuplicateRecords: crossDuplicateRecords,
    identity: Object.freeze({
      groupIndependentSum,
      crossGranularityDuplicateSignals: crossDuplicateSignals,
      unassignedOverlapSignals,
      independentOutcomes,
      holds: expected === independentOutcomes,
    }),
    combinedRatio: null,
    combinedRatioReason: 'MIXED_GRANULARITY_AGGREGATION_NOT_ALLOWED' as const,
    minimumSampleSize: minimum,
    notJudged: GRANULARITY_NOT_JUDGED,
    meaning: 'GRANULARITY_ISOLATED_DESCRIPTIVE_ONLY' as const,
  });
}

/** 원천 provenance(신호별 granularity + tradableBarRatio)에서 granularity 분리 집계를 만든다. */
export function granularityIsolationFromProvenance(
  provenance: readonly Readonly<{
    signalId: string;
    granularity: string;
    tradableBarRatio?: Readonly<{ ratio: number | null; denominatorSlots: number | null; unavailableReason: string | null }> | null;
  }>[],
  options: { minimumSampleSize?: number } = {},
): GranularityIsolationStatus {
  return classifyGranularityIsolatedSample({
    outcomes: provenance.map((row) => ({
      signalId: row.signalId,
      granularity: row.granularity,
      ...(row.tradableBarRatio
        ? {
          ratio: row.tradableBarRatio.ratio,
          denominatorSlots: row.tradableBarRatio.denominatorSlots,
          unavailableReason: row.tradableBarRatio.unavailableReason,
        }
        : {}),
    })),
    minimumSampleSize: options.minimumSampleSize,
  });
}
