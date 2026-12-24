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
  if (!isObject(data.quantResearch)) return false;
  if (!isNullableString(data.quantResearch.coordinatorStatus) || !isNullableString(data.quantResearch.factoryStatus)) return false;
  if (!Array.isArray(data.roadmap)) return false;
  for (const step of data.roadmap) {
    if (!isObject(step) || typeof step.step !== 'string' || typeof step.state !== 'string') return false;
  }
  if (data.executionAuthority !== 'NONE' || data.profitabilityClaimAllowed !== false) return false;
  return true;
}
