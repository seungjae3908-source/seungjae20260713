import { authorizedFetch } from './auth-fetch.ts';

/** api-server `tauric-research-readonly-v1` 과 1:1. 필드를 늘릴 때는 여기와 계약 테스트를 함께 고친다. */
export const TAURIC_RESEARCH_SCHEMA = 'tauric-research-readonly-v1';

export interface TauricResearchSource {
  n: number | null;
  tool: string | null;
  label: string | null;
  source: string | null;
}

export interface TauricResearchRun {
  runAt: string | null;
  status: string;
  provider: string | null;
  model: string | null;
  question: string;
  answer: string | null;
  sources: TauricResearchSource[];
  toolCount: number;
  inputTokens: number | null;
  outputTokens: number | null;
  durationMs: number | null;
}

export interface TauricResearchReadback {
  schemaVersion: string;
  available: boolean;
  reason: string | null;
  checkedAt: string;
  totalRuns: number | null;
  skippedLines: number;
  runs: TauricResearchRun[];
  evidence: {
    isEvidence: false;
    label: string;
    note: string;
  };
  authority: {
    executionAuthority: 'NONE';
    orderAllowed: boolean;
    numericPerformanceAuthority: boolean;
    paidFallback: boolean;
    researchProposalOnly: boolean;
  };
}

export const TAURIC_REASON_COPY: Readonly<Record<string, string>> = {
  TAURIC_RUNS_NOT_FOUND: '아직 실행 기록이 없습니다.',
  TAURIC_RUNS_UNREADABLE: '실행 기록을 읽지 못했습니다.',
  TAURIC_RUNS_EMPTY: '실행 기록이 비어 있습니다.',
  TAURIC_READBACK_FAILED: '리서치 기록을 불러오지 못했습니다.',
};

export function tauricReasonCopy(reason: string | null | undefined): string {
  if (!reason) return '사유 미확인';
  return TAURIC_REASON_COPY[reason] ?? reason;
}

export async function fetchTauricResearch(signal?: AbortSignal): Promise<TauricResearchReadback> {
  const response = await authorizedFetch('/api/research/tauric/latest', { method: 'GET', signal });
  const body = await response.json().catch(() => null) as TauricResearchReadback | null;
  if (!response.ok || !body || body.schemaVersion !== TAURIC_RESEARCH_SCHEMA) {
    throw new Error(`TAURIC_RESEARCH_HTTP_${response.status}`);
  }
  return body;
}
