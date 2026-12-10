/**
 * TAURIC-RESEARCH-READONLY-V1
 *
 * `tools/tauric-agent` 가 남긴 실행 기록(`data/tauric-agent/runs.jsonl`)을
 * **읽기 전용으로만** 정규화해 화면에 넘긴다.
 *
 * 규칙:
 *  1) 외부 리서치는 증거가 아니다. `isEvidence:false` 를 항상 함께 보낸다.
 *     (costs.json sha256 · PIT 분봉 커버리지 · paper forward 와 결속되지 않는다.)
 *  2) 없으면 0 이 아니라 `available:false` + `reason`.
 *  3) HTTP 로 경로를 받지 않는다. 서버가 아는 고정 후보만 읽는다.
 *  4) 키/경로/자격증명처럼 보이는 문자열은 내보내지 않는다.
 *  5) 권한(authority)은 기록에 무엇이 있든 항상 우리 상수로 덮어쓴다.
 */
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

export const TAURIC_RESEARCH_READONLY_VERSION = 'tauric-research-readonly-v1';

export const TAURIC_RESEARCH_MAX_RUNS = 5;
const MAX_QUESTION_CHARS = 300;
const MAX_ANSWER_CHARS = 4_000;
const MAX_LABEL_CHARS = 160;
const MAX_SOURCES = 12;

export type TauricResearchSource = {
  n: number | null;
  tool: string | null;
  label: string | null;
  source: string | null;
};

export type TauricResearchRun = {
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
};

export type TauricResearchReadback = {
  schemaVersion: typeof TAURIC_RESEARCH_READONLY_VERSION;
  available: boolean;
  reason: string | null;
  checkedAt: string;
  totalRuns: number | null;
  skippedLines: number;
  runs: TauricResearchRun[];
  evidence: {
    isEvidence: false;
    label: 'EXTERNAL_RESEARCH_NOT_EVIDENCE';
    note: string;
  };
  authority: {
    executionAuthority: 'NONE';
    orderAllowed: false;
    numericPerformanceAuthority: false;
    paidFallback: false;
    researchProposalOnly: true;
  };
};

export const TAURIC_RESEARCH_AUTHORITY = Object.freeze({
  executionAuthority: 'NONE' as const,
  orderAllowed: false as const,
  numericPerformanceAuthority: false as const,
  paidFallback: false as const,
  researchProposalOnly: true as const,
});

const EVIDENCE = Object.freeze({
  isEvidence: false as const,
  label: 'EXTERNAL_RESEARCH_NOT_EVIDENCE' as const,
  note: '외부 리서치 엔진의 의견입니다. 비용표·원장·paper forward 증거와 결속되지 않았습니다.',
});

/**
 * 자격증명/경로로 보이는 문자열은 화면에 내보내지 않는다.
 * (엔진 stderr 에는 env 파일 경로나 키 조각이 섞일 수 있다.)
 */
const SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/gu,
  /\b(?:ghp|github_pat|sk_live|sk_test|sk-proj|sk-ant|xai-)[A-Za-z0-9_-]{6,}/gu,
  /(?:api[_-]?key|token|secret|password)\s*[:=]\s*\S+/giu,
  /(?:^|[\s"'(])(?:\/(?:var|home|root|etc|opt|srv|users|tmp)\/)[^\s"'()]*/giu,
  /[A-Za-z]:\\[^\s"']*/gu,
];

export function redactTauricText(value: unknown, maxChars: number): string | null {
  if (typeof value !== 'string') return null;
  let text = value;
  for (const pattern of SECRET_PATTERNS) text = text.replace(pattern, '[redacted]');
  const trimmed = text.trim();
  if (!trimmed) return null;
  return trimmed.length > maxChars ? `${trimmed.slice(0, maxChars)}…` : trimmed;
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function stringOrNull(value: unknown, maxChars = MAX_LABEL_CHARS): string | null {
  return redactTauricText(value, maxChars);
}

function normalizeSources(value: unknown): TauricResearchSource[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, MAX_SOURCES).flatMap((entry) => {
    if (!entry || typeof entry !== 'object') return [];
    const row = entry as Record<string, unknown>;
    return [{
      n: finiteOrNull(row.n),
      tool: stringOrNull(row.tool),
      label: stringOrNull(row.label),
      source: stringOrNull(row.source),
    }];
  });
}

/** runs.jsonl 의 한 줄을 화이트리스트 필드로만 정규화한다. artifact 경로·stderr 등은 버린다. */
export function normalizeTauricRun(entry: unknown): TauricResearchRun | null {
  if (!entry || typeof entry !== 'object') return null;
  const row = entry as Record<string, unknown>;
  const question = redactTauricText(row.question, MAX_QUESTION_CHARS);
  if (!question) return null;
  const engine = row.engine && typeof row.engine === 'object' ? row.engine as Record<string, unknown> : {};
  const usage = row.usage && typeof row.usage === 'object' ? row.usage as Record<string, unknown> : {};
  return {
    runAt: stringOrNull(row.checkedAt, 40),
    status: stringOrNull(row.status, 40) ?? 'UNKNOWN',
    provider: stringOrNull(engine.providerLabel, 40),
    model: stringOrNull(engine.model, 120),
    question,
    answer: redactTauricText(row.answer, MAX_ANSWER_CHARS),
    sources: normalizeSources(row.sources),
    toolCount: Array.isArray(row.tools) ? row.tools.length : 0,
    inputTokens: finiteOrNull(usage.inputTokens),
    outputTokens: finiteOrNull(usage.outputTokens),
    durationMs: finiteOrNull(row.engineElapsedMs) ?? finiteOrNull(row.durationMs),
  };
}

/** 서버가 아는 고정 후보만 본다. HTTP 로 경로를 받지 않는다. */
export function resolveTauricRunsPath(cwd = process.cwd()): string | null {
  const candidates = [
    resolve(cwd, 'data', 'tauric-agent', 'runs.jsonl'),
    resolve(cwd, '..', 'data', 'tauric-agent', 'runs.jsonl'),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

function unavailable(reason: string, checkedAt: string, extra: Partial<TauricResearchReadback> = {}): TauricResearchReadback {
  return {
    schemaVersion: TAURIC_RESEARCH_READONLY_VERSION,
    available: false,
    reason,
    checkedAt,
    totalRuns: null,
    skippedLines: 0,
    runs: [],
    evidence: EVIDENCE,
    authority: TAURIC_RESEARCH_AUTHORITY,
    ...extra,
  };
}

export async function readTauricResearch({
  runsPath = null,
  limit = TAURIC_RESEARCH_MAX_RUNS,
  now = new Date(),
  cwd = process.cwd(),
}: { runsPath?: string | null; limit?: number; now?: Date; cwd?: string } = {}): Promise<TauricResearchReadback> {
  const checkedAt = now.toISOString();
  const path = runsPath ?? resolveTauricRunsPath(cwd);
  if (!path) return unavailable('TAURIC_RUNS_NOT_FOUND', checkedAt);

  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch {
    // 읽기 실패는 "0건" 이 아니라 미확인이다. 경로는 응답에 넣지 않는다.
    return unavailable('TAURIC_RUNS_UNREADABLE', checkedAt);
  }

  const lines = text.split('\n').filter((line) => line.trim());
  const runs: TauricResearchRun[] = [];
  let skippedLines = 0;
  for (const line of lines) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      skippedLines += 1;
      continue;
    }
    const run = normalizeTauricRun(parsed);
    if (!run) {
      skippedLines += 1;
      continue;
    }
    runs.push(run);
  }

  if (runs.length === 0) {
    return unavailable('TAURIC_RUNS_EMPTY', checkedAt, { totalRuns: 0, skippedLines });
  }

  // 최신이 먼저. 기록은 append 라 뒤쪽이 최신이다.
  const newestFirst = [...runs].reverse().slice(0, Math.max(1, Math.min(limit, TAURIC_RESEARCH_MAX_RUNS)));
  return {
    schemaVersion: TAURIC_RESEARCH_READONLY_VERSION,
    available: true,
    reason: null,
    checkedAt,
    totalRuns: runs.length,
    skippedLines,
    runs: newestFirst,
    evidence: EVIDENCE,
    authority: TAURIC_RESEARCH_AUTHORITY,
  };
}
