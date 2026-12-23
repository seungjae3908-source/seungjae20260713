/**
 * receive-loop.mjs — 텔레그램 수신 즉시 접수 응답 파이프라인(2초 SLA).
 *
 * 실제 버그(2026-12-06 휴대폰 테스트):
 *   수신 루프가 `for (update) { await handleMessage(...) }` 로 직렬 처리였고, 접수 응답 개념이
 *   아예 없었다. 첫 메시지가 느린 답변(무료 Gemini, 최대 90초)에 걸리면 나머지 메시지는
 *   그 뒤에서 기다렸고, 사용자는 "작업만 진행되고 답이 없다"고 느꼈다.
 *
 * 이 모듈의 계약:
 *   1) 수신 루프는 네트워크 발송/느린 답변을 기다리지 않는다(즉시 다음 update 로 넘어간다).
 *   2) 모든 메시지는 수신 직후 접수 응답을 보낸다.
 *      - 질문  : "📥 접수" 즉시 → 실제 답변은 백그라운드에서 두 번째 메시지로.
 *      - 작업지시: 큐에 먼저 저장(내구성) → 저장 결과를 즉시 접수 응답으로.
 *      - 제어명령(/status /stop /resume /new): 대기열을 거치지 않고 즉시 실행.
 *        900ms 안에 끝나지 않으면 "⏳ 실행 중" 중간 응답을 먼저 보낸다(가짜 완료 응답 금지 —
 *        완료 응답은 실제 결과가 나온 뒤에만 간다).
 *   3) 발송 실패는 절대 루프를 죽이지 않는다(항상 try/catch, 실패는 로그로만).
 *   4) 수신/분류/큐저장/접수발송/최종발송 시각을 모두 남긴다(어디가 느린지 실측).
 */
import { parseCommand, classifyIntent, detectStopIntent, detectResumeIntent, detectReorderIntent } from './commands.mjs';

export const RECEIVE_CONTRACT = 'goose-gateway-receive-pipeline/v1';
export const ACK_SLA_MS = 2_000;

const COMMAND_KINDS = new Set(['stop', 'status', 'resume', 'help', 'tasks', 'newgoal']);

/** 접수/중간 응답 — 레코드 체인에만 넣고 채팅 체인(느린 답변) 뒤에 세우지 않는다. */
const ACK_EVENTS = new Set(['ACK_SENT', 'INTERIM_ACK']);

const INTERIM_ACK = {
  stop: '⏳ /stop 실행 중 — 자식 프로세스 종료를 실제로 확인하고 있습니다.',
  switch: '⏳ 우선순위 변경 처리 중 — 기존 작업을 안전하게 보류하고 새 작업을 확인하고 있습니다.',
  resume: '⏳ /resume 실행 중 — 체크포인트와 잔여 프로세스를 확인하고 있습니다.',
  newgoal: '⏳ 새 작업 전환 처리 중 — 기존 작업 중단을 확인하고 있습니다.',
  status: '⏳ 실제 프로세스와 대조해 상태를 만드는 중입니다.',
  tasks: '⏳ 작업 큐를 읽는 중입니다.',
  reorder: '⏳ 대기 순서를 조정하는 중입니다(진행 중 작업은 그대로).',
  help: '⏳ 도움말을 준비하는 중입니다.',
};

// 질문 접수 문구: 답변 주체가 "작업 세션(나)"임을 분명히 한다 — 무료 AI 가 대신 답하지 않는다.
const QUESTION_ACK = '📥 접수했습니다. 이 질문은 제가 직접 확인해서 답변드립니다. (진행 중 작업은 계속 실행됩니다)';

/**
 * @param {object} options
 * @param {(args:{text:string,userId:string,chatId:string,transport:string,mark:Function}) => Promise<object>} options.handle  handleMessage
 * @param {(chatId:string, text:string) => Promise<{ok:boolean,status:number,description?:string}>} options.send
 * @param {(entry:object) => Promise<any>} [options.log]  appendCommandLog
 * @param {() => number} [options.now]
 * @param {string} [options.transport]
 * @param {number} [options.interimAckMs]  제어명령 중간 응답까지의 시간
 * @param {number} [options.maxConcurrent] 느린 답변 동시 처리 수(수신 루프와 분리)
 */
export function createReceivePipeline({
  handle,
  send,
  log = null,
  now = () => Date.now(),
  transport = 'unknown',
  interimAckMs = 900,
  maxConcurrent = 4,
  onEvent = null,
} = {}) {
  if (typeof handle !== 'function') throw new Error('RECEIVE_PIPELINE_HANDLE_REQUIRED');
  if (typeof send !== 'function') throw new Error('RECEIVE_PIPELINE_SEND_REQUIRED');

  const stats = {
    contract: RECEIVE_CONTRACT,
    received: 0,
    questions: 0,
    instructions: 0,
    commands: 0,
    acks: 0,
    answers: 0,
    sendFailures: 0,
    handleErrors: 0,
    sloViolations: 0,
    maxAckMs: 0,
  };

  // 진행 중인 발송(수신 루프와 무관하게 추적). drain() 이 종료 시 이들까지 기다린다.
  const inflightSends = new Set();

  /**
   * 채팅별 발송 직렬화(요구 6: 메시지 순서 보장).
   * 연속 메시지의 접수 응답이 서로 다른 비동기 경로에서 나가면 순서가 뒤집힐 수 있다.
   * 같은 채팅으로는 항상 먼저 접수한 메시지의 발송이 끝난 뒤 다음 발송을 시작한다.
   * (발송 자체는 transport 타임아웃으로 상한이 있어 무한 대기하지 않는다)
   */
  const sendChains = new Map();
  function enqueueSend(chatId, task) {
    const key = String(chatId ?? '');
    const previous = sendChains.get(key) ?? Promise.resolve();
    const next = previous.then(task, task);
    sendChains.set(key, next.then(() => {}, () => {}));
    return next;
  }

  // 진행 중인 작업(제어명령 + 답변). drain() 은 이들까지 기다린다.
  let pendingJobs = 0;

  // 느린 답변용 풀(수신 루프와 무관). 제어명령은 이 풀을 쓰지 않는다(즉시 처리 보장).
  let active = 0;
  const waiting = [];
  /**
   * 같은 채팅의 질문은 "한 번에 하나, 접수 순서대로" 답한다(요구 6: 순서 보장).
   * 풀(maxConcurrent)은 서로 다른 채팅의 병렬 처리만 담당한다.
   * (같은 채팅에서 답변이 뒤집히면 사용자는 자기 질문에 대한 답을 잘못 읽는다)
   */
  const questionChains = new Map();
  function enqueueQuestion(chatId, task) {
    const key = String(chatId ?? '');
    const previous = questionChains.get(key) ?? Promise.resolve();
    const next = previous.then(() => schedule(task), () => schedule(task));
    questionChains.set(key, next.then(() => {}, () => {}));
    return next;
  }
  function schedule(task) {
    return new Promise((resolve) => {
      const run = async () => {
        active += 1;
        try { resolve(await task()); } catch { resolve(null); } finally {
          active -= 1;
          const next = waiting.shift();
          if (next) next();
        }
      };
      if (active < maxConcurrent) run();
      else waiting.push(run);
    });
  }

  const diff = (from, to) => (Number.isFinite(from) && Number.isFinite(to) ? Math.max(0, to - from) : null);

  async function emit(entry) {
    try { await log?.(entry); } catch { /* 로그 실패가 동작을 막지 않는다 */ }
    try { onEvent?.(entry); } catch { /* ignore */ }
    return entry;
  }

  function latency(record, extra = {}) {
    const ackMs = record.tAckSent ? diff(record.tReceived, record.tAckSent) : null;
    if (ackMs !== null && ackMs > stats.maxAckMs) stats.maxAckMs = ackMs;
    const entry = {
      event: 'MSG_LATENCY',
      contract: RECEIVE_CONTRACT,
      transport,
      updateId: record.updateId,
      messageId: record.messageId,
      kind: record.kind,
      intent: record.intent,
      tReceivedIso: new Date(record.tReceived).toISOString(),
      recvToClassifyMs: diff(record.tReceived, record.tClassified),
      recvToQueueMs: record.tQueueSaved ? diff(record.tReceived, record.tQueueSaved) : null,
      recvToAckMs: ackMs,
      recvToFinalMs: record.tFinalSent ? diff(record.tReceived, record.tFinalSent) : null,
      handleMs: record.tExecDone ? diff(record.tClassified, record.tExecDone) : null,
      sloMet: ackMs === null ? null : ackMs <= ACK_SLA_MS,
      ...extra,
    };
    // 위반은 레코드당 1회만 센다(접수/최종 두 번 기록되므로).
    if (entry.sloMet === false && record.sloCounted !== true) { stats.sloViolations += 1; record.sloCounted = true; }
    void emit(entry);
    return entry;
  }

  /** 발송은 어떤 경우에도 예외를 밖으로 던지지 않는다(폴러/디스패처 생존). */
  async function safeSend(record, text, meta = {}) {
    // 요구 3: 접수 ACK 와 최종 응답의 순서를 실제 발송 순서까지 보장한다.
    //   · 레코드(메시지) 단위 체인: 같은 메시지의 ACK → 중간응답 → 최종응답 순서를 고정한다.
    //     (예전에는 ACK 가 체인을 우회해서 최종응답 뒤에 '⏳ 처리 중' 이 도착하는 사고가 났다)
    //   · 채팅 단위 체인: 서로 다른 메시지의 최종응답끼리도 입력 순서를 지킨다.
    //   · ACK 는 채팅 체인에 넣지 않는다 → 앞선 메시지의 느린 답변 뒤에 줄 서서 SLA 를 깨지 않는다.
    const event = meta.event ?? 'SEND_RESULT';
    const run = async () => {
    const started = now();
    // 이미 최종 응답이 나간 뒤라면 "⏳ 처리 중" 같은 중간 응답을 보내지 않는다.
    // (순서가 뒤집혀 완료 후에 '처리 중'이 도착하는 실제 버그 방지)
    if (typeof meta.skipIf === 'function' && meta.skipIf()) {
      return { ok: false, status: 0, description: 'SKIPPED_SETTLED', startedAtMs: started, finishedAtMs: started };
    }
    let result;
    try {
      result = await send(record.chatId, String(text ?? '').slice(0, 4000));
    } catch (error) {
      result = { ok: false, status: 0, description: String(error?.code ?? error?.message ?? 'SEND_FAILED').slice(0, 120) };
    }
    const finished = now();
    if (!result || result.ok !== true) stats.sendFailures += 1;
    await emit({
      event: meta.event ?? 'SEND_RESULT',
      transport,
      updateId: record.updateId,
      kind: record.kind ?? null,
      ok: result?.ok === true,
      status: result?.status ?? 0,
      description: result?.description ?? null,
      sendMs: diff(started, finished),
      ...(meta.extra ?? {}),
    });
    return { ...(result ?? {}), startedAtMs: started, finishedAtMs: finished };
    };
    const recordChain = (record.sendChain ?? Promise.resolve()).then(run, run);
    record.sendChain = recordChain.then(() => {}, () => {});
    const throughChatChain = meta.ordered !== false && !ACK_EVENTS.has(event);
    const sent = throughChatChain ? enqueueSend(record.chatId, () => recordChain) : recordChain;
    inflightSends.add(sent);
    try { return await sent; } finally { inflightSends.delete(sent); }
  }

  async function sendAck(record, text, meta = {}) {
    const sent = await safeSend(record, text, { event: meta.event ?? 'ACK_SENT', extra: meta.extra, skipIf: meta.skipIf });
    if (sent.description === 'SKIPPED_SETTLED') return sent;
    if (record.tAckSent === null || record.tAckSent === undefined) record.tAckSent = sent.finishedAtMs;
    stats.acks += 1;
    latency(record, { ackSent: sent.ok === true, ackStatus: sent.status ?? 0 });
    return sent;
  }

  /** 제어명령: 대기열을 거치지 않고 즉시 실행. 늦어지면 중간 응답을 먼저 보낸다. */
  function runCommandNow(record, ctx) {
    // settled 는 "이 메시지의 최종 응답 발송이 시작됐다"는 뜻이다(레코드 단위).
    // 최종 발송을 시작하기 전에 true 로 바꿔서, 늦게 도착한 중간 응답이 뒤늦게 나가지 않게 한다.
    record.settled = false;
    const timer = setTimeout(() => {
      if (record.settled) return;
      void sendAck(record, INTERIM_ACK[record.kind] ?? '⏳ 처리 중입니다.', { event: 'INTERIM_ACK', skipIf: () => record.settled === true });
    }, interimAckMs);
    if (typeof timer.unref === 'function') timer.unref();

    pendingJobs += 1;
    void (async () => {
      let handled = null;
      try {
        handled = await handle({ ...ctx, mark: ctx.mark });
      } catch (error) {
        stats.handleErrors += 1;
        record.settled = true;
        const sent = await safeSend(record, `⚠️ 처리 오류: ${String(error?.code ?? error?.message ?? 'UNKNOWN').slice(0, 120)}`, { event: 'COMMAND_ERROR' });
        clearTimeout(timer);
        record.tFinalSent = sent.finishedAtMs;
        latency(record, { commandFailed: true });
        return;
      } finally {
        pendingJobs -= 1;
      }
      // 주의: settled 는 "발송까지 끝났다"는 뜻이다. 발송이 느린 경우(텔레그램 스로틀)에도
      // 중간 접수 응답이 2초 안에 나가도록 타이머를 발송 완료 시점까지 유지한다.
      const reply = handled?.reply ?? '응답을 만들 수 없습니다.';
      // 최종 응답 발송을 시작하기 전에 settled 를 세운다 → 이후 중간 응답은 skipIf 로 차단된다.
      record.settled = true;
      // 상태/큐/도움말 응답은 서로 독립적인 스냅샷이다 → 직렬화 대기로 2초 SLA 를 깨지 않도록 병렬 발송.
      // (중단/재개/전환 결과와 답변은 순서가 중요하므로 직렬화한다)
      const snapshotKind = ['status', 'tasks', 'help'].includes(handled?.kind ?? record.kind);
      const sent = await safeSend(record, reply, { event: 'COMMAND_SENT', ordered: !snapshotKind, extra: { command: handled?.kind ?? record.kind } });
      clearTimeout(timer);
      record.tFinalSent = sent.finishedAtMs;
      if (!record.tAckSent) record.tAckSent = sent.finishedAtMs;
      stats.acks += 1;
      latency(record, { command: handled?.kind ?? record.kind, commandOk: handled?.ok === true, sent: sent.ok === true });
    })();
  }

  /**
   * update 한 건 수신. 반환은 "분류 + (지시라면) 큐 저장"까지만 기다린다.
   * 네트워크 발송과 느린 답변은 기다리지 않는다.
   */
  async function ingest(message) {
    const tReceived = Number.isFinite(message?.receivedAtMs) ? message.receivedAtMs : now();
    const text = String(message?.text ?? '');
    const record = {
      updateId: message?.updateId ?? null,
      messageId: message?.messageId ?? null,
      chatId: String(message?.chatId ?? ''),
      tReceived,
      tClassified: null,
      tQueueSaved: null,
      tAckSent: null,
      tFinalSent: null,
      tExecDone: null,
      kind: null,
      intent: null,
    };
    const parsed = parseCommand(text);
    const switchIntent = parsed.switchIntent ?? null;
    // 자연어 제어(중단/재개/순서변경)를 먼저 판정한다 — 실행 경로(handleMessage)의 우선순위와
    //   라벨을 일치시켜야 지연 통계가 실제 동작과 어긋나지 않는다.
    const nlControl = parsed.kind === 'chat' && parsed.executable !== false
      ? (detectStopIntent(parsed.arg ?? text).isStop ? 'stop'
        : (detectResumeIntent(parsed.arg ?? text).isResume ? 'resume'
          : (detectReorderIntent(parsed.arg ?? text).isReorder ? 'reorder' : null)))
      : null;
    // 순서 변경 문장("2번 먼저 해")은 전환(switch)보다 재정렬(reorder)이 맞다(handleMessage 와 동일 순서).
    record.kind = nlControl ?? (switchIntent?.isSwitch ? 'switch' : parsed.kind);
    record.intent = parsed.kind === 'chat'
      ? (nlControl ?? (switchIntent?.isSwitch ? 'switch' : classifyIntent(parsed.arg ?? text)))
      : parsed.kind;
    record.tClassified = now();
    stats.received += 1;

    const ctx = {
      text,
      userId: String(message?.userId ?? ''),
      chatId: String(message?.chatId ?? ''),
      transport,
      mark: (stage) => {
        if (stage === 'classified') record.tClassified = now();
        else if (stage === 'queued') record.tQueueSaved = now();
        else if (stage === 'exec_done') record.tExecDone = now();
      },
    };

    // 1) 제어명령 + 자연어 제어(중단/재개/순서 변경) — 큐/작업 상태와 무관하게 즉시.
    //    우선순위: /stop > /resume > 명확한 전환 > 일반 지시 > 질문.
    //
    //    실제 P0 결함(2026-12-06): "멈춰" 는 parseCommand 로는 kind:'chat' 이라 아래 2) 지시 경로로
    //    들어가 `await handle()` 로 ingest 를 **블로킹**했다. /stop 은 TERM 유예(2.5s)+KILL(1.2s)+
    //    감시(6s) 로 최대 ~10초가 걸리므로, 그 동안 다음 메시지를 하나도 받지 못하고 2초 접수 응답도
    //    나가지 않았다(사용자: "멈춰라고 했는데 반응이 없다"). → 제어 발화는 명령 경로로 보내
    //    900ms 중간 응답 + 비동기 실행으로 처리한다.
    if (COMMAND_KINDS.has(parsed.kind) || switchIntent?.isSwitch || nlControl) {
      stats.commands += 1;
      if (nlControl) record.naturalLanguage = true;
      runCommandNow(record, ctx);
      return { mode: 'command', kind: record.kind, record };
    }

    // 2) 작업 지시 — 큐에 먼저 저장하고 그 결과를 접수 응답으로 보낸다.
    if (record.intent === 'instruction') {
      stats.instructions += 1;
      let handled;
      try {
        handled = await handle({ ...ctx, mark: ctx.mark });
      } catch (error) {
        stats.handleErrors += 1;
        // 저장 자체가 실패해도 사용자는 응답을 받아야 한다(그리고 루프는 계속).
        const sent = await safeSend(record, `⚠️ 지시 접수 실패: ${String(error?.code ?? error?.message ?? 'UNKNOWN').slice(0, 120)}`, { event: 'ACK_ERROR' });
        record.tAckSent = sent.finishedAtMs;
        latency(record, { ackSent: false });
        return { mode: 'instruction-failed', record };
      }
      record.tQueueSaved = record.tQueueSaved ?? now();
      record.tExecDone = record.tExecDone ?? now();
      void sendAck(record, handled?.reply ?? '📥 접수했습니다.', { event: 'ACK_SENT', extra: { seq: handled?.result?.item?.seq ?? null } });
      return { mode: 'instruction', kind: handled?.kind ?? 'queued', record };
    }

    // 3) 질문 — 접수 응답을 먼저(즉시), 실제 답변은 백그라운드에서.
    stats.questions += 1;
    void sendAck(record, QUESTION_ACK, { event: 'ACK_SENT' });
    pendingJobs += 1;
    void enqueueQuestion(record.chatId, async () => {
      let handled = null;
      try {
        handled = await handle({ ...ctx, mark: ctx.mark });
      } catch (error) {
        stats.handleErrors += 1;
        const sent = await safeSend(record, `⚠️ 답변 생성 실패: ${String(error?.code ?? error?.message ?? 'UNKNOWN').slice(0, 120)}`, { event: 'ANSWER_ERROR' });
        record.tFinalSent = sent.finishedAtMs;
        latency(record, { answerSent: false });
        return;
      } finally {
        pendingJobs -= 1;
      }
      // 위임(silent) 답변: 접수 ACK 로 이미 알렸으므로 두 번째 메시지를 보내지 않는다.
      if (handled?.silent === true || !String(handled?.reply ?? '').trim()) {
        record.tFinalSent = record.tAckSent ?? now();
        stats.answers += 1;
        latency(record, {
          answerSent: false, delegated: handled?.result?.delegated === true,
          model: null, taskAlive: handled?.result?.taskAlive ?? null,
        });
        return;
      }
      const sent = await safeSend(record, handled.reply, { event: 'ANSWER_SENT', extra: { model: handled?.result?.model ?? null } });
      record.tFinalSent = sent.finishedAtMs;
      stats.answers += 1;
      latency(record, { answerSent: sent.ok === true, model: handled?.result?.model ?? null, taskAlive: handled?.result?.taskAlive ?? null });
    });
    return { mode: 'question', record };
  }

  /** 종료 시 진행 중인 백그라운드 작업을 기다린다(최대 timeoutMs). */
  async function drain(timeoutMs = 15_000) {
    const deadline = now() + timeoutMs;
    while ((active > 0 || pendingJobs > 0 || inflightSends.size > 0) && now() < deadline) {
      // unref 하지 않는다 — 대기 자체가 이벤트 루프를 살려야 drain 이 실제로 기다린다.
      await new Promise((done) => setTimeout(done, 100));
    }
    return { active, pendingJobs, inflight: inflightSends.size, drained: active === 0 && pendingJobs === 0 && inflightSends.size === 0 };
  }

  return {
    contract: RECEIVE_CONTRACT,
    ingest,
    drain,
    stats: () => ({ ...stats }),
    ackSlaMs: ACK_SLA_MS,
  };
}
