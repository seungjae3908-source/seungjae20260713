/**
 * commands.mjs — 텔레그램 명령 파싱/라우팅(부작용은 deps 로 주입).
 *
 * 이 파일은 "명령을 받았다는 응답만 보내고 실제로 중단하지 않는" 동작을 구조적으로 막는다.
 * 라우터는 반드시 deps.stop / deps.status / deps.resume 을 호출하고, 그 반환값(실제 /proc 검증)을
 * 응답 문구에 그대로 넣는다. 검증 결과가 없으면 성공 문구를 만들 수 없다.
 */

export const COMMANDS_CONTRACT = 'goose-gateway-control-commands/v1';

const COMMAND_ALIASES = new Map([
  ['/stop', 'stop'], ['stop', 'stop'], ['/정지', 'stop'], ['정지', 'stop'], ['/중단', 'stop'], ['중단', 'stop'],
  ['/status', 'status'], ['status', 'status'], ['/상태', 'status'], ['상태', 'status'],
  ['/resume', 'resume'], ['resume', 'resume'], ['/재개', 'resume'], ['재개', 'resume'],
  ['/help', 'help'], ['/start', 'help'], ['help', 'help'], ['도움말', 'help'],
  ['/tasks', 'tasks'], ['/작업', 'tasks'],
  ['/new', 'newgoal'], ['/goal', 'newgoal'], ['/새작업', 'newgoal'],
  ['/ask', 'chat'], ['/질문', 'chat'],
]);

/** 일반 문장이 "작업 변경 지시"인지 판별한다(질문/잡담은 작업을 건드리지 않는다). */
const CHANGE_DIRECTIVE = /^(새\s*작업|작업\s*(변경|전환|교체)|방향\s*변경|우선순위\s*(변경|조정)|다음\s*작업|goal\s*:|new\s*:)/iu;

/**
 * 메시지 → 명령. 명령이 아니면 goal(새 작업 지시)로 본다.
 * 반환: {kind:'stop'|'status'|'resume'|'help'|'tasks'|'goal'|'empty', arg, raw}
 */
export function parseCommand(text) {
  const raw = String(text ?? '');
  const trimmed = raw.trim();
  if (!trimmed) return { contract: COMMANDS_CONTRACT, kind: 'empty', arg: null, raw };
  const firstLine = trimmed.split(/\r?\n/u)[0].trim();
  const [headRaw, ...rest] = firstLine.split(/\s+/u);
  const head = headRaw.toLowerCase();
  const kind = COMMAND_ALIASES.get(head) ?? null;
  if (kind) {
    const arg = rest.join(' ').trim();
    return { contract: COMMANDS_CONTRACT, kind, arg: arg || null, raw };
  }
  if (CHANGE_DIRECTIVE.test(trimmed)) return { contract: COMMANDS_CONTRACT, kind: 'newgoal', arg: trimmed, raw };
  return { contract: COMMANDS_CONTRACT, kind: 'chat', arg: trimmed, raw };
}

export function isAllowedIdentity({ userId, chatId } = {}, { allowedUserIds = [], allowedChatIds = [] } = {}) {
  const u = String(userId ?? '').trim();
  const c = String(chatId ?? '').trim();
  const users = allowedUserIds.map((value) => String(value).trim()).filter(Boolean);
  const chats = allowedChatIds.map((value) => String(value).trim()).filter(Boolean);
  if (users.length === 0 && chats.length === 0) return { allowed: false, reason: 'NO_ALLOWLIST_CONFIGURED' };
  if (u && users.includes(u)) return { allowed: true, reason: 'USER_ALLOWED' };
  if (c && chats.includes(c)) return { allowed: true, reason: 'CHAT_ALLOWED' };
  return { allowed: false, reason: 'NOT_ALLOWED' };
}

function fmtPids(list = []) {
  if (!Array.isArray(list) || list.length === 0) return '없음';
  return list.map((entry) => `pid ${entry.pid}${entry.comm ? `(${entry.comm})` : ''}`).join(', ');
}

/** /stop 응답 — 실제 종료/생존 PID 를 그대로 보고한다. */
export function formatStopReply(result, { alreadyStopped = false } = {}) {
  const lines = [];
  const ok = result?.ok === true;
  lines.push(ok ? (alreadyStopped ? '⏹ 이미 중단 상태입니다. 재검증 완료.' : '⏹ 작업을 중단했습니다.') : '⚠️ 중단 미완료 — 일부 프로세스가 살아 있습니다.');
  lines.push(`• 상태 기록: ${result?.state ?? 'UNKNOWN'} (seq ${result?.stopSeq ?? '-'})`);
  lines.push(`• 추적 대상: ${Array.isArray(result?.targets) ? result.targets.length : 0}건`);
  lines.push(`• 종료된 PID: ${fmtPids(result?.terminated)}`);
  if (Array.isArray(result?.survived) && result.survived.length > 0) lines.push(`• ❗ 살아남은 PID: ${fmtPids(result.survived)}`);
  if (Array.isArray(result?.skippedProtected) && result.skippedProtected.length > 0) {
    lines.push(`• 보호로 제외: ${result.skippedProtected.map((entry) => `pid ${entry.pid}`).join(', ')}`);
  }
  const docker = Array.isArray(result?.docker) ? result.docker : [];
  lines.push(`• Docker: ${docker.length === 0 ? '대상 없음' : docker.map((entry) => `${entry.id.slice(0, 12)}=${entry.stopped ? '중단' : '미중단'}`).join(', ')}`);
  lines.push('• 보존: 코드·git 변경·체크포인트·작업 큐는 삭제하지 않았습니다.');
  lines.push('• 자동 재개 차단: STOPPED 상태를 디스크에 기록했습니다(재시작 후에도 유지).');
  lines.push('• 재개: /resume');
  return lines.join('\n');
}

export function formatResumeReply(result) {
  if (!result) return '재개 결과를 확인할 수 없습니다.';
  if (result.reason === 'DUPLICATE_RESUME') {
    return `이미 실행 중인 작업이 있습니다(pid ${result.pid ?? '?'}). 중복 실행하지 않았습니다.\n현재 상태는 /status 로 확인하세요.`;
  }
  if (result.reason === 'RESUME_REFUSED_NO_STOP_STATE') {
    return '중단 기록이 없어 재개할 작업이 없습니다. 새 목표는 /new <목표> 로 시작합니다.';
  }
  if (result.reason === 'RESUME_ALREADY_RUNNING_STATE') {
    return '이미 재개(RUNNING) 상태입니다. 살아있는 워커가 없으면 새 목표(/new)로 시작하거나 /stop 후 /resume 하세요.';
  }
  if (result.reason === 'RESUME_REFUSED_CHILD_ALIVE') {
    return `이전 작업 프로세스가 아직 살아 있어 재개하지 않았습니다(${fmtPids(result.survived)}). /stop 을 먼저 실행하세요.`;
  }
  if (result.ok !== true) return `⚠️ 재개 실패: ${result.reason ?? 'UNKNOWN'}`;
  const lines = [];
  lines.push('▶️ 체크포인트에서 재개했습니다.');
  if (result.taskId) lines.push(`• 작업: ${result.taskId}`);
  if (result.phase) lines.push(`• 재개 단계: ${result.phase}`);
  lines.push(`• 실행 PID: ${result.pid ?? '?'}${result.pgid ? ` (pgid ${result.pgid})` : ''}`);
  lines.push('• 완료된 작업은 다시 실행하지 않습니다(체크포인트 completedTasks 기준).');
  lines.push('• 상태 확인: /status');
  return lines.join('\n');
}

/** 접수 응답(작업 중 추가 지시). 절대 "처리했다"고 말하지 않는다 — 접수만 한다. */
export function formatQueuedReply(queued, { busyTask = null } = {}) {
  const item = queued?.item ?? null;
  const lines = [];
  if (queued?.duplicate) {
    lines.push('📥 이미 접수된 동일 지시입니다(중복 실행하지 않습니다).');
  } else {
    lines.push('📥 접수했습니다. 현재 작업은 중단하지 않습니다.');
  }
  if (busyTask) lines.push(`• 진행 중: ${busyTask}`);
  if (item) {
    lines.push(`• 대기 번호: ${queued.position}번째 (seq ${item.seq})`);
    lines.push(`• 지시 내용: ${String(item.text).slice(0, 120)}`);
  }
  lines.push('• 처리 방식: 앞선 작업이 끝난 뒤 접수 순서대로 반영합니다.');
  lines.push('• 확인: /status (대기/완료 지시 목록) · 즉시 중단: /stop · 즉시 전환: /new <목표>');
  return lines.join('\n');
}

export function formatGoalReply(result) {
  if (!result) return '새 작업 전환 결과를 확인할 수 없습니다.';
  const lines = [];
  if (result.previousStopped) {
    lines.push(`⏹ 기존 작업(${result.previousTaskId ?? '알 수 없음'})을 먼저 중단했습니다.`);
    lines.push(`• 종료 확인: ${result.previousVerification?.allGone === true ? '전 프로세스 종료' : '잔여 프로세스 있음'}`);
    lines.push('• 체크포인트는 보존했습니다.');
  }
  if (result.ok === true) {
    lines.push('▶️ 새 목표로 작업을 시작했습니다.');
    if (result.taskId) lines.push(`• 작업 ID: ${result.taskId}`);
    if (result.goal) lines.push(`• 목표: ${String(result.goal).slice(0, 200)}`);
    if (result.pid) lines.push(`• 실행 PID: ${result.pid}${result.pgid ? ` (pgid ${result.pgid})` : ''}`);
  } else {
    lines.push(`⚠️ 새 작업 시작 실패: ${result.reason ?? 'UNKNOWN'}`);
  }
  lines.push('• 중단: /stop · 상태: /status');
  return lines.join('\n');
}

/**
 * 명령 실행. deps 는 실제 구현(controller.mjs)이며, 테스트에서는 대체 구현을 주입한다.
 * 반환: {kind, reply, ok, result}
 */
export async function handleMessage({ text, userId, chatId, deps, transport = 'unknown' }) {
  const parsed = parseCommand(text);
  const allowed = isAllowedIdentity({ userId, chatId }, {
    allowedUserIds: deps.allowedUserIds ?? [],
    allowedChatIds: deps.allowedChatIds ?? [],
  });
  if (!allowed.allowed) {
    await deps.log?.({ event: 'COMMAND_DENIED', transport, reason: allowed.reason, userId: String(userId ?? ''), chatId: String(chatId ?? '') });
    return { contract: COMMANDS_CONTRACT, kind: 'denied', ok: false, reply: `권한이 없습니다(${allowed.reason}).`, result: null };
  }

  if (parsed.kind === 'stop') {
    const result = await deps.stop({ reason: 'USER_STOP', by: `telegram:${userId ?? chatId ?? 'unknown'}`, transport });
    await deps.log?.({ event: 'COMMAND_STOP', transport, ok: result?.ok === true, stopSeq: result?.stopSeq ?? null, survived: result?.survived ?? [] });
    return { contract: COMMANDS_CONTRACT, kind: 'stop', ok: result?.ok === true, reply: formatStopReply(result, { alreadyStopped: result?.alreadyStopped === true }), result };
  }

  if (parsed.kind === 'status') {
    const summary = await deps.status({ transport });
    const text2 = deps.formatStatus ? deps.formatStatus(summary) : JSON.stringify(summary, null, 2);
    await deps.log?.({ event: 'COMMAND_STATUS', transport, state: summary?.state ?? null });
    return { contract: COMMANDS_CONTRACT, kind: 'status', ok: true, reply: text2, result: summary };
  }

  if (parsed.kind === 'resume') {
    const result = await deps.resume({ by: `telegram:${userId ?? chatId ?? 'unknown'}`, transport });
    await deps.log?.({ event: 'COMMAND_RESUME', transport, ok: result?.ok === true, reason: result?.reason ?? null });
    return { contract: COMMANDS_CONTRACT, kind: 'resume', ok: result?.ok === true, reply: formatResumeReply(result), result };
  }

  if (parsed.kind === 'tasks') {
    const summary = await deps.status({ transport });
    const lines = ['📋 작업 큐 요약'];
    const queue = summary?.queue;
    if (queue) lines.push(`• 전체 ${queue.total} / OPEN ${queue.open} / DONE ${queue.done} / BLOCKED ${queue.blocked}`);
    else lines.push('• 큐 정보 확인 불가');
    lines.push(`• 현재 상태: ${summary?.stateLabel ?? 'UNKNOWN'}`);
    return { contract: COMMANDS_CONTRACT, kind: 'tasks', ok: true, reply: lines.join('\n'), result: summary };
  }

  if (parsed.kind === 'help') {
    return {
      contract: COMMANDS_CONTRACT,
      kind: 'help',
      ok: true,
      reply: [
        '제어 명령',
        '/stop — 진행 중 작업 중단(자식 프로세스·Docker 포함, 실제 PID 검증)',
        '/status — 실제 프로세스/체크포인트 대조 상태',
        '/resume — 중단 시점 체크포인트에서 재개(완료 작업 재실행 없음)',
        '/tasks — 작업 큐 요약',
        '/new <목표> — 작업 전환(기존 작업 중단·검증·체크포인트 보존 후 새 작업)',
        '그 외 문장 = 질문/대화(작업을 중단하지 않고 즉시 답변)',
      ].join('\n'),
      result: null,
    };
  }

  if (parsed.kind === 'newgoal') {
    const explicit = /^\/(new|goal|새작업)/iu.test(String(text ?? '').trim());
    const busy = deps.isBusy ? await deps.isBusy() : false;
    if (busy && !explicit && typeof deps.enqueue === 'function') {
      const queued = await deps.enqueue({ text: parsed.arg, kind: 'new-goal', by: `telegram:${userId ?? chatId ?? 'unknown'}`, transport });
      await deps.log?.({ event: 'COMMAND_QUEUED', transport, kind: 'new-goal', seq: queued?.item?.seq ?? null });
      return { contract: COMMANDS_CONTRACT, kind: 'queued', ok: true, reply: formatQueuedReply(queued), result: queued };
    }
    const goal = String(parsed.arg ?? '').replace(/^\/\S+\s*/u, '').trim();
    if (!goal) {
      return { contract: COMMANDS_CONTRACT, kind: 'newgoal', ok: false, reply: '사용법: /new <새 목표 문장>\n(예: /new AI 차트 재연결 실패 복구 구현)', result: null };
    }
    const result = await deps.switchGoal({ goal, by: `telegram:${userId ?? chatId ?? 'unknown'}`, transport });
    await deps.log?.({ event: 'COMMAND_NEW_GOAL', transport, ok: result?.ok === true, previousStopped: result?.previousStopped === true, goal: goal.slice(0, 200) });
    return { contract: COMMANDS_CONTRACT, kind: 'newgoal', ok: result?.ok === true, reply: formatGoalReply(result), result };
  }

  if (parsed.kind === 'chat') {
    // 작업이 돌고 있으면: 즉시 접수 응답 + 대기열 저장(현재 작업은 건드리지 않는다).
    const busy = deps.isBusy ? await deps.isBusy() : false;
    if (busy && typeof deps.enqueue === 'function') {
      const status = await deps.status({ transport });
      const busyTask = status?.task?.taskId ? `${status.task.taskId}${status.task.phase ? ` (${status.task.phase})` : ''}` : null;
      const queued = await deps.enqueue({ text: parsed.arg, kind: 'chat', by: `telegram:${userId ?? chatId ?? 'unknown'}`, transport });
      await deps.log?.({ event: 'COMMAND_QUEUED', transport, seq: queued?.item?.seq ?? null, duplicate: queued?.duplicate === true });
      return { contract: COMMANDS_CONTRACT, kind: queued?.duplicate ? 'queued-duplicate' : 'queued', ok: true, reply: formatQueuedReply(queued, { busyTask }), result: queued };
    }
    // 대기 중인 작업이 없으면: 실제 상태를 읽어 즉시 답한다(작업 중단 없음).
    const chat = await deps.chat({ text: parsed.arg, by: `telegram:${userId ?? chatId ?? 'unknown'}`, transport });
    await deps.log?.({ event: 'COMMAND_CHAT', transport, ok: chat?.ok !== false, model: chat?.model ?? null, taskAlive: chat?.taskAlive ?? null });
    const header = chat?.taskAlive ? '💬 (작업은 계속 진행 중입니다)\n' : '';
    return { contract: COMMANDS_CONTRACT, kind: 'chat', ok: chat?.ok !== false, reply: `${header}${chat?.reply ?? '응답을 만들 수 없습니다.'}`, result: chat };
  }

  return { contract: COMMANDS_CONTRACT, kind: parsed.kind, ok: false, reply: '처리할 수 없는 메시지입니다.', result: null };
}
