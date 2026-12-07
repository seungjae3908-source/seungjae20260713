/**
 * Trading-R1 대화 모델 — 원본 `Trading-R1/tui/src/lib/{conversation,context,format}.ts` 이식.
 * 원본: Copyright 2026 Tauric Research, Apache-2.0.
 *
 * 순수 리듀서다. SSE 이벤트를 `Turn.parts[]` 타임라인으로 접는다(생각 → 도구 → 생각 → 답변).
 * 프레임워크가 없어서 렌더러 없이도 테스트된다.
 *
 * 지금은 R1 백엔드가 아직 붙기 전이라, 기존 `tauric-agent-job-v1` 응답을 **같은 모양**으로
 * 접는 어댑터(`turnFromTauricJob`)를 함께 둔다. 백엔드가 붙으면 어댑터만 지우면 화면은 그대로다.
 */
import type { TauricAgentJob } from './research-tauric-job.ts';

export interface ReasoningPart {
  kind: 'reasoning';
  text: string;
  /** 비추론 출력이 시작되면 닫힌다. */
  done: boolean;
}

export interface ToolPart {
  kind: 'tool';
  name: string;
  args: Record<string, unknown>;
  round: number;
  status: 'running' | 'ok' | 'error';
  elapsedS?: number;
  callId?: string;
  /** 실행 중 하위 상태(예: visit fetching/reading). */
  detail?: string;
  /** data_/compute_ 결과의 잘린 출력(숫자 감사용). */
  result?: string;
}

export interface TextPart {
  kind: 'text';
  text: string;
}

export interface StatusPart {
  kind: 'status';
  text: string;
  running: boolean;
}

export type Part = ReasoningPart | ToolPart | TextPart | StatusPart;

export interface SourceItem {
  index: number;
  url: string;
  title: string;
  headline: string;
}

export interface RecordItem {
  id: string;
  tool: string;
  subject: string | null;
  view?: string | null;
  asOf?: string | null;
  source?: string | null;
}

export interface PlanStep {
  step: string;
  status: 'pending' | 'in_progress' | 'completed';
}

export type TurnStatus = 'running' | 'answered' | 'error' | 'cancelled';

export interface Turn {
  question: string;
  status: TurnStatus;
  parts: Part[];
  sources: SourceItem[];
  records: RecordItem[];
  plan: PlanStep[];
  rounds: number;
  toolCount: number;
  elapsedS?: number;
  termination?: string;
  error?: string;
  /** 서버가 알려주는 거친 처리 단계(예: grounding) — 트랜스크립트 안에 표시. */
  phase?: string;
}

/** SSE 한 줄. event 이름 + data. */
export type SSEEvent = { event: string; data: Record<string, unknown> };

export function newTurn(question: string, status: TurnStatus = 'running'): Turn {
  return { question, status, parts: [], sources: [], records: [], plan: [], rounds: 0, toolCount: 0 };
}

/** 비추론 출력이 시작될 때 열린 추론 블록을 닫는다. */
function closeReasoning(parts: Part[]): Part[] {
  const last = parts[parts.length - 1];
  if (last && last.kind === 'reasoning' && !last.done) {
    const out = parts.slice();
    out[out.length - 1] = { ...last, done: true };
    return out;
  }
  return parts;
}

/** 마지막 도구 호출 뒤의 텍스트를 답변 자리로 옮긴다. */
function placeAnswer(parts: Part[], content: string): Part[] {
  let last = -1;
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    if (parts[i]!.kind === 'tool') {
      last = i;
      break;
    }
  }
  const after = parts.slice(last + 1).filter((p) => p.kind !== 'text');
  return [...parts.slice(0, last + 1), ...after, { kind: 'text', text: content }];
}

/** 종료 사유 중 답변을 갖는 것(서비스의 ANSWERED). */
const ANSWERED = new Set(['answer', 'budget_report']);

const str = (value: unknown): string => (typeof value === 'string' ? value : '');
const num = (value: unknown): number | undefined => (typeof value === 'number' ? value : undefined);
const obj = (value: unknown): Record<string, unknown> => (value && typeof value === 'object' ? (value as Record<string, unknown>) : {});

/**
 * SSE 이벤트를 턴에 접는다. 원본 `applyTurnEvent` 를 이벤트 이름·의미 그대로 옮겼다.
 * 모르는 이벤트는 무시한다(새 이벤트가 와도 화면이 깨지지 않는다).
 */
export function applyTurnEvent(turn: Turn, raw: SSEEvent): Turn {
  const data = obj(raw.data);
  switch (raw.event) {
    case 'run_start':
      return { ...turn, status: 'running' };

    case 'round_start': {
      const round = num(data.round) ?? 0;
      return { ...turn, status: 'running', rounds: Math.max(turn.rounds, round) };
    }

    case 'reasoning': {
      const text = str(data.text);
      const parts = turn.parts.slice();
      const last = parts[parts.length - 1];
      if (last && last.kind === 'reasoning' && !last.done) {
        parts[parts.length - 1] = { ...last, text: last.text + text };
      } else {
        parts.push({ kind: 'reasoning', text, done: false });
      }
      return { ...turn, status: 'running', parts };
    }

    case 'tool_call': {
      const parts = closeReasoning(turn.parts).concat({
        kind: 'tool',
        name: str(data.name),
        args: obj(data.args),
        round: num(data.round) ?? turn.rounds,
        status: 'running',
        callId: str(data.call_id) || undefined,
      });
      return { ...turn, status: 'running', parts, toolCount: turn.toolCount + 1 };
    }

    case 'tool_progress': {
      const parts = turn.parts.slice();
      for (let i = parts.length - 1; i >= 0; i -= 1) {
        const part = parts[i]!;
        const callId = str(data.call_id);
        if (part.kind === 'tool' && part.status === 'running' && (!callId || part.callId === callId)) {
          parts[i] = { ...part, detail: str(data.detail) };
          break;
        }
      }
      return { ...turn, parts };
    }

    case 'tool_result': {
      const parts = turn.parts.slice();
      const callId = str(data.call_id);
      for (let i = parts.length - 1; i >= 0; i -= 1) {
        const part = parts[i]!;
        if (part.kind !== 'tool' || part.status !== 'running') continue;
        const hit = callId ? part.callId === callId : part.name === str(data.name);
        if (hit) {
          parts[i] = {
            ...part,
            status: data.ok === false ? 'error' : 'ok',
            elapsedS: num(data.elapsed_s),
            result: str(data.result) || undefined,
          };
          break;
        }
      }
      return { ...turn, parts };
    }

    case 'token': {
      const text = str(data.text);
      // 라운드 경계의 공백-only 토큰은 버린다(빈 블록이 생기고 추론이 쪼개진다).
      const prev = turn.parts[turn.parts.length - 1];
      if (text.trim() === '' && !(prev && prev.kind === 'text')) return turn;
      let parts = closeReasoning(turn.parts);
      const last = parts[parts.length - 1];
      if (last && last.kind === 'text') {
        parts = parts.slice();
        parts[parts.length - 1] = { ...last, text: last.text + text };
      } else {
        parts = parts.concat({ kind: 'text', text: text.trimStart() });
      }
      return { ...turn, status: 'running', parts, phase: undefined };
    }

    case 'compaction': {
      const before = tokensK(num(data.tokens_before) ?? 0);
      const stage = str(data.stage);
      const how = str(data.how);
      const text =
        stage === 'start'
          ? `Compacting context: ${before} tokens…`
          : stage === 'failed'
            ? 'Context compaction failed, continuing without it'
            : how === 'trim'
              ? `Trimmed old tool results: ${before} to ${tokensK(num(data.tokens_after) ?? 0)} tokens`
              : `Compacted context: ${before} to ${tokensK(num(data.tokens_after) ?? 0)} tokens`;
      const part: StatusPart = { kind: 'status', text, running: stage === 'start' };
      const parts = turn.parts.slice();
      const last = parts[parts.length - 1];
      if (stage !== 'start' && last?.kind === 'status' && last.running) parts[parts.length - 1] = part;
      else parts.push(part);
      return { ...turn, status: 'running', parts };
    }

    case 'phase':
      return { ...turn, status: 'running', phase: str(data.label) };

    case 'last_message':
      return { ...turn, parts: placeAnswer(closeReasoning(turn.parts), str(data.content)), phase: undefined };

    case 'source': {
      const source: SourceItem = {
        index: num(data.index) ?? 0,
        url: str(data.url),
        title: str(data.title),
        headline: str(data.headline),
      };
      const sources = turn.sources.slice();
      const at = sources.findIndex((x) => x.index === source.index);
      if (at >= 0) sources[at] = source;
      else sources.push(source);
      sources.sort((a, b) => a.index - b.index);
      return { ...turn, sources };
    }

    case 'record': {
      const record: RecordItem = {
        id: str(data.id),
        tool: str(data.tool),
        subject: str(data.subject) || null,
        view: str(data.view) || null,
        asOf: str(data.as_of) || null,
        source: str(data.source) || null,
      };
      return { ...turn, records: turn.records.concat(record) };
    }

    case 'plan':
      return { ...turn, plan: Array.isArray(data.items) ? (data.items as PlanStep[]) : [] };

    case 'error':
      return { ...turn, status: 'error', error: str(data.error) };

    case 'done': {
      const trajectory = obj(data.trajectory);
      if (!Object.keys(trajectory).length) {
        return { ...turn, status: turn.status === 'error' ? 'error' : 'answered' };
      }
      let parts = closeReasoning(turn.parts);
      if (str(trajectory.text)) parts = placeAnswer(parts, str(trajectory.text));
      const answered = ANSWERED.has(str(trajectory.termination));
      return {
        ...turn,
        status: answered ? 'answered' : 'error',
        error: answered ? turn.error : (turn.error ?? (str(trajectory.error) || str(trajectory.termination))),
        parts,
        rounds: Math.max(turn.rounds, num(trajectory.rounds) ?? 0),
        elapsedS: num(trajectory.elapsed_s) ?? turn.elapsedS,
        termination: str(trajectory.termination),
      };
    }

    default:
      return turn;
  }
}

export interface TurnMeta {
  rounds: number;
  tools: number;
  sources: number;
  elapsedS?: number;
}

export function turnMeta(turn: Turn): TurnMeta {
  return {
    rounds: turn.rounds,
    tools: turn.toolCount,
    sources: turn.sources.length,
    elapsedS: turn.elapsedS,
  };
}

/** `168k`, `262k`, `1.2M` — 원본 format.tokensK. */
export function tokensK(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}k`;
  return String(tokens);
}

export interface StatusInfo {
  model: string;
  context_window: number;
  tokens_used: number;
  used_pct: number;
  compact_at: number | null;
  turns: number;
}

export interface ContextMeter {
  /** "Context 64%, 168k / 262k" */
  usage: string;
  /** 어디서 압축하는지, 혹은 압축하지 않는다는 사실 */
  compaction: string;
  warn: boolean;
}

const DEFAULT_WINDOW = 262_144;

/** 레일의 컨텍스트 미터 — 원본 context.ts 그대로. */
export function contextMeter(status: StatusInfo | null): ContextMeter {
  const used = status?.tokens_used ?? 0;
  const window = status?.context_window ?? DEFAULT_WINDOW;
  const pct = status?.used_pct ?? 0;
  const at = status?.compact_at ?? null;
  return {
    usage: `Context ${pct}%, ${tokensK(used)} / ${tokensK(window)}`,
    compaction: at === null ? 'Auto-compact off' : `Compacts at ${tokensK(at)}`,
    warn: at === null ? pct >= 90 : used >= at,
  };
}

/* ── 임시 브리지: 지금 돌고 있는 tauric-agent-job-v1 → Turn ───────────────── */

const AGENT_START = /^(\S+)\s+시작$/u;
const AGENT_DONE = /^(\S+)\s+보고 완료$/u;
const TOOL_CALL = /^도구\s+(.+?)\s+(호출|실패)$/u;

/**
 * 기존 잡 API 의 단계를 R1 의 parts 로 접는다. R1 의 `/research` SSE 가 붙으면 이 함수는 사라진다.
 * 없는 정보(도구 인자·걸린 시간·라운드·계획)는 비워 둔다 — 0 이나 추정으로 채우지 않는다.
 */
export function turnFromTauricJob(job: TauricAgentJob): Turn {
  const base = newTurn(job.question, job.state === 'RUNNING' ? 'running' : job.state === 'COMPLETED' ? 'answered' : 'error');
  const parts: Part[] = [];
  const openAgents = new Map<string, number>();

  for (const step of job.steps) {
    const agentStart = AGENT_START.exec(step.label);
    const agentDone = AGENT_DONE.exec(step.label);
    const tool = TOOL_CALL.exec(step.label);
    if (agentStart) {
      openAgents.set(agentStart[1]!, parts.length);
      parts.push({ kind: 'tool', name: agentStart[1]!, args: {}, round: 0, status: 'running' });
      continue;
    }
    if (agentDone) {
      const at = openAgents.get(agentDone[1]!);
      if (at != null) {
        const part = parts[at]!;
        if (part.kind === 'tool') parts[at] = { ...part, status: 'ok' };
      }
      continue;
    }
    if (tool) {
      parts.push({ kind: 'tool', name: tool[1]!, args: {}, round: 0, status: tool[2] === '실패' ? 'error' : 'ok' });
      continue;
    }
    parts.push({ kind: 'status', text: step.label, running: job.state === 'RUNNING' });
  }

  // 실행 중인데 끝나지 않은 에이전트는 'running' 그대로 둔다(끝난 척하지 않는다).
  if (job.state === 'COMPLETED' && job.answer) {
    parts.push({ kind: 'text', text: job.answer });
  }
  // 실행이 끝났는데 열린 에이전트가 남아 있으면 닫는다: 더 이상 running 이 아니다.
  if (job.state !== 'RUNNING') {
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i]!;
      if (part.kind === 'tool' && part.status === 'running') parts[i] = { ...part, status: 'ok' };
    }
  }

  const sources: SourceItem[] = job.sources.map((source, index) => ({
    index: source.n ?? index + 1,
    url: source.source ?? '',
    title: source.label ?? source.tool ?? '내용 미확인',
    headline: source.tool ?? '',
  }));

  return {
    ...base,
    parts,
    sources,
    toolCount: job.steps.filter((step) => step.kind === 'tool' || step.kind === 'tool-failed' || step.kind === 'agent').length,
    elapsedS: job.durationMs == null ? undefined : Math.round(job.durationMs / 100) / 10,
    error: job.state === 'FAILED' || job.state === 'BLOCKED' ? job.reason ?? undefined : undefined,
  };
}
