import {
  costTableMarketFor,
  loadCostModelState,
} from './cost-model-approval.service';
import {
  FORWARD_OBSERVATION_MINIMUM_SAMPLE_SIZE,
  forwardCalibrationIdentityKey,
  type ForwardObservationIdentity,
  type ForwardRecommendationObservation,
} from './forward-recommendation-observer.service';

/**
 * [2026-12-24 대표 승인] 관찰→발송 승격/강등 판정.
 *
 * 대표 결정: "보내는 조건은 좁게, 기록하는 조건은 넓게".
 * - 입장(관찰 기록)은 데이터 무결성만 본다(등급·모양 조건 없음).
 * - 발송 승격은 실제 정산 기록이 결정한다. 사람이 손으로 정한 모양 조건 값이 아니라
 *   비용을 뺀 정산 결과가 기준이다.
 * - 시장·시간봉·보유기간·방향(전략 파라미터)이 다른 표본은 섞지 않는다.
 * - 승격된 전략이 최근 구간에서 비용 뺀 결과가 마이너스로 돌아서면 자동 강등한다.
 *
 * 여기서 무엇도 만들어내지 않는다. 정산된 관찰(outcome != null)만 센다.
 * 비용은 사람 승인 비용표(costs.json, 승인로그 sha256 일치)의 roundTripBps 만 쓴다.
 * 비용표를 읽을 수 없으면 순수익을 계산하지 않고 OBSERVE_ONLY 로 남긴다.
 */
export const FORWARD_ADMISSION_POLICY_SCHEMA_VERSION = 'forward-observation-admission-policy-v1' as const;
export const FORWARD_ADMISSION_RECENT_WINDOW = 10 as const;
export const FORWARD_ADMISSION_POLICY_BASIS = 'OPERATOR_APPROVED_2026-12-24_RECORD_DRIVEN_ADMISSION' as const;

export type ForwardAdmissionStatus =
  | 'INSUFFICIENT_SAMPLE'
  | 'OBSERVE_ONLY'
  | 'PROMOTED'
  | 'DEMOTED';

export type ForwardAdmissionPolicyEntry = Readonly<{
  identityKey: string;
  strategyId: string | null;
  strategyVersion: string | null;
  parameterHash: string | null;
  market: string | null;
  timeframe: string | null;
  horizon: number | null;
  direction: string | null;
  status: ForwardAdmissionStatus;
  reasons: readonly string[];
  sampleSize: number;
  recentSampleSize: number;
  counts: Readonly<{ tp: number; sl: number; expire: number; unclassified: number }>;
  costBps: number | null;
  costSource: 'APPROVED_COST_TABLE' | 'UNAVAILABLE';
  expectedGrossReturn: number | null;
  expectedNetReturn: number | null;
  recentNetReturn: number | null;
}>;

export type ForwardAdmissionPolicyArtifact = Readonly<{
  schemaVersion: typeof FORWARD_ADMISSION_POLICY_SCHEMA_VERSION;
  policyBasis: typeof FORWARD_ADMISSION_POLICY_BASIS;
  generatedAt: string;
  minimumSampleSize: number;
  recentWindow: number;
  costModel: Readonly<{
    labRoot: string | null;
    tableSha256: string | null;
    tableApproved: boolean;
    approvedAt: string | null;
    approvedBy: string | null;
    intent: string | null;
    note: string;
  }>;
  entries: readonly ForwardAdmissionPolicyEntry[];
  executionAuthority: 'NONE';
  financialMutationAllowed: false;
  liveOrderAllowed: false;
  privateTradingApiAllowed: false;
  profitabilityClaimAllowed: false;
}>;

const MARKET_TO_COST_TABLE: Readonly<Record<string, string>> = Object.freeze({
  KR_STOCK: 'kr-stock',
  US_STOCK: 'us-stock',
  CRYPTO_SPOT: 'crypto-spot',
  CRYPTO_FUTURES: 'crypto-futures',
});

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function mean(values: readonly number[]): number | null {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
}

function round(value: number | null, digits = 8): number | null {
  if (value == null || !Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function sign(direction: string): 1 | -1 {
  return direction === 'BUY' || direction === 'LONG' ? 1 : -1;
}

/** 관찰 시간봉 표기('60m'/'4H')를 비용표 키 매핑이 읽는 표기('1h'/'4H')로 맞춘다. */
function costTimeframeOf(timeframe: string | null | undefined): string | null {
  const text = String(timeframe ?? '').trim();
  if (!text) return null;
  const minutes = /^(\d+)m$/iu.exec(text);
  if (minutes) {
    const value = Number(minutes[1]);
    if (value === 60) return '1h';
    if (value % 60 === 0) return `${value / 60}h`;
    return text;
  }
  return text;
}

export type ForwardObservationOutcomeClass = 'tp' | 'sl' | 'expire' | 'unclassified';

export function classificationOf(row: ForwardRecommendationObservation): ForwardObservationOutcomeClass {
  const outcome = row.outcome;
  if (!outcome) return 'unclassified';
  if (outcome.target1Hit && !outcome.stopLossHit && outcome.outcome === 'WIN') return 'tp';
  if (outcome.stopLossHit && outcome.outcome === 'LOSS') return 'sl';
  if (!outcome.target1Hit && !outcome.stopLossHit && outcome.outcome === 'EXPIRED') return 'expire';
  return 'unclassified';
}

/** 관찰 1건의 청산 수익률(소수 비율, 비용 차감 전). */
export function grossReturnOf(row: ForwardRecommendationObservation): number | null {
  const outcome = row.outcome;
  if (!outcome) return null;
  const snapshot = row.snapshot;
  const klass = classificationOf(row);
  if (klass === 'tp' && finite(snapshot.target1) && snapshot.entryPrice > 0) {
    return ((snapshot.target1 - snapshot.entryPrice) / snapshot.entryPrice) * sign(snapshot.direction);
  }
  if (klass === 'sl' && finite(snapshot.stopLoss) && snapshot.entryPrice > 0) {
    return ((snapshot.stopLoss - snapshot.entryPrice) / snapshot.entryPrice) * sign(snapshot.direction);
  }
  if (klass === 'expire' && finite(outcome.returnPercent)) {
    return outcome.returnPercent / 100;
  }
  return null;
}

type CostTableResolution = Readonly<{
  tableSha256: string | null;
  tableApproved: boolean;
  approvedAt: string | null;
  approvedBy: string | null;
  intent: string | null;
  labRoot: string | null;
  costBpsFor(identity: Pick<ForwardObservationIdentity, 'market' | 'timeframe'>): number | null;
}>;

export function resolveApprovedCostTable(labRoot?: string): CostTableResolution {
  const state = loadCostModelState(labRoot ? { labRoot } : {});
  const table = state.table as
    | { intent?: unknown; markets?: Record<string, { roundTripBps?: unknown }> }
    | null;
  const recomputedSha = state.tableSha256
    ? state.tableSha256
    : null;
  const approval = recomputedSha
    ? state.approvals.find((row) => row.sha256 === recomputedSha) ?? null
    : null;
  const tableApproved = Boolean(table && approval);
  const intent = typeof table?.intent === 'string' ? table.intent.split('.')[0]!.trim() : null;
  return Object.freeze({
    tableSha256: recomputedSha,
    tableApproved,
    approvedAt: approval?.approvedAt ?? null,
    approvedBy: approval?.approvedBy ?? null,
    intent,
    labRoot: state.labRoot ?? null,
    costBpsFor(identity) {
      if (!tableApproved || !table?.markets) return null;
      const base = MARKET_TO_COST_TABLE[identity.market];
      if (!base) return null;
      const key = costTableMarketFor(base, costTimeframeOf(identity.timeframe));
      if (!key) return null;
      const bps = table.markets[key]?.roundTripBps;
      return finite(bps) && bps >= 0 ? bps : null;
    },
  });
}

/**
 * 정산 관찰을 전략 파라미터 단위로 묶어 승격/관찰/강등을 판정한다.
 * 반환 순서는 신원키 정렬로 고정한다(결정적 산출).
 */
export function evaluateForwardAdmissionPolicy(input: {
  observations: readonly ForwardRecommendationObservation[];
  asOf: string;
  costModel: CostTableResolution;
  minimumSampleSize?: number;
  recentWindow?: number;
}): ForwardAdmissionPolicyArtifact {
  const minimumSampleSize = input.minimumSampleSize ?? FORWARD_OBSERVATION_MINIMUM_SAMPLE_SIZE;
  const recentWindow = input.recentWindow ?? FORWARD_ADMISSION_RECENT_WINDOW;
  const groups = new Map<string, ForwardRecommendationObservation[]>();
  for (const observation of input.observations) {
    if (observation.status !== 'SETTLED' || observation.outcome == null) continue;
    const key = forwardCalibrationIdentityKey(observation.identity);
    const rows = groups.get(key);
    if (rows) rows.push(observation);
    else groups.set(key, [observation]);
  }

  const entries: ForwardAdmissionPolicyEntry[] = [];
  for (const key of [...groups.keys()].sort()) {
    const rows = [...groups.get(key)!].sort((left, right) => {
      const leftAt = Date.parse(left.settledAt ?? '');
      const rightAt = Date.parse(right.settledAt ?? '');
      if (Number.isFinite(leftAt) && Number.isFinite(rightAt) && leftAt !== rightAt) return leftAt - rightAt;
      return left.observationId.localeCompare(right.observationId);
    });
    const identity = rows[0]!.identity;
    const counts = { tp: 0, sl: 0, expire: 0, unclassified: 0 };
    for (const row of rows) counts[classificationOf(row)] += 1;

    const costBps = input.costModel.costBpsFor(identity);
    const costFraction = costBps == null ? null : costBps / 10_000;

    const netReturns: number[] = [];
    for (const row of rows) {
      const gross = grossReturnOf(row);
      if (gross == null) continue;
      if (costFraction == null) continue;
      netReturns.push(gross - costFraction);
    }
    const recentRows = rows.slice(-recentWindow);
    const recentNetReturns: number[] = [];
    for (const row of recentRows) {
      const gross = grossReturnOf(row);
      if (gross == null) continue;
      if (costFraction == null) continue;
      recentNetReturns.push(gross - costFraction);
    }

    const expectedGross = mean(rows.map(grossReturnOf).filter(finite));
    const expectedNet = netReturns.length === rows.length && rows.length > 0 ? mean(netReturns) : null;
    const recentNet = recentNetReturns.length === recentRows.length && recentRows.length > 0 ? mean(recentNetReturns) : null;

    const reasons: string[] = [];
    if (costBps == null) reasons.push('APPROVED_COST_TABLE_UNAVAILABLE');
    let status: ForwardAdmissionStatus;
    if (rows.length < minimumSampleSize) {
      status = 'INSUFFICIENT_SAMPLE';
      reasons.push('MINIMUM_SAMPLE_SIZE_NOT_REACHED');
    } else if (expectedNet == null) {
      status = 'OBSERVE_ONLY';
      if (costBps != null) reasons.push('NET_RETURN_UNCLASSIFIED_OUTCOMES');
    } else if (!(expectedNet > 0)) {
      status = 'OBSERVE_ONLY';
      reasons.push('NET_EXPECTED_RETURN_NOT_POSITIVE');
    } else if (recentRows.length < recentWindow || recentNet == null) {
      status = 'OBSERVE_ONLY';
      reasons.push('RECENT_SAMPLE_NOT_READY');
    } else if (!(recentNet > 0)) {
      status = 'DEMOTED';
      reasons.push('RECENT_NET_RETURN_NOT_POSITIVE');
    } else {
      status = 'PROMOTED';
    }

    entries.push(Object.freeze({
      identityKey: key,
      strategyId: identity.strategyId ?? null,
      strategyVersion: identity.strategyVersion ?? null,
      parameterHash: identity.parameterHash ?? null,
      market: identity.market ?? null,
      timeframe: identity.timeframe ?? null,
      horizon: identity.horizon ?? null,
      direction: identity.direction ?? null,
      status,
      reasons: Object.freeze(reasons),
      sampleSize: rows.length,
      recentSampleSize: recentRows.length,
      counts: Object.freeze(counts),
      costBps,
      costSource: costBps == null ? 'UNAVAILABLE' : 'APPROVED_COST_TABLE',
      expectedGrossReturn: round(expectedGross),
      expectedNetReturn: round(expectedNet),
      recentNetReturn: round(recentNet),
    }));
  }

  return Object.freeze({
    schemaVersion: FORWARD_ADMISSION_POLICY_SCHEMA_VERSION,
    policyBasis: FORWARD_ADMISSION_POLICY_BASIS,
    generatedAt: input.asOf,
    minimumSampleSize,
    recentWindow,
    costModel: Object.freeze({
      labRoot: input.costModel.labRoot,
      tableSha256: input.costModel.tableSha256,
      tableApproved: input.costModel.tableApproved,
      approvedAt: input.costModel.approvedAt,
      approvedBy: input.costModel.approvedBy,
      intent: input.costModel.intent,
      note: '비용은 승인로그 sha256 이 일치하는 비용표의 roundTripBps 만 사용한다. 승격 판정 규칙은 대표 승인(2026-12-24) 기록 기반 입장 정책이다.',
    }),
    entries: Object.freeze(entries),
    executionAuthority: 'NONE',
    financialMutationAllowed: false,
    liveOrderAllowed: false,
    privateTradingApiAllowed: false,
    profitabilityClaimAllowed: false,
  });
}

export function admissionStatusForKey(
  artifact: ForwardAdmissionPolicyArtifact | null | undefined,
  identity: ForwardObservationIdentity,
): ForwardAdmissionStatus | 'NO_POLICY' {
  if (!artifact) return 'NO_POLICY';
  const key = forwardCalibrationIdentityKey(identity);
  const entry = artifact.entries.find((row) => row.identityKey === key);
  return entry?.status ?? 'NO_POLICY';
}
