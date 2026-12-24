/**
 * AI 데스크(연구실) 표시 계약 — api-server GET /api/research/ai-research/desk.
 * AI 연구소가 실제로 남긴 기록만 보여준다. 기록이 없으면 '아직 없음'으로 두고 지어내지 않는다.
 * 이 화면은 연구 현황이며 주문 권한·수익 보장이 아니다.
 */

export type AiDeskFreeProvider = {
  provider: string;
  lastRunAt: string | null;
  pausedUntil: string | null;
  pauseReason: string | null;
  consecutiveRateLimits: number | null;
};

export type AiDeskModelRow = {
  id: string;
  market: string;
  symbol: string;
  timeframe: string;
  direction: string;
  samples: number | null;
  folds: number | null;
  pooledAuc: number | null;
  pooledLiftTop10: number | null;
  verdict: string;
  createdAt: string | null;
};

export type AiDeskIndicatorLabRow = {
  ruleId: string;
  label: string;
  origin: string;
  lane: string;
  timeframe: string;
  side: string;
  n: number | null;
  symbols: number | null;
  tStat: number | null;
  meanNet: number | null;
  h1MeanNet: number | null;
  h2MeanNet: number | null;
};

export type AiDeskIndicatorModelRow = {
  lane: string;
  timeframe: string;
  trainSamples: number | null;
  validationSamples: number | null;
  trainAuc: number | null;
  validationAuc: number | null;
};

export type AiDeskIndicatorLab = {
  generatedAt: string | null;
  dataAsOf: string | null;
  stale: boolean;
  staleReason: string | null;
  rules: number | null;
  attempts: number | null;
  survivors: number | null;
  lanes: number | null;
  trainedModels: number | null;
  top: AiDeskIndicatorLabRow[];
  models: AiDeskIndicatorModelRow[];
  costTableApproved: boolean;
  costTableSha256Short: string | null;
  caveat: string | null;
};

export type AiDeskGroqProposal = {
  name: string;
  side: string;
  entryRule: string;
  whyItMightWork: string;
};

export type AiDeskGroqResearch = {
  status: string | null;
  reason: string | null;
  generatedAt: string | null;
  model: string | null;
  stale: boolean;
  proposals: AiDeskGroqProposal[];
};

export type AiResearchDesk = {
  ok: true;
  schemaVersion: string;
  generatedAt: string;
  disclaimer: string;
  freeAi: { providers: AiDeskFreeProvider[]; groqRecorded: boolean };
  youtube: {
    status: string | null;
    observedAt: string | null;
    provider: string | null;
    scanned: number | null;
    newVideos: number | null;
    zeroResultReason: string | null;
  } | null;
  machineLearning: {
    records: number;
    latestTrainedAt: string | null;
    shadowReady: number;
    insufficient: number;
    verdicts: Record<string, number>;
    recent: AiDeskModelRow[];
  };
  indicatorLab: AiDeskIndicatorLab | null;
  groqResearch: AiDeskGroqResearch | null;
  quantResearch: {
    coordinatorStatus: string | null;
    coordinatorObservedAt: string | null;
    factoryStatus: string | null;
    factoryFirstZero: string | null;
  };
  roadmap: Array<{ step: string; state: string }>;
  executionAuthority: 'NONE';
  profitabilityClaimAllowed: false;
};

export const AI_PROVIDER_LABEL: Readonly<Record<string, string>> = {
  gemini: '제미나이(무료)',
  groq: '그록(무료)',
};

export function providerLabel(provider: string): string {
  return AI_PROVIDER_LABEL[provider] ?? provider;
}

const LANE_SHORT_LABEL: Readonly<Record<string, string>> = {
  KR: '국내주식',
  US: '해외주식',
  SPOT: '코인 현물',
  FUTURES: '코인 선물',
};

export function laneShortLabel(lane: string): string {
  return LANE_SHORT_LABEL[lane] ?? lane;
}

export function labSideLabel(side: string): string {
  return side === 'SHORT' ? '매도(숏)' : '매수(롱)';
}

/** 지표 연구 결과를 초보자용 한 줄로. */
export function describeIndicatorLab(lab: AiDeskIndicatorLab | null): string {
  if (!lab) return '아직 지표 연구 기록이 없습니다.';
  if (lab.stale) return `지표 연구 기록이 오래됐습니다(마지막 ${lab.generatedAt ?? '확인 못 함'}).`;
  const base = `후보 지표 규칙 ${lab.rules ?? 0}개를 ${lab.lanes ?? 0}개 시장·시간봉에서 시험해 ${lab.survivors ?? 0}개가 기준을 통과했습니다`;
  if (lab.trainedModels && lab.trainedModels > 0) return `${base}. ${lab.trainedModels}개 구간에서 자체 모델 학습까지 마쳤습니다.`;
  return `${base}.`;
}

export function modelScoreLabel(auc: number | null): string {
  if (auc == null) return '점수 없음';
  const verdict = auc >= 0.55 ? '쓸 만함' : auc > 0.52 ? '약함' : '거의 못 가림';
  return `${auc.toFixed(3)} (${verdict})`;
}

export function groqStatusLabel(status: string | null): string {
  switch (status) {
    case 'COMPLETED': return '제안 받음';
    case 'PAUSED_BY_RATE_LIMIT': return '호출 한도로 잠시 멈춤';
    case 'FAILED': return '호출 실패';
    case 'NOT_CONFIGURED': return '키 없음';
    case 'MODEL_NOT_APPROVED_FREE': return '무료 승인 모델 아님';
    case 'SKIPPED_NOT_DUE': return '아직 차례 아님';
    case null: return '아직 없음';
    default: return status;
  }
}

/** 그록 지표 제안을 초보자용 한 줄로. 제안은 검증 전이라고 항상 밝힌다. */
export function describeGroqResearch(gr: AiDeskGroqResearch | null): string {
  if (!gr) return '그록 지표 제안 기록이 없습니다.';
  if (gr.stale) return `그록 지표 제안 기록이 오래됐습니다(마지막 ${gr.generatedAt ?? '확인 못 함'}).`;
  if (gr.status === 'COMPLETED') return `그록이 지표 아이디어 ${gr.proposals.length}개를 제안했습니다. 아직 검증 전이며, 지표 연구소가 따로 시험해야 쓸 수 있습니다.`;
  if (gr.status === 'PAUSED_BY_RATE_LIMIT') return '그록 무료 호출 한도에 걸려 잠시 멈췄습니다. 한도가 풀리면 스스로 다시 시작합니다(유료 대체 없음).';
  return `그록 지표 제안 상태: ${groqStatusLabel(gr.status)}${gr.reason ? ` (${gr.reason})` : ''}`;
}

export function youtubeStatusLabel(status: string | null): string {
  switch (status) {
    case 'COMPLETE': return '조사 완료';
    case 'FAILED': return '조사 실패';
    case 'RUNNING': return '조사 중';
    case null: return '아직 없음';
    default: return status;
  }
}

export function youtubeZeroReasonLabel(reason: string | null): string {
  if (!reason) return '';
  switch (reason) {
    case 'ALL_RESULTS_ALREADY_SEEN_OR_LOW_SCORE': return '검색된 영상이 모두 이미 본 영상이거나 점수가 낮았습니다.';
    default: return reason;
  }
}

export function verdictLabel(verdict: string): string {
  switch (verdict) {
    case 'SHADOW_READY': return '그림자 검증 통과';
    case 'INSUFFICIENT': return '표본 부족';
    case 'REJECTED': return '탈락';
    default: return verdict;
  }
}

export function roadmapStateLabel(state: string): string {
  switch (state) {
    case 'RUNNING': return '작동 중';
    case 'COMPLETE': return '완료';
    case 'PAUSED_BY_RATE_LIMIT': return '호출 한도로 잠시 멈춤';
    case 'NOT_OBSERVED': return '기록 없음';
    case 'NO_RECORD': return '기록 없음';
    default: return state;
  }
}

/** 자체 모델 학습 현황을 초보자용 한 줄로. */
export function describeMachineLearning(ml: AiResearchDesk['machineLearning']): string {
  if (ml.records === 0) return '아직 학습 기록이 없습니다.';
  return `학습 기록 ${ml.records}건 · 그림자 검증 통과 ${ml.shadowReady}건 · 표본 부족 ${ml.insufficient}건`;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
function isNullableString(value: unknown): boolean {
  return value === null || typeof value === 'string';
}
function isNullableNumber(value: unknown): boolean {
  return value === null || (typeof value === 'number' && Number.isFinite(value));
}

/** 응답 계약 검증 — 하나라도 어긋나면 화면에 표시하지 않는다. */
export function isValidAiResearchDesk(data: unknown): data is AiResearchDesk {
  if (!isObject(data) || data.ok !== true) return false;
  if (typeof data.schemaVersion !== 'string' || !data.schemaVersion.startsWith('ai-research-desk-')) return false;
  if (typeof data.generatedAt !== 'string' || typeof data.disclaimer !== 'string') return false;
  if (!isObject(data.freeAi) || !Array.isArray(data.freeAi.providers) || typeof data.freeAi.groqRecorded !== 'boolean') return false;
  for (const provider of data.freeAi.providers) {
    if (!isObject(provider) || typeof provider.provider !== 'string') return false;
    if (!isNullableString(provider.lastRunAt) || !isNullableString(provider.pausedUntil)) return false;
    if (!isNullableNumber(provider.consecutiveRateLimits)) return false;
  }
  if (data.youtube !== null) {
    if (!isObject(data.youtube)) return false;
    if (!isNullableString(data.youtube.status) || !isNullableString(data.youtube.provider)) return false;
    if (!isNullableNumber(data.youtube.scanned) || !isNullableNumber(data.youtube.newVideos)) return false;
  }
  if (!isObject(data.machineLearning)) return false;
  const ml = data.machineLearning;
  if (!isCount(ml.records) || !isCount(ml.shadowReady) || !isCount(ml.insufficient)) return false;
  if (!isNullableString(ml.latestTrainedAt) || !isObject(ml.verdicts) || !Array.isArray(ml.recent)) return false;
  for (const row of ml.recent) {
    if (!isObject(row) || typeof row.id !== 'string' || typeof row.verdict !== 'string') return false;
    if (!isNullableNumber(row.samples) || !isNullableNumber(row.pooledAuc)) return false;
  }
  if (data.indicatorLab !== null && data.indicatorLab !== undefined) {
    const lab = data.indicatorLab;
    if (!isObject(lab) || typeof lab.stale !== 'boolean') return false;
    if (!isNullableNumber(lab.rules) || !isNullableNumber(lab.attempts) || !isNullableNumber(lab.survivors)) return false;
    if (!Array.isArray(lab.top) || !Array.isArray(lab.models)) return false;
    for (const row of lab.top) {
      if (!isObject(row) || typeof row.ruleId !== 'string' || typeof row.lane !== 'string') return false;
      if (!isNullableNumber(row.tStat) || !isNullableNumber(row.meanNet)) return false;
    }
    for (const model of lab.models) {
      if (!isObject(model) || typeof model.lane !== 'string') return false;
      if (!isNullableNumber(model.validationAuc)) return false;
    }
  }
  if (data.groqResearch !== null && data.groqResearch !== undefined) {
    const gr = data.groqResearch;
    if (!isObject(gr) || typeof gr.stale !== 'boolean') return false;
    if (!isNullableString(gr.status) || !isNullableString(gr.generatedAt) || !isNullableString(gr.model)) return false;
    if (!Array.isArray(gr.proposals)) return false;
    for (const proposal of gr.proposals) {
      if (!isObject(proposal) || typeof proposal.name !== 'string' || typeof proposal.entryRule !== 'string') return false;
    }
  }
  if (!isObject(data.quantResearch)) return false;
  if (!isNullableString(data.quantResearch.coordinatorStatus) || !isNullableString(data.quantResearch.factoryStatus)) return false;
  if (!Array.isArray(data.roadmap)) return false;
  for (const step of data.roadmap) {
    if (!isObject(step) || typeof step.step !== 'string' || typeof step.state !== 'string') return false;
  }
  if (data.executionAuthority !== 'NONE' || data.profitabilityClaimAllowed !== false) return false;
  return true;
}
