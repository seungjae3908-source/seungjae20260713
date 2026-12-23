/**
 * TAURIC-AGENT-JOB-V1
 *
 * 브라우저에서 질문을 받아 `tools/tauric-agent/run.mjs --stream` 을 자식 프로세스로 띄우고,
 * 엔진이 흘려보내는 이벤트를 "에이전트가 일하는 과정" 으로 바꿔 준다.
 *
 * 설계 원칙:
 *  - LLM·주문 권한 없음. `authority` 는 항상 NONE.
 *  - 실행은 우리 서버가 아니라 격리된 실행기에서만. 이 서비스는 스폰과 관찰만 한다.
 *  - 실패는 0건/빈 답변이 아니라 state='FAILED' + reason.
 *  - 동시 실행 상한(전역/사용자별)으로 무료 쿼터를 한 번에 태우지 않는다.
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';

export const TAURIC_AGENT_JOB_VERSION = 'tauric-agent-job-v1';

export type TauricJobState = 'RUNNING' | 'COMPLETED' | 'FAILED' | 'BLOCKED';

export type TauricJobStep = {
  seq: number;
  at: string;
  kind: string;
  label: string;
};

export type TauricAgentJob = {
  schemaVersion: typeof TAURIC_AGENT_JOB_VERSION;
  id: string;
  userId: string;
  state: TauricJobState;
  question: string;
  provider: string;
  steps: TauricJobStep[];
  answer: string | null;
  sources: unknown[];
  model: string | null;
  durationMs: number | null;
  reason: string | null;
  startedAt: string;
  finishedAt: string | null;
  authority: {
    executionAuthority: 'NONE';
    orderAllowed: false;
    numericPerformanceAuthority: false;
    paidFallback: false;
    researchProposalOnly: true;
  };
};

export const TAURIC_AGENT_JOB_AUTHORITY = Object.freeze({
  executionAuthority: 'NONE' as const,
  orderAllowed: false as const,
  numericPerformanceAuthority: false as const,
  paidFallback: false as const,
  researchProposalOnly: true as const,
});

const MAX_STEPS = 60;
const MAX_QUESTION_CHARS = 500;

/** 엔진 이벤트 → 화면에 보여줄 한 줄. 토큰 델타 같은 잡음은 버린다. */
export function mapEngineEventToStep(event: unknown): { kind: string; label: string } | null {
  if (!event || typeof event !== 'object') return null;
  const row = event as Record<string, unknown>;
  const type = typeof row.type === 'string' ? row.type : '';
  const agent = typeof row.agent === 'string' ? row.agent : null;
  const tool = typeof row.name === 'string' ? row.name : null;
  switch (type) {
    case 'agent.started':
      return { kind: 'agent', label: `${agent ?? '에이전트'} 시작` };
    case 'agent.completed':
      return { kind: 'agent-done', label: `${agent ?? '에이전트'} 보고 완료` };
    case 'tool.called':
      return { kind: 'tool', label: `도구 ${tool ?? '미확인'} 호출` };
    case 'tool.failed':
      return { kind: 'tool-failed', label: `도구 ${tool ?? '미확인'} 실패` };
    case 'notice': {
      const text = typeof row.text === 'string' ? row.text.trim() : '';
      return text ? { kind: 'notice', label: text.slice(0, 160) } : null;
    }
    case 'compaction.failed':
      return { kind: 'notice', label: '컨텍스트 정리 실패' };
    default:
      return null;
  }
}

/** 실행기 stderr 에서 최종 요약 한 줄을 찾는다. */
export function readRunnerResult(stderr: string): Record<string, unknown> | null {
  const marker = '__RUNNER_RESULT__';
  const index = String(stderr ?? '').lastIndexOf(marker);
  if (index < 0) return null;
  const line = String(stderr ?? '').slice(index + marker.length).split('\n')[0].trim();
  if (!line) return null;
  try {
    const parsed = JSON.parse(line);
    return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

export type SpawnLike = (command: string, args: readonly string[], options: Record<string, unknown>) => {
  stdout?: { on(event: 'data', listener: (chunk: { toString(): string }) => void): unknown } | null;
  stderr?: { on(event: 'data', listener: (chunk: { toString(): string }) => void): unknown } | null;
  on(event: 'error', listener: (error: Error) => void): unknown;
  on(event: 'close', listener: (code: number | null) => void): unknown;
  kill(signal?: string): unknown;
};

type JobDeps = {
  spawnFn?: SpawnLike;
  root?: string;
  now?: () => Date;
  maxRunningPerUser?: number;
  maxRunningGlobal?: number;
  timeoutMs?: number;
  keepJobs?: number;
};

export class TauricAgentJobBusy extends Error {
  constructor(public readonly code: string) {
    super(code);
    this.name = 'TauricAgentJobBusy';
  }
}

export function createTauricAgentJobs(deps: JobDeps = {}) {
  const spawnFn = (deps.spawnFn ?? (spawn as unknown as SpawnLike));
  const root = deps.root ?? resolve(process.cwd(), '..');
  const now = deps.now ?? (() => new Date());
  const maxRunningPerUser = deps.maxRunningPerUser ?? 1;
  const maxRunningGlobal = deps.maxRunningGlobal ?? 2;
  const timeoutMs = deps.timeoutMs ?? 4 * 60_000;
  const keepJobs = deps.keepJobs ?? 40;

  const jobs = new Map<string, TauricAgentJob>();
  const children = new Map<string, { kill(signal?: string): unknown }>();

  function runningCounts(): { global: number; byUser: Map<string, number> } {
    const byUser = new Map<string, number>();
    let global = 0;
    for (const job of jobs.values()) {
      if (job.state !== 'RUNNING') continue;
      global += 1;
      byUser.set(job.userId, (byUser.get(job.userId) ?? 0) + 1);
    }
    return { global, byUser };
  }

  function prune(): void {
    const excess = jobs.size - keepJobs;
    if (excess <= 0) return;
    const finished = [...jobs.values()].filter((job) => job.state !== 'RUNNING').sort((a, b) => a.startedAt.localeCompare(b.startedAt));
    for (const job of finished.slice(0, excess)) jobs.delete(job.id);
  }

  function pushStep(job: TauricAgentJob, step: { kind: string; label: string } | null): void {
    if (!step) return;
    if (job.steps.length >= MAX_STEPS) return;
    job.steps.push({ seq: job.steps.length + 1, at: now().toISOString(), kind: step.kind, label: step.label });
  }

  function start({ question, provider = 'gemini', userId }: { question: string; provider?: string; userId: string }): TauricAgentJob {
    const text = String(question ?? '').trim();
    if (!text) throw new TauricAgentJobBusy('TAURIC_QUESTION_REQUIRED');
    if (text.length > MAX_QUESTION_CHARS) throw new TauricAgentJobBusy('TAURIC_QUESTION_TOO_LONG');

    const { global, byUser } = runningCounts();
    if (global >= maxRunningGlobal) throw new TauricAgentJobBusy('TAURIC_RESEARCH_BUSY');
    if ((byUser.get(userId) ?? 0) >= maxRunningPerUser) throw new TauricAgentJobBusy('TAURIC_RESEARCH_ALREADY_RUNNING');

    const job: TauricAgentJob = {
      schemaVersion: TAURIC_AGENT_JOB_VERSION,
      id: randomUUID(),
      userId,
      state: 'RUNNING',
      question: text,
      provider,
      steps: [],
      answer: null,
      sources: [],
      model: null,
      durationMs: null,
      reason: null,
      startedAt: now().toISOString(),
      finishedAt: null,
      authority: TAURIC_AGENT_JOB_AUTHORITY,
    };
    jobs.set(job.id, job);
    pushStep(job, { kind: 'queued', label: '질문 접수 · 에이전트 팀 구성 중' });

    const child = spawnFn(process.execPath, [resolve(root, 'tools', 'tauric-agent', 'run.mjs'), '--stream', '--provider', provider, '--question', text], {
      cwd: root,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.set(job.id, child);

    let buffer = '';
    let stderr = '';
    let settled = false;

    const settle = (state: TauricJobState, reason: string | null, result: Record<string, unknown> | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      children.delete(job.id);
      job.state = state;
      job.reason = reason;
      job.finishedAt = now().toISOString();
      if (result) {
        job.answer = typeof result.answer === 'string' ? result.answer : null;
        job.sources = Array.isArray(result.sources) ? result.sources : [];
        job.durationMs = typeof result.engineElapsedMs === 'number' ? result.engineElapsedMs : null;
        const engine = result.engine && typeof result.engine === 'object' ? result.engine as Record<string, unknown> : {};
        job.model = typeof engine.model === 'string' ? engine.model : null;
        job.provider = typeof engine.providerLabel === 'string' ? engine.providerLabel : job.provider;
      }
      if (state === 'COMPLETED' && !job.answer) {
        job.state = 'FAILED';
        job.reason = 'TAURIC_EMPTY_ANSWER';
      }
      prune();
    };

    const timer = setTimeout(() => {
      try { child.kill('SIGTERM'); } catch { /* already gone */ }
      settle('FAILED', 'TAURIC_RESEARCH_TIMEOUT', readRunnerResult(stderr));
    }, timeoutMs);
    // 타임아웃 타이머가 프로세스를 붙잡지 않게 한다(테스트·종료 지연 방지).
    (timer as { unref?: () => void }).unref?.();

    const consume = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let envelope: unknown;
      try {
        envelope = JSON.parse(trimmed);
      } catch {
        return;
      }
      const event = envelope && typeof envelope === 'object' ? (envelope as Record<string, unknown>).event : null;
      if (event && typeof event === 'object' && (event as Record<string, unknown>).type === 'turn.completed') {
        pushStep(job, { kind: 'answered', label: '답변 작성 완료' });
        return;
      }
      pushStep(job, mapEngineEventToStep(event));
    };

    child.stdout?.on('data', (chunk) => {
      buffer += chunk.toString();
      let index = buffer.indexOf('\n');
      while (index >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        consume(line);
        index = buffer.indexOf('\n');
      }
    });
    child.stderr?.on('data', (chunk) => {
      stderr += chunk.toString();
      if (stderr.length > 200_000) stderr = stderr.slice(-50_000);
    });
    child.on('error', (error) => settle('FAILED', `TAURIC_RUNNER_ERROR:${error.message}`, readRunnerResult(stderr)));
    child.on('close', (code) => {
      if (buffer.trim()) consume(buffer);
      const result = readRunnerResult(stderr);
      if (!result) return settle('FAILED', `TAURIC_RUNNER_NO_RESULT:${code ?? 'null'}`, null);
      const ok = result.ok === true;
      return settle(ok ? 'COMPLETED' : 'FAILED', ok ? null : (typeof result.code === 'string' ? result.code : typeof result.reason === 'string' ? result.reason : 'TAURIC_RUN_FAILED'), result);
    });

    return job;
  }

  function get(jobId: string, userId: string): TauricAgentJob | null {
    const job = jobs.get(String(jobId ?? ''));
    if (!job || job.userId !== userId) return null;
    return job;
  }

  return { start, get, version: TAURIC_AGENT_JOB_VERSION };
}

export type TauricAgentJobs = ReturnType<typeof createTauricAgentJobs>;
