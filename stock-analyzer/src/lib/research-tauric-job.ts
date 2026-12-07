import { authorizedFetch } from './auth-fetch.ts';

/** api-server `tauric-agent-job-v1` 과 1:1. */
export const TAURIC_AGENT_JOB_SCHEMA = 'tauric-agent-job-v1';

export type TauricJobStep = { seq: number; at: string; kind: string; label: string };

export type TauricJobSource = {
  n?: number | null;
  tool?: string | null;
  label?: string | null;
  source?: string | null;
};

export type TauricAgentJob = {
  schemaVersion?: string;
  id: string;
  state: 'RUNNING' | 'COMPLETED' | 'FAILED' | 'BLOCKED';
  question: string;
  provider: string;
  steps: TauricJobStep[];
  answer: string | null;
  sources: TauricJobSource[];
  model: string | null;
  durationMs: number | null;
  reason: string | null;
  startedAt?: string;
  finishedAt?: string | null;
  authority: {
    executionAuthority: string;
    orderAllowed: boolean;
    numericPerformanceAuthority: boolean;
    paidFallback: boolean;
    researchProposalOnly: boolean;
  };
};

/** 실패 사유를 사용자 문장으로. 사유를 숨기지 않는다. */
export const TAURIC_JOB_REASON_COPY: Readonly<Record<string, string>> = {
  TAURIC_RESEARCH_BUSY: '다른 리서치가 진행 중입니다. 잠시 후 다시 시도해 주세요.',
  TAURIC_RESEARCH_ALREADY_RUNNING: '이미 질문이 진행 중입니다.',
  TAURIC_RATE_LIMITED: '질문이 너무 잦습니다. 잠시 후 다시 시도해 주세요.',
  TAURIC_QUESTION_REQUIRED: '질문을 입력해 주세요.',
  TAURIC_QUESTION_TOO_LONG: '질문은 500자 이내로 입력해 주세요.',
  TAURIC_RESEARCH_TIMEOUT: '시간이 초과됐습니다. 질문을 더 좁혀 보세요.',
  TAURIC_RUNNER_NO_RESULT: '엔진이 결과를 남기지 않았습니다.',
  TAURIC_EMPTY_ANSWER: '답변이 비어 있습니다.',
  TAURIC_PROVIDER_PROMPT_TOO_LARGE: '이 제공자의 무료 한도로는 엔진을 돌릴 수 없습니다.',
  TAURIC_DAILY_QUOTA_EXHAUSTED: '오늘 무료 호출 한도를 모두 썼습니다.',
  TAURIC_KEY_MISSING: '리서치 엔진 키가 설정되지 않았습니다.',
  TAURIC_NOT_BUILT: '리서치 엔진이 빌드되지 않았습니다.',
};

export function tauricJobReasonCopy(reason: string | null): string {
  if (!reason) return '사유 미확인';
  const base = reason.split(':')[0];
  return TAURIC_JOB_REASON_COPY[base] ?? base;
}

export async function askTauricQuestion(question: string, signal?: AbortSignal): Promise<TauricAgentJob> {
  const response = await authorizedFetch('/api/research/tauric/ask', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ question }),
    signal,
  });
  const body = await response.json().catch(() => null) as { ok?: boolean; code?: string; job?: TauricAgentJob } | null;
  if (!response.ok || !body?.ok || !body.job) {
    throw new Error(body?.code ?? `TAURIC_ASK_HTTP_${response.status}`);
  }
  return body.job;
}

export async function fetchTauricJob(jobId: string, signal?: AbortSignal): Promise<TauricAgentJob | null> {
  const response = await authorizedFetch(`/api/research/tauric/job/${encodeURIComponent(jobId)}`, { method: 'GET', signal });
  const body = await response.json().catch(() => null) as { ok?: boolean; job?: TauricAgentJob } | null;
  if (!response.ok || !body?.ok || !body.job) return null;
  return body.job;
}

/** 단계 종류 → 점 색. */
export function stepTone(kind: string): string {
  if (kind === 'tool-failed') return 'bg-amber-500';
  if (kind === 'answered' || kind === 'agent-done') return 'bg-emerald-500';
  if (kind === 'notice') return 'bg-muted-foreground';
  return 'bg-primary';
}
