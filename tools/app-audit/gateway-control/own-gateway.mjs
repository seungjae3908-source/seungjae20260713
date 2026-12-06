/**
 * own-gateway.mjs — 텔레그램 단일 채널 수신기(우리가 getUpdates 를 소유).
 *
 * 왜 필요한가(2026-12-06 승인):
 *   goose 기본 게이트웨이는 "폴링 → 턴 실행 → 폴링" 을 **직렬화**한다. 그래서 턴이 도는 동안
 *   새 메시지("멈춰" 포함)를 읽지 못하고, 중단이 수 분 늦어진다. 우리가 수신기를 소유하면:
 *     - 폴링 루프는 **절대** 에이전트 턴에 막히지 않는다(에이전트는 자식 프로세스).
 *     - 그래서 "멈춰"는 오는 즉시(수백 ms) 실행된다.
 *     - 진행 상황을 메시지 편집으로 스트리밍할 수 있다.
 *
 * 설계 원칙:
 *   - 에이전트 실행은 `goose run -r --session-id <S> -t <text>` (자식 프로세스, 그룹 단위 종료 가능).
 *   - 제어(중단/재개/상태)는 **기존 controller.mjs CLI** 를 호출한다(단일 제어 경로 재사용).
 *   - 답변 텍스트는 sessions.db 의 assistant 메시지에서 읽는다(터미널 출력 파싱보다 결정적).
 *   - 텔레그램 제약: 4096자 분할, 편집 속도 제한 → 진행 메시지는 3초 간격 스냅샷.
 *   - 발신자는 userId 허용목록만 인정. 업데이트 offset 은 파일로 영속(재시작 시 중복 처리 방지).
 */
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';

export const OWN_GATEWAY_CONTRACT = 'goose-own-gateway/v1';
export const TELEGRAM_TEXT_LIMIT = 4_000;
export const ACK_TEXT = '📥 접수했습니다. 진행 상황은 이 메시지에서 계속 갱신됩니다.';
/** getUpdates 로 받을 업데이트 종류. 생략하면 텔레그램에 남은 예전 설정(["message"])이 적용된다. */
export const OWN_ALLOWED_UPDATES = Object.freeze(['message', 'edited_message', 'callback_query']);

/** 텔레그램 4096자 제한 분할(문단 경계 우선). */
/**
 * goose run stdout 에 섞이는 실행 로그(MCP transport 오류·확장 실패 경고 등)를 걷어낸다.
 * 사용자에게 보낼 답변 본문만 남긴다.
 */
export function stripAgentNoise(raw) {
  const text = String(raw ?? '');
  if (!text.trim()) return '';
  const drop = [
    /^\(node:\d+\)/u, /^\s+at\s/u, /Transport error/u, /^\s*errno:/u, /^\s*code:/u, /^\s*syscall:/u,
    /^\)\s*,?$/u, /^\s*\},?$/u, /continuing without it/u, /Hint: ask goose/u,
    /^Effective allowed directories/u, /^\s*\/root\//u, /ExperimentalWarning/u,
    /^Warning: Working directory differs/u, /Staying in current directory/u, /^\s*\^\s*$/u,
  ];
  return text.split('\n')
    .filter((line) => (line.trim() ? !drop.some((re) => re.test(line)) : true))
    .join('\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim();
}

/**
 * 턴 종료 표식 — 사용자 요구(2026-12-06): "텔레그램으로 말하면 작업이 끝난 건지 아닌지 모르겠다".
 * 답변 본문만 오면 진행 중인지 끝난 건지 알 수 없으므로, 항상 마지막 줄에 결과를 결정적으로 붙인다.
 */
export function turnFooter({ ok, durationMs = 0, cancelled = false, exitCode = null, nowMs = Date.now(), tzOffsetHours = 9 } = {}) {
  const seconds = Math.max(0, Math.round(Number(durationMs) || 0) / 1000);
  const durationText = seconds >= 60 ? `${Math.floor(seconds / 60)}분 ${Math.round(seconds % 60)}초` : `${Math.round(seconds)}초`;
  const at = new Date(Number(nowMs) + tzOffsetHours * 3600_000).toISOString().slice(11, 16);
  if (cancelled) return `⏹ 중단 ${durationText}`;
  if (ok) return `✅ 완료 ${durationText} · ${at}`;
  return `⚠️ 실패${exitCode === null ? '' : ` (code=${exitCode})`} ${durationText}`;
}

/**
 * 텔레그램 답변 계약 — 사용자 요구(2026-12-07): "작업이 완료되면 결과만 한글로 요약해서 보내줘".
 *
 * 왜 프롬프트로 넣나:
 *   - 게이트웨이는 goose 의 최종 답변을 **그대로** 방에 옮긴다. 모델이 영어로 길게 쓰면
 *     결과만 남기는 것은 서버 코드로 결정적으로 만들 수 없다(번역·요약은 모델 몫).
 *   - 그래서 턴을 띄울 때 이 계약을 사용자 메시지 뒤에 붙인다. 명령 해석(parseCommand)은
 *     **원문**으로 하고, 에이전트에 넘기는 텍스트에만 붙인다(제어 경로에 영향 없음).
 *   - 코드/명령/에러 원문은 번역하지 말라고 명시한다(한국어 강제가 기술 출력을 망가뜨리지 않게).
 */
export const TELEGRAM_REPLY_CONTRACT_MARKER = '[텔레그램 답변 형식 v1]';
export const TELEGRAM_REPLY_CONTRACT = [
  TELEGRAM_REPLY_CONTRACT_MARKER,
  '- 최종 답변은 한국어로 쓴다.',
  '- 실제 결과만 3~6줄로 요약한다. 과정·도구 호출·중간 로그·추측은 쓰지 않는다.',
  '- 끝난 것 / 안 된 것(있으면 이유) / 다음에 할 것만 남긴다.',
  '- 단순 질문이면 질문에 대한 답만 쓴다. 인사말·서론·마무리 인사는 쓰지 않는다.',
  '- 코드·명령·파일 경로·에러 원문은 그대로 둔다(번역 금지).',
].join('\n');

/** 사용자 메시지 뒤에 텔레그램 답변 계약을 붙인다(이미 붙어 있으면 중복하지 않는다). */
export function buildTelegramTurnPrompt(text) {
  const body = String(text ?? '').trim();
  if (!body) return body;
  if (body.includes(TELEGRAM_REPLY_CONTRACT_MARKER)) return body;
  return `${body}\n\n${TELEGRAM_REPLY_CONTRACT}`;
}

/**
 * 텔레그램 표시용 정리 — 사용자 요구(2026-12-06): "양식 정리해줘. 보기 어지러워. 결과만 나오게."
 *
 * 실측 문제: 답변에 `**굵게**`, ```코드펜스```, 빈 줄 3~4개, `- ` 불릿, 표 파이프가 그대로 나가
 * 텔레그램(일반 텍스트)에서는 기호가 전부 노출돼 읽기 어렵다. 진행 스냅샷도 3초마다 본문 일부를
 * 갈아끼워 화면이 어지러웠다.
 *
 * 규칙: 마크다운 기호를 **텔레그램이 읽기 좋은 평문**으로 바꾸고, 길면 잘라서 한 화면에 담는다.
 */
export function formatTelegramText(raw, { maxChars = 3_400 } = {}) {
  let text = String(raw ?? '');
  if (!text.trim()) return '';
  text = text.replace(/\r\n/gu, '\n');
  // 코드펜스는 내용만 남긴다(펜스 기호가 그대로 보이면 지저분하다).
  text = text.replace(/^\s*```[\w-]*\s*$/gmu, '');
  // 굵게/기울임/인라인 코드 기호 제거 — 별표·백틱이 글자로 노출되지 않게.
  text = text.replace(/\*\*([^*\n]+)\*\*/gu, '$1');
  text = text.replace(/__(.+?)__/gu, '$1');
  text = text.replace(/`([^`\n]+)`/gu, '$1');
  // 제목 기호 제거, 불릿 통일.
  text = text.replace(/^\s{0,3}#{1,6}\s*/gmu, '');
  text = text.replace(/^\s*[-*+]\s+/gmu, '• ');
  // 표 파이프 → 가운뎃점(파이프가 그대로 보이면 표가 깨져 보인다).
  text = text.split('\n').map((line) => {
    if (!line.includes('|')) return line;
    const cells = line.split('|').map((cell) => cell.trim()).filter(Boolean);
    if (cells.length < 2) return line;
    if (cells.every((cell) => /^:?-{2,}:?$/u.test(cell))) return '';   // |---|---| 구분선 제거
    return cells.join(' · ');
  }).join('\n');
  // 빈 줄 정리(최대 1줄), 앞뒤 공백 제거, 자동 줄바꿈 폭 제거(텔레그램이 알아서 감싼다).
  text = text.replace(/\n{3,}/gu, '\n\n').replace(/[ \t]+$/gmu, '').trim();
  if (text.length > maxChars) {
    const cut = text.slice(0, maxChars);
    const at = Math.max(cut.lastIndexOf('\n'), Math.floor(maxChars * 0.8));
    text = `${cut.slice(0, at).trim()}\n\n… (길어서 ${text.length - at}자 생략 · 전문은 서버 로그)`;
  }
  return text;
}

export function splitMessage(text, limit = TELEGRAM_TEXT_LIMIT) {
  const body = String(text ?? '').trim();
  if (!body) return [];
  if (body.length <= limit) return [body];
  const out = [];
  let rest = body;
  while (rest.length > limit) {
    let cut = rest.lastIndexOf('\n', limit);
    if (cut < limit * 0.5) cut = rest.lastIndexOf(' ', limit);
    if (cut < limit * 0.5) cut = limit;
    out.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) out.push(rest);
  return out;
}

/** 텔레그램 update → 정규화된 레코드(메시지/콜백). */
export function normalizeOwnUpdate(update) {
  const message = update?.message ?? update?.edited_message ?? null;
  if (message) {
    const text = String(message.text ?? message.caption ?? '').trim();
    if (!text) return null;
    const userId = message.from?.id !== undefined ? String(message.from.id) : null;
    const chatId = message.chat?.id !== undefined ? String(message.chat.id) : null;
    if (!userId || !chatId) return null;
    return {
      updateId: Number(update.update_id), messageId: Number(message.message_id),
      kind: 'message', text, userId, chatId, edited: Boolean(update.edited_message),
      // 봇이 보낸 메시지는 절대 작업 지시로 취급하지 않는다(자기 보고가 자기 입력이 되는 루프 방지).
      isBot: message.from?.is_bot === true,
      senderName: String(message.from?.username ?? message.from?.first_name ?? ''),
    };
  }
  const callback = update?.callback_query ?? null;
  if (callback) {
    return {
      updateId: Number(update.update_id), messageId: Number(callback.message?.message_id ?? 0),
      kind: 'callback', text: String(callback.data ?? ''), userId: String(callback.from?.id ?? ''),
      chatId: String(callback.message?.chat?.id ?? ''), callbackId: String(callback.id ?? ''),
      isBot: callback.from?.is_bot === true,
      senderName: String(callback.from?.username ?? ''),
    };
  }
  return null;
}

/** 라우팅: 제어(즉시) / 상태(즉시) / 작업(에이전트 턴). */
export function routeOwnMessage(parsed, { classifyControl } = {}) {
  if (!parsed) return { route: 'ignore', reason: 'EMPTY' };
  const control = classifyControl?.(parsed) ?? null;
  if (control) return { route: 'control', control };
  if (['status', 'tasks', 'help', 'queue'].includes(parsed.kind)) return { route: 'status', command: parsed.kind };
  if (parsed.executable === false) return { route: 'agent' };
  return { route: 'agent' };
}

/** getUpdates offset 영속(원자적 쓰기). */
export function loadOffset(path) {
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8'));
    const value = Number(raw?.offset ?? 0);
    return Number.isFinite(value) && value > 0 ? value : 0;
  } catch { return 0; }
}

/**
 * 세션 DB 에서 지정 세션의 assistant 텍스트를 읽는다(스트리밍/최종 답변의 정본).
 * @returns {{id:number, text:string}|null}
 */
export function readAssistantMessages(db, sessionId, { afterId = 0, limit = 40, latest = false } = {}) {
  if (!db || !sessionId) return [];
  try {
    // latest: 진행 중 질문에 답할 때 쓰는 "최근" 문맥(가장 최신 N개). 기본은 afterId 이후 오래된 순.
    const order = latest ? 'desc' : 'asc';
    const rows = db.prepare(`select id, content_json from messages where session_id = ? and role = 'assistant' and id > ? order by id ${order} limit ?`)
      .all(String(sessionId), Number(afterId) || 0, Number(limit) || 40);
    if (latest) rows.reverse();
    const out = [];
    for (const row of rows) {
      let parts = [];
      try { parts = JSON.parse(row.content_json); } catch { parts = []; }
      const texts = (Array.isArray(parts) ? parts : [])
        .filter((part) => part?.type === 'text' && typeof part.text === 'string')
        .map((part) => part.text);
      if (texts.length === 0) continue;
      out.push({ id: Number(row.id), text: texts.join('\n').trim() });
    }
    return out;
  } catch { return []; }
}

/** 마지막 assistant 텍스트(진행 스냅샷/최종 답변). */
export function lastAssistantText(db, sessionId, { afterId = 0 } = {}) {
  const list = readAssistantMessages(db, sessionId, { afterId });
  return list.length > 0 ? list[list.length - 1] : null;
}

export function createTelegramApi({ token, fetchImpl = globalThis.fetch, baseUrl = 'https://api.telegram.org' } = {}) {
  const call = async (method, payload = {}, { timeoutMs = 25_000 } = {}) => {
    let signal = null;
    try { signal = AbortSignal.timeout(timeoutMs); } catch { signal = null; }
    try {
      const response = await fetchImpl(`${baseUrl}/bot${token}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        ...(signal ? { signal } : {}),
      });
      const body = await response.json();
      if (body?.ok === true) return { ok: true, result: body.result };
      return { ok: false, errorCode: Number(body?.error_code ?? 0), description: String(body?.description ?? 'API_ERROR') };
    } catch (error) {
      return { ok: false, errorCode: 0, description: String(error?.code ?? error?.message ?? 'NETWORK_ERROR').slice(0, 120) };
    }
  };
  return {
    getMe: () => call('getMe', {}, { timeoutMs: 10_000 }),
    // allowed_updates 를 명시한다: 생략하면 예전에 설정된 ["message"] 가 그대로 남아
    // 편집 메시지(edited_message)·버튼 콜백(callback_query)이 영영 배달되지 않는다(실측 2026-12-06).
    getUpdates: ({ offset = 0, timeoutSec = 20, limit = 50 } = {}) => call('getUpdates', { offset, timeout: Math.max(0, timeoutSec), limit, allowed_updates: OWN_ALLOWED_UPDATES }, { timeoutMs: (timeoutSec + 10) * 1000 }),
    sendMessage: (chatId, text, { replyTo = null } = {}) => call('sendMessage', { chat_id: chatId, text, ...(replyTo ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } } : {}) }),
    editMessage: (chatId, messageId, text) => call('editMessageText', { chat_id: chatId, message_id: messageId, text }),
    answerCallback: (callbackId, text = '') => call('answerCallbackQuery', { callback_query_id: callbackId, ...(text ? { text } : {}) }),
    // "입력 중…" 표시 — 텔레그램은 1회 호출로 약 5초만 유지되므로 주기적으로 다시 부른다.
    sendChatAction: (chatId, action = 'typing') => call('sendChatAction', { chat_id: chatId, action }),
    pinChatMessage: (chatId, messageId, { silent = true } = {}) => call('pinChatMessage', { chat_id: chatId, message_id: messageId, disable_notification: silent }),
  };
}

/**
 * 수신기 본체.
 *
 * @param {object} options
 * @param {object} options.api                     텔레그램 API(주입)
 * @param {string[]} options.allowedUserIds        상태를 바꿀 수 있는 사용자
 * @param {string} options.sessionId               에이전트가 이어갈 세션
 * @param {(text:string)=>Promise<{ok:boolean,text:string}>} options.runControl    controller CLI 호출
 * @param {(args:{children:object})=>object} options.spawnAgent    에이전트 자식 프로세스 실행
 * @param {(sinceId:number)=>Array} options.readAgentMessages      세션 DB assistant 메시지
 * @param {()=>number} [options.agentMessageCursor]                현재 커서(턴 시작 시점)
 * @param {Function} [options.log]
 * @param {()=>number} [options.now]
 * @param {number} [options.streamIntervalMs]
 * @param {number} [options.pollTimeoutSec]
 */
export function createOwnGateway({
  api,
  allowedUserIds = [],
  botUserId = null,
  sessionId = null,
  classifyControl = () => null,
  runControl = null,
  spawnAgent = null,
  readAgentMessages = null,
  agentMessageCursor = null,
  log = async () => {},
  now = () => Date.now(),
  streamIntervalMs = 8_000,
  pollTimeoutSec = 20,
  maxQueue = 20,
  onOffset = null,
  // 작업 중 질문 병렬 응답(Codex/Claude 처럼 "작업하면서 말 걸기").
  spawnConsult = null,
  readConsultContext = null,
  canRunConsult = null,
  consultMinChars = 5,
  // 채널 미러(터미널 ↔ 텔레그램) + 진행 배너 + 실행자 단일화(lease).
  onMirror = null,
  acquireWorkLease = null,
  releaseWorkLease = null,
  leaseRetryMs = 15_000,
  typingIntervalMs = 4_000,
} = {}) {
  const queue = [];
  let turn = null;           // {startedAtMs, child, ackMessageId, chatId, text}
  let consult = null;        // 작업 중 질문에 병렬로 답하는 보조 턴
  let leaseBlockedUntilMs = 0;
  let typingTimer = null;
  let lastCursor = 0;
  let lastStreamAtMs = 0;
  let stopping = false;
  const stats = { received: 0, controls: 0, agentTurns: 0, consultTurns: 0, ignored: 0, errors: 0, streamEdits: 0 };
  // 백그라운드 작업 추적(테스트/종료 대기용) — 폴링을 막지 않으면서 완료를 기다릴 수 있게 한다.
  const pending = new Set();
  const track = (promise) => {
    const task = Promise.resolve(promise).catch(() => {}).finally(() => pending.delete(task));
    pending.add(task);
    return task;
  };
  const settle = async () => { while (pending.size > 0) await Promise.all([...pending]); };

  const isAllowed = (userId) => allowedUserIds.map(String).includes(String(userId ?? ''));

  /** 미러 기록(실행 아님, 표시 전용). 실패해도 수신 처리를 막지 않는다. */
  async function mirror(entry) {
    if (typeof onMirror !== 'function') return;
    try { await onMirror({ channel: 'telegram', ...entry }); } catch { /* ignore */ }
  }

  /** 타이핑 표시(텔레그램 제약: 1회 약 5초 유지 → 3초 간격 재호출). */
  async function sendTyping(chatId) {
    if (!chatId || typeof api.sendChatAction !== 'function') return;
    try { await api.sendChatAction(chatId, 'typing'); } catch { /* ignore */ }
  }

  /**
   * 작업이 도는 동안 "입력 중…" 을 유지한다.
   * 텔레그램의 typing 은 **1회 호출로 약 5초**만 유지되는데, long-poll(최대 20초)이 도는 동안
   * 폴링 루프에서만 재호출하면 5초 뒤 표시가 사라진다(실측 2026-12-06 사용자 지적).
   * 그래서 폴링과 무관한 전용 타이머로 4초마다 보낸다. 답변이 도착(턴 종료)하면 즉시 멈춘다.
   */
  function startTyping(chatId) {
    stopTyping();
    if (!chatId || typeof api.sendChatAction !== 'function') return null;
    void sendTyping(chatId);
    const timer = setInterval(() => { void sendTyping(chatId); }, Math.max(50, Number(typingIntervalMs) || 4_000));
    timer.unref?.();
    typingTimer = timer;
    return timer;
  }

  function stopTyping() {
    if (!typingTimer) return;
    clearInterval(typingTimer);
    typingTimer = null;
  }

  /** 작업 중 질문인가? (짧은 잡담/감탄은 병렬 턴을 띄우지 않는다 — 자원 낭비 방지) */
  function isConsultable(record, parsed) {
    if (parsed?.executable === false) return false;
    if (parsed?.kind !== 'chat') return false;
    const text = String(record?.text ?? '').trim();
    if (text.length < consultMinChars && !/[?？]/u.test(text)) return false;
    return true;
  }

  async function send(chatId, text, options = {}) {
    for (const part of splitMessage(text)) {
      const sent = await api.sendMessage(chatId, part, options);
      if (!sent?.ok) { stats.errors += 1; await log({ event: 'OWN_SEND_FAILED', chatId, description: sent?.description ?? null }); }
    }
    return true;
  }

  /** 제어 명령은 폴링 루프에서 즉시 실행한다(에이전트 턴과 무관). */
  async function handleControl(record, control) {
    stats.controls += 1;
    const started = now();
    // 제어(멈춰/이어서)도 실제로 작업이 있으면 시간이 걸린다 → 처리하는 동안 "입력 중…" 유지.
    if (control === 'stop' || control === 'resume' || control === 'reorder') startTyping(record.chatId);
    // 진행 중인 에이전트 자식이 있으면 먼저 그룹 종료(우리가 띄운 프로세스이므로 확실히 멈춘다).
    if (control === 'stop' && turn?.child) {
      try { turn.child.kill('SIGTERM'); } catch { /* ignore */ }
      turn.cancelled = true;
    }
    // 작업 중 질문 보조 턴도 함께 정리한다(중단 후 뒤늦은 답변이 날아오면 혼란).
    if (control === 'stop' && consult?.child) {
      try { consult.child.kill('SIGTERM'); } catch { /* ignore */ }
    }
    let result = { ok: true, text: '' };
    try { result = await runControl({ text: record.text, control }); } catch (error) { result = { ok: false, text: `⚠️ 제어 실행 실패: ${String(error?.code ?? error?.message ?? 'UNKNOWN').slice(0, 80)}` }; }
    const elapsedMs = now() - started;
    await log({ event: 'OWN_CONTROL', control, ok: result?.ok !== false, elapsedMs, text: String(record.text).slice(0, 80) });
    await mirror({ kind: 'control', text: `${control}: ${String(record.text).slice(0, 120)}`, meta: { ok: result?.ok !== false, elapsedMs } });
    // 작업 턴이 아직 살아 있으면 타이핑을 계속 유지하고, 아니면 멈춘다.
    if (turn?.chatId) startTyping(turn.chatId); else stopTyping();
    const controlText = formatTelegramText(String(result?.text ?? '').trim());
    await send(record.chatId, controlText || (result?.ok ? '✅ 처리했습니다.' : '⚠️ 처리하지 못했습니다.'), { replyTo: record.messageId });
    return result;
  }

  async function handleStatus(record, command) {
    try {
      const result = await runControl({ text: record.text, control: command });
      await send(record.chatId, result?.text || '(내용 없음)', { replyTo: record.messageId });
    } catch (error) {
      await send(record.chatId, `⚠️ 상태 조회 실패: ${String(error?.code ?? error?.message ?? 'UNKNOWN').slice(0, 80)}`, { replyTo: record.messageId });
    }
  }

  /**
   * 작업 중 질문 병렬 응답 — Codex/Claude 처럼 "작업하면서 말 걸기".
   *
   * 진행 중인 작업(턴)은 그대로 두고, **별도 세션**의 보조 에이전트가 답한다.
   * 같은 세션을 동시에 두 프로세스가 만지면 기록이 깨지므로 세션을 절대 공유하지 않는다.
   * 답변은 진행 메시지 편집으로 스트리밍되고, 4000자 분할 전송된다.
   */
  function consultContext() {
    try {
      if (typeof readConsultContext === 'function') return String(readConsultContext() ?? '').slice(-3_000);
      const messages = readAgentMessages?.(0) ?? [];
      const tail = messages.slice(-4).map((entry) => String(entry.text ?? '')).filter(Boolean);
      return tail.join('\n---\n').slice(-3_000);
    } catch { return ''; }
  }

  async function handleConsult(record) {
    stats.consultTurns += 1;
    const startedAtMs = now();
    const ack = await api.sendMessage(record.chatId, '💬 확인 중입니다… (진행 중인 작업은 계속 돌아갑니다)', { replyTo: record.messageId });
    const messageId = ack?.ok ? Number(ack.result?.message_id ?? 0) : 0;
    consult = { startedAtMs, chatId: record.chatId, messageId, question: record.text, child: null };
    startTyping(record.chatId);   // 질문에 답하는 동안에도 "입력 중…" 유지
    await log({ event: 'OWN_CONSULT_START', text: String(record.text).slice(0, 120) });
    try {
      consult.child = spawnConsult({ text: buildTelegramTurnPrompt(record.text), context: consultContext(), onExit: (code, info) => { track(finishConsult(code, info)); } });
    } catch (error) {
      await log({ event: 'OWN_CONSULT_SPAWN_FAILED', error: String(error?.code ?? error?.message ?? 'UNKNOWN').slice(0, 120) });
      await finishConsult(1, { stdout: '', stderr: '' });
    }
  }

  async function finishConsult(code, info = {}) {
    const snapshot = consult;
    consult = null;
    if (!snapshot) return;
    const elapsedMs = now() - snapshot.startedAtMs;
    const answer = String(info?.stdout ?? '').trim();
    const ok = code === 0 && answer.length > 0;
    await log({ event: 'OWN_CONSULT_DONE', ok, code, durationMs: elapsedMs, chars: answer.length });
    if (snapshot.messageId) {
      try { await api.editMessage(snapshot.chatId, snapshot.messageId, ok ? `💬 답변 (${Math.round(elapsedMs / 1000)}초)` : '⚠️ 답변 실패'); } catch { /* ignore */ }
    }
    // 작업 턴이 아직 돌고 있으면 타이핑을 계속 유지하고, 아니면 멈춘다.
    if (turn?.chatId) startTyping(turn.chatId); else stopTyping();
    if (ok) await send(snapshot.chatId, answer, { replyTo: null });
    else await send(snapshot.chatId, `⚠️ 질문에 답하지 못했습니다(code=${code}). 작업은 계속 진행 중입니다.`, { replyTo: null });
  }

  /** 다음 작업 실행(한 번에 하나). */
  async function pump() {
    if (turn || queue.length === 0 || stopping) return;
    if (now() < leaseBlockedUntilMs) return;
    // 실행자 단일화: 다른 채널(PC 셸)이 실제로 작업 중이면 여기서 시작하지 않는다(중복 작업 차단).
    if (typeof acquireWorkLease === 'function') {
      let lease = { ok: true };
      try { lease = acquireWorkLease({ label: queue[0].text }) ?? { ok: true }; } catch { lease = { ok: true }; }
      if (lease?.ok !== true) {
        leaseBlockedUntilMs = now() + leaseRetryMs;
        await log({ event: 'OWN_TURN_LEASE_BLOCKED', holder: lease?.holder ?? null, retryMs: leaseRetryMs });
        await mirror({ kind: 'blocked', text: `다른 채널 작업 중(${lease?.holder ?? '?'}) → 대기: ${String(queue[0].text).slice(0, 80)}` });
        return;
      }
    }
    const item = queue.shift();
    const startedAtMs = now();
    lastCursor = Number(agentMessageCursor?.() ?? lastCursor) || lastCursor;
    const ack = await api.sendMessage(item.chatId, ACK_TEXT, { replyTo: item.messageId });
    const ackMessageId = ack?.ok ? Number(ack.result?.message_id ?? 0) : 0;
    turn = { startedAtMs, text: item.text, chatId: item.chatId, ackMessageId, child: null, cancelled: false, cursor: lastCursor };
    stats.agentTurns += 1;
    await log({ event: 'OWN_TURN_START', chatId: item.chatId, text: String(item.text).slice(0, 120), sessionId, queue: queue.length });
    await mirror({ kind: 'task', text: `작업 시작: ${item.text}`, meta: { sessionId } });
    startTyping(item.chatId);
    let child = null;
    try {
      // 에이전트에는 답변 계약을 붙여 넘긴다(원문 item.text 는 미러·로그에 그대로 보존).
      child = spawnAgent({ text: buildTelegramTurnPrompt(item.text), sessionId, onExit: (code, info) => { track(handleTurnExit(code, info)); } });
      if (child && typeof child === 'object') turn.child = child;
    } catch (error) {
      await log({ event: 'OWN_TURN_SPAWN_FAILED', error: String(error?.code ?? error?.message ?? 'UNKNOWN').slice(0, 120) });
      await finishTurn({ ok: false, text: `⚠️ 작업을 시작하지 못했습니다: ${String(error?.code ?? error?.message ?? 'UNKNOWN').slice(0, 80)}` });
    }
  }

  async function handleTurnExit(code, info = {}) {
    if (!turn) return;
    const snapshot = turn;
    const elapsedMs = now() - snapshot.startedAtMs;
    // 최종 답변: 세션 DB 의 assistant 텍스트(없으면 정직하게 실패 보고).
    // 최종 답변: goose run 의 **stdout**(결정적) 우선, 없으면 세션 DB 의 assistant 텍스트.
    // 실측(2026-12-06): DB 기록이 누락된 턴이 있어 DB 만 믿으면 "응답 본문이 비어 있습니다" 로 나갔다.
    let finalText = stripAgentNoise(String(info?.stdout ?? ''));
    if (!finalText) {
      try {
        const messages = readAgentMessages?.(snapshot.cursor) ?? [];
        finalText = messages.length > 0 ? messages[messages.length - 1].text : '';
      } catch { finalText = ''; }
    }
    if (snapshot.cancelled) {
      await finishTurn({ ok: true, text: '⏹ 멈췄습니다. (이어서 하려면 "이어서 해")', elapsedMs });
      return;
    }
    if (code !== 0 && !finalText) {
      await finishTurn({ ok: false, text: `⚠️ 작업이 비정상 종료했습니다(code=${code}). 로그를 확인해 주세요.`, elapsedMs, exitCode: code });
      return;
    }
    await finishTurn({ ok: true, text: finalText || '✅ 작업이 끝났습니다. (응답 본문이 비어 있습니다)', elapsedMs });
  }

  async function finishTurn({ ok, text, elapsedMs = null, exitCode = null }) {
    const snapshot = turn;
    turn = null;
    const duration = elapsedMs ?? (snapshot ? now() - snapshot.startedAtMs : 0);
    try { await log({ event: 'OWN_TURN_DONE', ok, durationMs: duration, chars: String(text ?? '').length }); } catch { /* ignore */ }
    stopTyping();
    // 실행자 리스 해제 + 미러 기록(다른 채널이 이어받을 수 있게 즉시 풀어준다).
    if (typeof releaseWorkLease === 'function') { try { releaseWorkLease(); } catch { /* ignore */ } }
    await mirror({ kind: ok ? 'done' : 'failed', text: `${ok ? '작업 완료' : '작업 종료(비정상)'}: ${String(snapshot?.text ?? '').slice(0, 120)} (${Math.round(duration / 1000)}초)` });
    if (snapshot?.chatId) {
      // 요청 1건 = 메시지 1건. 접수 메시지를 **최종 답변으로 편집**해 새 메시지를 만들지 않는다.
      // (사용자 지적 2026-12-06: 접수 + 답변이 2건씩 와서 어느 쪽이 답인지 헷갈린다)
      // 결과 표식: 사용자가 텔레그램에서 "끝났는지"를 본문 해석 없이 알 수 있게 항상 붙인다.
    const cancelled = snapshot?.cancelled === true;
    const footer = turnFooter({ ok, durationMs: duration, cancelled, exitCode: cancelled ? null : exitCode });
    const bodyText = formatTelegramText(String(text ?? '').trim());
    const withFooter = bodyText ? `${bodyText}\n\n${footer}` : footer;
    const parts = splitMessage(withFooter);
      if (snapshot.ackMessageId) {
        if (parts.length > 0) {
          try { await api.editMessage(snapshot.chatId, snapshot.ackMessageId, parts[0]); }
          catch { await send(snapshot.chatId, parts[0]); }
        } else {
          try { await api.editMessage(snapshot.chatId, snapshot.ackMessageId, ok ? '✅ 완료' : '⚠️ 종료'); } catch { /* ignore */ }
        }
      } else if (parts.length > 0) {
        await send(snapshot.chatId, parts[0]);
      }
      for (const extra of parts.slice(1)) await send(snapshot.chatId, extra);
    }
    track(pump());
  }

  /** 진행 표시 — 한 줄 상태만 갱신한다(본문 미리보기를 갈아끼우면 화면이 어지럽다). */
  async function streamTick() {
    if (!turn || !turn.ackMessageId) return;
    if (now() - lastStreamAtMs < streamIntervalMs) return;
    lastStreamAtMs = now();
    const elapsed = Math.round((now() - turn.startedAtMs) / 1000);
    const edited = await api.editMessage(turn.chatId, turn.ackMessageId, `⏳ 작업 중 · ${elapsed}초`);
    if (edited?.ok) stats.streamEdits += 1;
  }

  async function handleRecord(record) {
    stats.received += 1;
    if (!record) return;
    // 자기 자신(봇)이 보낸 메시지·다른 봇 메시지는 사용자 지시가 아니다 → 무시(무한 루프 방지).
    if (record.isBot === true || String(record.userId) === String(botUserId ?? '')) {
      stats.ignored += 1;
      await log({ event: 'OWN_IGNORED_BOT', userId: record.userId, sender: record.senderName ?? null, text: String(record.text ?? '').slice(0, 60) });
      return;
    }
    if (!isAllowed(record.userId)) {
      stats.ignored += 1;
      await log({ event: 'OWN_IGNORED_SENDER', userId: record.userId, chatId: record.chatId });
      return;
    }
    if (record.kind === 'callback') {
      try { await api.answerCallback(record.callbackId, '처리했습니다'); } catch { /* ignore */ }
      return;
    }
    const parsed = parseOwnText(record.text);
    const control = classifyControl(parsed);
    // 채널 왕복 이력: 폰/PC 텔레그램에서 온 발화를 그대로 남긴다(터미널에서 tail 로 보인다).
    await mirror({ kind: 'inbound', text: record.text, meta: { messageId: record.messageId, control: control ?? null, kind: parsed?.kind ?? null } });
    if (control) { track(handleControl(record, control)); return; }
    if (['status', 'tasks', 'help', 'queue'].includes(parsed?.kind)) { track(handleStatus(record, parsed.kind)); return; }
    // 작업 중 질문은 큐에 쌓아두지 않고 **즉시** 병렬 보조 턴으로 답한다(작업은 계속 진행).
    if (turn && typeof spawnConsult === 'function' && !consult && isConsultable(record, parsed)) {
      if (canRunConsult === null || canRunConsult() === true) { track(handleConsult(record)); return; }
      await log({ event: 'OWN_CONSULT_SKIPPED', reason: 'RESOURCE_GUARD' });
    }
    if (queue.length >= maxQueue) {
      await send(record.chatId, '⚠️ 대기 중인 요청이 너무 많습니다. 현재 작업이 끝난 뒤 다시 보내주세요.', { replyTo: record.messageId });
      return;
    }
    queue.push(record);
    track(pump());
  }

  /** 한 번 폴링하고 처리한다(테스트/--once 용). */
  async function pollOnce({ offset = 0, timeoutSec = 0 } = {}) {
    const response = await api.getUpdates({ offset, timeoutSec });
    if (!response?.ok) {
      if (Number(response?.errorCode) === 409) {
        await log({ event: 'OWN_POLL_CONFLICT', description: response.description ?? null });
        return { ok: false, conflict: true, handled: 0, offset };
      }
      stats.errors += 1;
      await log({ event: 'OWN_POLL_ERROR', description: response?.description ?? null });
      return { ok: false, conflict: false, handled: 0, offset };
    }
    const updates = Array.isArray(response.result) ? response.result : [];
    let nextOffset = offset;
    for (const update of updates) {
      const record = normalizeOwnUpdate(update);
      nextOffset = Math.max(nextOffset, Number(update.update_id) + 1);
      if (!record || record.edited) continue;
      await handleRecord(record);
    }
    if (nextOffset !== offset) onOffset?.(nextOffset);
    return { ok: true, conflict: false, handled: updates.length, offset: nextOffset };
  }

  /** 상주 루프: 폴링은 절대 턴에 막히지 않는다. */
  async function run({ offset = 0 } = {}) {
    let current = offset;
    let backoffMs = 0;
    while (!stopping) {
      try {
        // 작업 중에는 짧게 폴링한다 → 진행 메시지 편집·중단 반응이 long-poll 에 묶이지 않는다.
        const result = await pollOnce({ offset: current, timeoutSec: turn ? 1 : pollTimeoutSec });
        if (result.ok) { current = result.offset; backoffMs = 0; }
        else if (result.conflict) { backoffMs = 2_000; }
        else { backoffMs = Math.min(15_000, Math.max(1_000, backoffMs * 2)); }
      } catch (error) {
        stats.errors += 1;
        await log({ event: 'OWN_LOOP_ERROR', error: String(error?.code ?? error?.message ?? 'UNKNOWN').slice(0, 120) });
        backoffMs = Math.min(15_000, Math.max(1_000, backoffMs * 2));
      }
      await streamTick();
      if (backoffMs > 0) await new Promise((done) => setTimeout(done, backoffMs));
      else await new Promise((done) => setTimeout(done, 200));
    }
    await log({ event: 'OWN_GATEWAY_STOP', ...stats });
  }

  return {
    contract: OWN_GATEWAY_CONTRACT,
    pollOnce,
    run,
    stop: () => {
      stopping = true;
      stopTyping();
      // 우리가 띄운 자식은 우리가 확실히 정리한다(고아 프로세스 금지).
      try { turn?.child?.kill('SIGTERM'); } catch { /* ignore */ }
      try { consult?.child?.kill('SIGTERM'); } catch { /* ignore */ }
    },
    stats: () => ({ ...stats, queue: queue.length, turnAlive: Boolean(turn), consultAlive: Boolean(consult) }),
    /** 테스트/점검용: 진행 스트리밍·배너 갱신을 한 번 돌린다(폴링 루프가 주기적으로 호출). */
    tick: () => streamTick(),
    queueLength: () => queue.length,
    /** 백그라운드(제어 실행·턴 진행)가 모두 끝날 때까지 대기 — 테스트/종료용. */
    settle,
  };
}

/**
 * 텍스트 파싱 훅(주입 가능) — 기본은 commands.mjs 의 parseCommand 를 쓴다.
 * (테스트에서 파서를 갈아끼우지 않고도 동작을 검증할 수 있게 분리)
 */
let parseOwnText = (text) => ({ kind: 'chat', arg: text, raw: text, executable: true });
export function setOwnTextParser(fn) { parseOwnText = typeof fn === 'function' ? fn : parseOwnText; }

/** goose run 자식 프로세스 기본 구현(그룹 종료 가능하게 detached). */
export function spawnGooseAgent({ text, sessionId = null, gooseBin = '/root/.local/bin/goose', cwd = '/root', env = {}, onExit = null, logPath = null, maxTurns = null, resume = true } = {}) {
  // --max-turns: 게이트웨이와 동일한 상한을 둔다(무한 도구 루프 방지).
  const limit = String(maxTurns ?? process.env.GOOSE_OWN_MAX_TURNS ?? '200');
  // sessionId 가 없으면 세션을 이어붙이지 않는다(-r/--session-id 생략) → 질문용 임시 세션.
  const resumeArgs = sessionId ? ['-r', '--session-id', String(sessionId)] : [];
  // 세션에 저장된 확장 목록(enabled_extensions)은 새 확장을 자동으로 반영하지 않는다.
  // 그래서 MCP 확장은 `--with-extension` 으로 매 실행마다 주입한다(환경변수로 on/off).
  const extraExtensions = String(process.env.GOOSE_OWN_EXTRA_EXTENSIONS ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .flatMap((spec) => ['--with-extension', spec]);
  const args = ['run', ...resumeArgs, '-t', String(text), '-q', '--max-turns', limit, ...extraExtensions];
  const child = spawn(gooseBin, args, { cwd, env: { ...process.env, GOOSE_MODE: 'auto', ...env }, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', (chunk) => { stdout += chunk.toString(); });
  child.stderr?.on('data', (chunk) => { stderr += chunk.toString(); });
  child.on('exit', (code, signal) => { onExit?.(code ?? (signal ? 143 : 1), { stdout, stderr }); });
  child.on('error', () => { onExit?.(1, { stdout, stderr }); });
  return child;
}
