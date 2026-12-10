/**
 * chat-responder.mjs — 작업을 멈추지 않고 질문에 답하는 대화 처리 흐름.
 *
 * 왜 필요한가:
 *   장시간 작업이 돌 때 사용자가 텔레그램으로 질문하면, 지금까지는 그 메시지가 작업 큐 뒤에
 *   쌓여 아무 응답도 없었다. 이 모듈은 "작업 실행"과 완전히 분리된 응답 경로를 제공한다.
 *
 * 규칙:
 *   - 답변은 실제 상태(/proc + 체크포인트 + 큐)에서만 만든다. 추측 금지.
 *   - 모델이 없거나 실패해도 결정론적 요약으로 반드시 답한다(응답 누락 금지).
 *   - 무료 Gemini 만 사용한다(유료 호출 금지).
 */
import { existsSync, readFileSync } from 'node:fs';
import { callGeminiV1 } from '../lib/ai-dev-loop/providers.mjs';

export const CHAT_CONTRACT = 'goose-gateway-chat/v1';

/** 답변에 넣을 "사실"만 뽑는다. 모델은 이 사실 밖으로 나가면 안 된다. */
export function buildChatFacts({ summary = null, checkpoint = null, directives = [], logTail = [] } = {}) {
  const proc = summary?.processes ?? {};
  return {
    state: summary?.state ?? 'UNKNOWN',
    stateLabel: summary?.stateLabel ?? '알 수 없음',
    taskId: summary?.task?.taskId ?? null,
    goal: summary?.task?.goal ?? null,
    model: summary?.task?.model ?? null,
    phase: summary?.task?.phase ?? summary?.checkpoint?.phase ?? null,
    pids: (proc.taskPids ?? []).map((entry) => entry.pid),
    gatewayPid: proc.gateway?.pid ?? null,
    checkpoint: summary?.checkpoint
      ? { found: summary.checkpoint.found, phase: summary.checkpoint.phase, status: summary.checkpoint.status, updatedAtIso: summary.checkpoint.updatedAtIso, completed: summary.checkpoint.completedTasks }
      : null,
    queue: summary?.queue ?? null,
    lastStop: summary?.stop ? { atIso: summary.stop.atIso, reason: summary.stop.reason } : null,
    directives: (directives ?? []).map((entry) => ({ kind: entry.kind, text: String(entry.text ?? '').slice(0, 160) })),
    recentEvents: (logTail ?? []).map((entry) => String(entry)).slice(-5),
    checkpointTaskId: checkpoint?.taskId ?? null,
    // 전환/보류 시점에 보존한 작업 스냅샷(요구 2·4). /status 와 같은 근거를 쓴다.
    work: summary?.work
      ? {
        taskId: summary.work.taskId ?? null,
        goal: summary.work.goal ?? null,
        phase: summary.work.phase ?? null,
        doneSteps: (summary.work.doneSteps ?? []).slice(-5),
        pendingSteps: (summary.work.pendingSteps ?? []).slice(0, 5),
        changedFiles: (summary.work.changedFiles ?? []).slice(0, 10),
        testResults: (summary.work.testResults ?? []).slice(0, 5),
        nextActions: (summary.work.nextActions ?? []).slice(0, 5),
      }
      : null,
    pendingInstructions: (summary?.instructions?.pendingList ?? []).slice(0, 5).map((item) => `seq ${item.seq}: ${item.text}`),
    completedInstructions: (summary?.instructions?.recentDone ?? []).slice(-3).map((item) => `seq ${item.seq}: ${item.text}`),
    checkpointCompleted: Array.isArray(checkpoint?.completedTasks)
      ? checkpoint.completedTasks.map((entry) => (typeof entry === 'string' ? entry : entry?.taskId)).filter(Boolean).slice(-5)
      : [],
    checkpointError: checkpoint?.lastErrorCode ?? null,
  };
}

/** 모델 없이도 항상 답할 수 있는 결정론적 답변. */
export function fallbackAnswer({ facts, question = '' } = {}) {
  const lines = [];
  const running = facts.state === 'RUNNING' || facts.state === 'STOP_PENDING';
  lines.push(running ? `지금 작업은 계속 돌고 있습니다(상태: ${facts.stateLabel}).` : `현재 작업 상태는 ${facts.stateLabel}입니다.`);
  if (facts.taskId) lines.push(`• 작업: ${facts.taskId}${facts.goal ? ` — ${String(facts.goal).slice(0, 120)}` : ''}`);
  if (facts.phase) lines.push(`• 단계: ${facts.phase}`);
  if (facts.pids?.length) lines.push(`• 실행 PID: ${facts.pids.join(', ')}`);
  if (facts.checkpoint?.found) lines.push(`• 체크포인트: ${facts.checkpoint.phase ?? '-'} / ${facts.checkpoint.status ?? '-'} (${facts.checkpoint.updatedAtIso ?? '-'})`);
  if (facts.queue) lines.push(`• 큐: OPEN ${facts.queue.open} / DONE ${facts.queue.done} / BLOCKED ${facts.queue.blocked}`);
  if (facts.work) {
    if (facts.work.pendingSteps?.length) lines.push(`• 다음 작업: ${facts.work.pendingSteps.join(' | ')}`);
    if (facts.work.doneSteps?.length) lines.push(`• 완료 단계: ${facts.work.doneSteps.join(', ')}`);
    if (facts.work.changedFiles?.length) lines.push(`• 수정 파일: ${facts.work.changedFiles.slice(0, 5).join(', ')}`);
    if (facts.work.testResults?.length) lines.push(`• 테스트/오류: ${facts.work.testResults.join(' · ')}`);
  }
  if (facts.checkpointCompleted?.length) lines.push(`• 체크포인트 완료 작업: ${facts.checkpointCompleted.join(', ')}`);
  if (facts.pendingInstructions?.length) lines.push(`• 대기 지시: ${facts.pendingInstructions.join(' | ')}`);
  if (facts.completedInstructions?.length) lines.push(`• 최근 완료 지시: ${facts.completedInstructions.join(' | ')}`);
  if (facts.recentEvents?.length) lines.push(`• 최근 기록: ${facts.recentEvents.slice(-2).join(' | ')}`);
  lines.push('');
  lines.push('질문: ' + String(question).slice(0, 200));
  lines.push('※ 대화형 모델을 사용할 수 없어 실제 기록 요약으로 답했습니다. 작업은 중단되지 않았습니다.');
  return lines.join('\n');
}

const SYSTEM = [
  '너는 AI 투자 플랫폼 개발을 지휘하는 운영 비서다.',
  '지금 사용자는 장시간 개발 작업이 진행 중인 상태에서 질문하고 있다.',
  '아래 FACTS 에 있는 사실만 사용해 한국어로 짧고 정확하게 답한다.',
  'FACTS 에 없는 진행률/완료 여부/예상시간을 절대 지어내지 말고, 모르면 "기록에 없습니다"라고 쓴다.',
  '작업을 중단하거나 재시작하지 않는다. 질문에 답하는 것만으로 작업은 계속 진행된다.',
  'FACTS.work 는 보류/전환 시점의 체크포인트 스냅샷이다. 완료 단계·다음 작업·수정 파일·테스트 결과를 근거로 답한다.',
  '사용자가 우선순위를 바꾸려 하면 "지금 작업 중단하고 …" 처럼 자연어로 말해도 된다고 안내한다(자동 감지됨).',
  '출력은 5~10줄, 먼저 결론 한 줄, 그 다음 근거 bullet.',
].join(' ');

/**
 * 질문에 답한다. 실패해도 fallback 으로 반드시 문자열을 돌려준다.
 * 반환: {ok, text, model, reason}
 */
export async function answerQuestion({
  question,
  facts,
  apiKey = null,
  model = null,
  fetchImpl = globalThis.fetch,
  timeoutHintMs = 20_000,
} = {}) {
  const prompt = `${SYSTEM}\n\nFACTS(JSON):\n${JSON.stringify(facts, null, 2)}\n\n사용자 메시지:\n${String(question ?? '').slice(0, 1500)}`;
  if (!apiKey) {
    return { contract: CHAT_CONTRACT, ok: true, text: fallbackAnswer({ facts, question }), model: 'deterministic-fallback', reason: 'NO_API_KEY' };
  }
  try {
    const result = await callGeminiV1({ apiKey, model: model ?? undefined, prompt, fetchImpl });
    const text = String(result?.text ?? '').trim();
    if (!text) throw Object.assign(new Error('EMPTY_MODEL_TEXT'), { code: 'EMPTY_MODEL_TEXT' });
    return { contract: CHAT_CONTRACT, ok: true, text, model: result.model ?? model ?? 'gemini', reason: 'MODEL_OK' };
  } catch (error) {
    return {
      contract: CHAT_CONTRACT, ok: true, text: fallbackAnswer({ facts, question }),
      model: 'deterministic-fallback', reason: String(error?.code ?? 'MODEL_FAILED').slice(0, 80),
    };
  }
}

/** 무료 Gemini 키/모델을 환경 파일에서 읽는다(값은 절대 출력하지 않는다). */
export function loadFreeChatProvider({ path = '/etc/investment-research/research-providers.env', env = {} } = {}) {
  const out = { apiKey: String(env.GEMINI_API_KEY ?? '').trim() || null, model: String(env.GEMINI_MODEL ?? '').trim() || null };
  if (!out.apiKey && existsSync(path)) {
    for (const line of readFileSync(path, 'utf8').split(/\r?\n/u)) {
      const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*)$/u.exec(line);
      if (!match) continue;
      const value = match[2].replace(/^["']|["']$/gu, '').trim();
      if (match[1] === 'GEMINI_API_KEY' && value) out.apiKey = value;
      if (match[1] === 'GEMINI_MODEL' && value) out.model = value;
    }
  }
  return out;
}
