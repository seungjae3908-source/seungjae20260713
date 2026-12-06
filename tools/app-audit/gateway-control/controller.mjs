#!/usr/bin/env node
/**
 * controller.mjs — 제어 평면 CLI(단일 진입점).
 *
 * 사용:
 *   node tools/app-audit/gateway-control/controller.mjs status   [--json]
 *   node tools/app-audit/gateway-control/controller.mjs stop
 *   node tools/app-audit/gateway-control/controller.mjs resume
 *   node tools/app-audit/gateway-control/controller.mjs goal --goal "..." [--runner goose|ai-dev-loop]
 *   node tools/app-audit/gateway-control/controller.mjs poll  [--once] [--dry-run]   # 기존 app bot
 *   node tools/app-audit/gateway-control/controller.mjs bridge [--once] [--dry-run]  # 기존 Goose 봇(읽기 전용 연동)
 *
 * 보호:
 *   - 실거래/출금/자금이동 코드는 이 모듈에 존재하지 않는다.
 *   - Gateway 자신·PM2·BTC Grid·PID 1 은 종료 대상에서 제외된다(task-control.mjs).
 */
import { readFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createRuntime } from './runtime.mjs';
import { handleMessage } from './commands.mjs';
import { formatStatusText, readLoopCheckpoint } from './status-report.mjs';
import { answerQuestion, buildChatFacts, loadFreeChatProvider } from './chat-responder.mjs';
import { acknowledgeDirectives, appendDirective, readPendingDirectives } from './directive-inbox.mjs';
import { enqueueInstruction, finishInstruction, instructionStats, markSupersededDuplicates, recoverInstructions, takeNextInstruction } from './instruction-queue.mjs';
import { discoverGatewayWorkRoots, enforceStop, hasRealWork, liveTasks } from './task-control.mjs';
import { existsSync as fsExists, readFileSync as fsReadFileSync } from 'node:fs';
import {
  acquirePollerLock, loadAppBotConfig, loadGooseBotConfig, loadWorkReportConfig, normalizeUpdate, parseEnvFile,
  readOffset, releasePollerLock, resolveWorkTarget, sendTelegramMessage, sendWorkReport, writeOffset,
} from './telegram-transport.mjs';
import { appendCommandLog, controlPath, isHeld, pruneRegistry } from './state-store.mjs';
import { createReceivePipeline, RECEIVE_CONTRACT, ACK_SLA_MS } from './receive-loop.mjs';

const REPO = resolve(dirname(new URL(import.meta.url).pathname), '../../..');
const argv = process.argv.slice(2);
// 서브커맨드는 위치와 무관하게 찾는다(--state-root 값과 혼동 금지).
const SUBCOMMANDS = new Set(['status', 'stop', 'suspend', 'resume', 'goal', 'ask', 'chat-serve', 'poll', 'bridge', 'dispatch', 'queue', 'latency']);
const sub = argv.find((token) => SUBCOMMANDS.has(token)) ?? 'status';
const argValue = (flag, fallback = null) => { const index = argv.indexOf(flag); return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback; };
const hasFlag = (flag) => argv.includes(flag);

const STATE_ROOT = argValue('--state-root', '/var/lib/investment-research-production');
const LOOP_ID = argValue('--loop-id', 'app-dev');
const QUEUE = argValue('--queue', null);
const transport = argValue('--transport', 'cli');

function resolveAllowlist() {
  const apiEnv = parseEnvFile(resolve(REPO, 'api-server/.env'));
  const users = String(argValue('--allowed-users', '6174128992')).split(',').map((value) => value.trim()).filter(Boolean);
  const chats = String(argValue('--allowed-chats', apiEnv.TELEGRAM_CHAT_ID ?? '')).split(',').map((value) => value.trim()).filter(Boolean);
  return { users, chats };
}

const allow = resolveAllowlist();
const runtime = createRuntime({ stateRoot: STATE_ROOT, repoRoot: REPO, loopId: LOOP_ID, queuePath: QUEUE });
const deps = {
  allowedUserIds: allow.users,
  allowedChatIds: allow.chats,
  stop: (args) => runtime.stop(args),
  status: () => runtime.status(),
  resume: (args) => runtime.resume(args),
  resumePrevious: (args) => runtime.resumePrevious(args),
  switchGoal: (args) => runtime.switchGoal({
    ...args,
    runner: argValue('--runner', 'goose'),
    localCommand: argValue('--cmd', null),
    localArgs: String(argValue('--args', '')).split(' ').filter(Boolean),
  }),
  /**
   * "실제 작업이 살아 있는가" — registry 만 보면 Gateway 세션 안에서 도는 DeepSeek 작업을 놓친다.
   * registry 살아있는 작업 + Gateway 의 실제 작업 자식(/proc)을 함께 본다.
   * 질문 응답은 이 잠금과 무관하게 동작한다(요구 6).
   */
  isBusy: async () => {
    try { return hasRealWork({ stateRoot: STATE_ROOT, loopId: LOOP_ID }).real; } catch { return false; }
  },
  /** "2번 작업을 먼저 해" 처럼 순번만 말한 경우 대기 지시에서 목표를 찾는다(추측 금지). */
  goalForOrdinal: async (ordinal) => {
    const stats = instructionStats(STATE_ROOT);
    const pending = stats.pendingList ?? [];
    const target = pending[Number(ordinal) - 1];
    if (!target) return null;
    return typeof target === 'string' ? target : (target.text ?? null);
  },
  enqueue: async ({ text, kind = 'chat', by = 'telegram', transport = 'unknown' }) => enqueueInstruction(STATE_ROOT, { text, kind, by, transport }),
  instructions: async () => instructionStats(STATE_ROOT),
  chat: async ({ text }) => {
    const summary = await runtime.status();
    const checkpoint = readLoopCheckpoint(STATE_ROOT, LOOP_ID).doc;
    const logPath = resolve(STATE_ROOT, 'ai-dev-loop', 'continuous.jsonl');
    let logTail = [];
    try {
      if (fsExists(logPath)) logTail = fsReadFileSync(logPath, 'utf8').trim().split('\n').slice(-5);
    } catch { logTail = []; }
    const facts = buildChatFacts({ summary, checkpoint, directives: readPendingDirectives(STATE_ROOT), logTail });
    const provider = loadFreeChatProvider();
    const answer = await answerQuestion({ question: text, facts, apiKey: provider.apiKey, model: provider.model });
    // 사용자 발언을 작업 흐름의 우편함에도 남긴다(작업 담당 흐름이 다음 사이클에서 확인).
    try { appendDirective(STATE_ROOT, { kind: 'note', text, by: `telegram:${process.pid}` }); } catch { /* ignore */ }
    const running = summary.state === 'RUNNING' || summary.state === 'STOP_PENDING';
    return { ok: true, reply: answer.text, model: answer.model, reason: answer.reason, taskAlive: running, state: summary.state };
  },
  formatStatus: formatStatusText,
  log: (entry) => appendCommandLog(STATE_ROOT, entry),
};

function print(value) {
  if (hasFlag('--json')) { process.stdout.write(`${JSON.stringify(value, null, 2)}\n`); return; }
  if (typeof value === 'string') { process.stdout.write(`${value}\n`); return; }
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

/* ── 명령 모드 ─────────────────────────────────────────────────────────── */
if (sub === 'status') {
  const summary = await runtime.status();
  print(hasFlag('--json') ? summary : formatStatusText(summary));
  process.exit(0);
}
if (sub === 'stop') {
  const result = await runtime.stop({ reason: argValue('--reason', 'CLI_STOP'), by: `cli:${process.pid}`, transport });
  const { formatStopReply } = await import('./commands.mjs');
  print(hasFlag('--json') ? result : formatStopReply(result, { alreadyStopped: result.alreadyStopped === true }));
  process.exit(result.ok ? 0 : 3);
}
if (sub === 'suspend') {
  const result = await runtime.suspend({ reason: argValue('--reason', 'CLI_SUSPEND'), by: `cli:${process.pid}`, transport });
  const { formatSwitchReply } = await import('./commands.mjs');
  print(hasFlag('--json') ? result : formatSwitchReply(result));
  process.exit(result.ok ? 0 : 3);
}
if (sub === 'resume') {
  const result = await runtime.resume({ by: `cli:${process.pid}`, transport });
  const { formatResumeReply } = await import('./commands.mjs');
  print(hasFlag('--json') ? result : formatResumeReply(result));
  process.exit(result.ok ? 0 : 4);
}
if (sub === 'goal') {
  const goal = argValue('--goal', null) ?? argv.slice(1).filter((token) => !token.startsWith('--')).join(' ');
  const result = await runtime.switchGoal({
    goal,
    by: `cli:${process.pid}`,
    transport,
    runner: argValue('--runner', 'goose'),
    localCommand: argValue('--cmd', null),
    localArgs: String(argValue('--args', '')).split(' ').filter(Boolean),
  });
  const { formatGoalReply } = await import('./commands.mjs');
  print(hasFlag('--json') ? result : formatGoalReply(result));
  process.exit(result.ok ? 0 : 5);
}

/* ── 지시 대기열 조회 ──────────────────────────────────────────────────── */
if (sub === 'queue') {
  const stats = instructionStats(STATE_ROOT);
  print(hasFlag('--json') ? stats : [
    `지시 대기열: 대기 ${stats.PENDING} / 처리중 ${stats.PROCESSING} / 완료 ${stats.DONE} / 중복정리 ${stats.SUPERSEDED}`,
    ...stats.pendingList.map((item) => `  [대기 ${item.seq}] (${item.kind}) ${item.text}`),
    ...stats.recentDone.map((item) => `  [완료 ${item.seq}] (${item.kind}) ${item.text}`),
  ].join('\n'));
  process.exit(0);
}

/* ── 지시 순차 처리기(작업이 끝난 뒤 FIFO 로 하나씩 실행) ───────────────── */
if (sub === 'dispatch') {
  const recovered = recoverInstructions(STATE_ROOT);
  const dedupe = markSupersededDuplicates(STATE_ROOT);
  // registry 에 같은 taskId 가 RUNNING/EXITED 로 중복 남으면 "작업 없음" 판정이 흔들린다.
  const registryPruned = pruneRegistry(STATE_ROOT);
  /** registry + Gateway 실제 작업 자식까지 포함한 "작업 살아있음" 판정. */
  const workAlive = () => {
    const registryLive = liveTasks(STATE_ROOT, LOOP_ID).filter((task) => task.role !== 'watchdog');
    if (registryLive.length > 0) return { busy: true, source: 'registry', count: registryLive.length };
    let roots = [];
    try { roots = discoverGatewayWorkRoots().roots; } catch { roots = []; }
    return { busy: roots.length > 0, source: roots.length > 0 ? 'gateway-work' : 'none', count: roots.length };
  };
  /**
   * 지시함 소비(요구 5). 워커(run-ai-dev-cycle)가 사이클 경계에서 소비·ack 하는 것이 정본이다.
   * 워커가 없을 때만 디스패처가 대신 적용·ack 해서 지시가 영원히 PENDING 으로 남지 않게 한다.
   */
  const consumeDirectivesIfNoWorker = () => {
    const alive = workAlive();
    if (alive.busy) return { consumed: 0, reason: 'WORKER_ALIVE' };
    const pending = readPendingDirectives(STATE_ROOT);
    if (pending.length === 0) return { consumed: 0, reason: 'NONE' };
    try {
      acknowledgeDirectives(STATE_ROOT, pending.map((entry) => entry.id));
      appendCommandLog(STATE_ROOT, {
        event: 'DIRECTIVE_APPLIED', by: 'dispatcher', count: pending.length,
        ids: pending.map((entry) => entry.id), kinds: [...new Set(pending.map((entry) => entry.kind))],
        priorityChange: pending.some((entry) => entry.kind === 'priority' || entry.kind === 'new-goal'),
      });
    } catch { /* 기록 실패가 대기열을 막지 않는다 */ }
    return { consumed: pending.length, reason: 'APPLIED_BY_DISPATCHER' };
  };
  const cfg = loadAppBotConfig(REPO);
  let stopping = false;
  process.on('SIGTERM', () => { stopping = true; });
  process.on('SIGINT', () => { stopping = true; });
  await appendCommandLog(STATE_ROOT, { event: 'DISPATCHER_START', pid: process.pid, recovered, dedupe, registryPruned });
  let processed = 0;
  while (!stopping) {
    // STOPPED 인 동안에는 새로 생긴 Gateway 작업 자손을 계속 제거한다(진행 중 턴 강제 중단).
    try { await enforceStop({ stateRoot: STATE_ROOT, loopId: LOOP_ID }); } catch (error) { await appendCommandLog(STATE_ROOT, { event: 'STOP_ENFORCE_ERROR', error: String(error?.message ?? error).slice(0, 120) }); }
    const alive = workAlive();
    const busy = alive.busy;
    if (busy) {
      // 작업이 도는 동안 우선순위/지시 대기 현황을 로그로 남긴다(반영 여부 추적).
      const pendingDirectives = readPendingDirectives(STATE_ROOT);
      if (pendingDirectives.length > 0 && !hasFlag('--quiet-directives')) {
        await appendCommandLog(STATE_ROOT, { event: 'DIRECTIVE_WAITING', count: pendingDirectives.length, kinds: [...new Set(pendingDirectives.map((entry) => entry.kind))], source: alive.source });
      }
      if (hasFlag('--once')) { print({ ok: true, reason: 'BUSY', processed }); break; }
      await new Promise((done) => { setTimeout(done, 3000); });
      continue;
    }
    // 작업이 없을 때만: 남아 있는 지시를 적용·ack 해서 유실을 막는다.
    consumeDirectivesIfNoWorker();
    const item = takeNextInstruction(STATE_ROOT);
    if (!item) {
      if (hasFlag('--once')) { print({ ok: true, reason: 'EMPTY', processed }); break; }
      await new Promise((done) => { setTimeout(done, 2000); });
      continue;
    }
    let reply = '';
    let status = 'DONE';
    try {
      if (item.kind === 'new-goal') {
        const result = await runtime.switchGoal({
          goal: item.text, by: `queue:${item.id}`, transport: 'dispatcher',
          runner: argValue('--runner', 'goose'),
          localCommand: argValue('--cmd', null),
          localArgs: String(argValue('--args', '')).split(' ').filter(Boolean),
        });
        status = result?.ok === true ? 'DONE' : 'BLOCKED';
        reply = result?.ok === true
          ? `▶️ 대기 지시 실행(seq ${item.seq}): 새 작업 시작 ${result.taskId} (pid ${result.pid})`
          : `⚠️ 대기 지시 실행 실패(seq ${item.seq}): ${result?.reason ?? 'UNKNOWN'}`;
      } else if (item.kind === 'instruction') {
        // 작업 흐름이 읽는 지시함에 남긴다 → 다음 사이클 후보 순서/방향에 반영된다.
        appendDirective(STATE_ROOT, { kind: 'instruction', text: item.text, by: `queue:${item.id}`, meta: { seq: item.seq, executedBy: 'dispatcher' } });
        reply = [
          `✅ 대기 지시 반영(seq ${item.seq})`,
          `• 내용: ${String(item.text).slice(0, 200)}`,
          '• 반영 위치: 작업 흐름 지시함(다음 사이클에서 우선순위/방향으로 적용)',
        ].join('\n');
      } else {
        const answer = await deps.chat({ text: item.text });
        reply = `💬 대기 지시 처리(seq ${item.seq})\n${answer?.reply ?? '응답 없음'}`;
      }
    } catch (error) {
      status = 'BLOCKED';
      reply = `⚠️ 대기 지시 처리 오류(seq ${item.seq}): ${String(error?.code ?? error?.message ?? 'UNKNOWN').slice(0, 120)}`;
    }
    finishInstruction(STATE_ROOT, item.id, { status, result: reply });
    processed += 1;
    await appendCommandLog(STATE_ROOT, { event: 'DISPATCH_DONE', seq: item.seq, id: item.id, status, kind: item.kind });
    if (hasFlag('--send')) {
      // 작업 보고는 DeepSeek 전용 봇/전용 채팅으로만 보낸다(자동매매방 금지).
      // 발송 실패(네트워크/타임아웃)가 처리기를 죽이면 대기열이 멈춘다 → 반드시 격리한다.
      let sent = { ok: false, status: 0, description: 'NOT_ATTEMPTED' };
      try {
        sent = await sendWorkReport(REPO, reply, { chatId: argValue('--send-to', null) });
      } catch (error) {
        sent = { ok: false, status: 0, description: String(error?.code ?? error?.message ?? 'SEND_FAILED').slice(0, 80) };
      }
      await appendCommandLog(STATE_ROOT, { event: 'DISPATCH_SENT', seq: item.seq, sent: sent.ok, status: sent.status, description: sent.description ?? null });
    } else if (hasFlag('--verbose')) {
      print({ seq: item.seq, status, reply });
    }
  }
  await appendCommandLog(STATE_ROOT, { event: 'DISPATCHER_STOP', pid: process.pid, processed });
  print({ ok: true, processed, remaining: instructionStats(STATE_ROOT).PENDING });
  process.exit(0);
}

/* ── 대화형 단일 질의(폴러와 동일한 처리 경로) ─────────────────────────── */
if (sub === 'ask' || sub === 'chat-serve') {
  const text = argValue('--text', null) ?? argv.slice(1).filter((token) => !token.startsWith('--')).join(' ');
  const handled = await handleMessage({ text, userId: allow.users[0] ?? 'cli', chatId: allow.chats[0] ?? 'cli', deps, transport: 'cli-chat' });
  if (hasFlag('--send')) {
    const sent = await sendWorkReport(REPO, handled.reply);
    print({ kind: handled.kind, ok: handled.ok, sent, reply: handled.reply });
  } else {
    print(hasFlag('--json') ? handled : handled.reply);
  }
  process.exit(handled.ok ? 0 : 3);
}

/* ── 기존 app bot long-poll (수신 즉시 접수 응답) ───────────────────────── */
if (sub === 'poll') {
  const cfg = loadAppBotConfig(REPO);
  if (!cfg.token) { print({ ok: false, reason: 'APP_BOT_TOKEN_MISSING' }); process.exit(2); }
  // TLS/TCP 핸드셰이크를 미리 데운다 — 첫 접수 응답이 콜드 스타트로 1.5초대가 되지 않게.
  if (!hasFlag('--dry-run')) {
    try { await fetch(`https://api.telegram.org/bot${cfg.token}/getMe`, { signal: AbortSignal.timeout(8_000) }); } catch { /* 발송 자체는 계속 시도한다 */ }
  }
  // 주입 모드는 getUpdates 를 소비하지 않으므로 폴러 락이 필요 없다(운영 폴러와 공존).
  const injectMode = hasFlag('--inject-file');
  const lock = injectMode ? { acquired: true, path: null } : acquirePollerLock(STATE_ROOT, 'app-bot');
  if (!lock.acquired) { print({ ok: false, reason: lock.reason, holder: lock.holder ?? null }); process.exit(0); }
  let offset = readOffset(STATE_ROOT, 'app-bot');
  let stopping = false;
  const dryRun = hasFlag('--dry-run');
  const evidence = [];

  // 실제 응답은 항상 8초 안에 끝나는 단일 호출로 제한한다(발송이 수신을 오래 붙잡지 않게).
  // 라우팅: 수신은 app bot(또는 주입)이지만, 응답은 반드시 DeepSeek 전용 봇 → 전용 채팅으로 보낸다.
  //   (예전에는 app bot + TELEGRAM_CHAT_ID 로 보냈고, 그 값이 자동매매방과 같아서 작업 보고가 섞였다.)
  const workCfg = loadWorkReportConfig(REPO);
  const sendWithFallback = async (chatId, text) => {
    // 요구 4: 그룹/자동매매방 등 허용되지 않은 chat id 로 온 요청의 응답도 전용 채팅으로 고정한다.
    // dry-run 출력도 실제 목적지(routing.chatId)를 보여준다 — 요청 chat id 를 목적지로 오해하지 않게.
    const routing = resolveWorkTarget(chatId, { workChatId: workCfg.chatId, autoTradingChatId: workCfg.autoTradingChatId });
    if (dryRun) { print({ dryRun: true, chatId: routing.chatId, requestedChatId: routing.requestedChatId ?? null, routing: routing.reason, preview: String(text).split('\n')[0] }); return { ok: true, status: 0, description: 'DRY_RUN' }; }
    try {
      const sent = await sendWorkReport(REPO, text, { chatId: routing.chatId, timeoutMs: 8_000 });
      await appendCommandLog(STATE_ROOT, { event: 'WORK_REPORT_SENT', bot: sent.bot ?? 'goose', chatId: sent.chatId, ok: sent.ok === true, status: sent.status ?? 0, redirected: sent.redirectedFromAutoTradingRoom === true, routing: routing.reason, requestedChatId: routing.requestedChatId ?? null });
      return sent;
    } catch (error) {
      return { ok: false, status: 0, description: String(error?.code ?? error?.message ?? 'SEND_FAILED').slice(0, 80) };
    }
  };

  const pipeline = createReceivePipeline({
    handle: (args) => handleMessage({ ...args, deps }),
    send: sendWithFallback,
    log: (entry) => appendCommandLog(STATE_ROOT, entry),
    transport: 'app-bot',
    onEvent: injectMode ? (entry) => { if (entry?.event === 'MSG_LATENCY') evidence.push(entry); } : null,
  });

  // 실제 수신 경로(normalizeUpdate → pipeline.ingest → handleMessage)를 그대로 태우는 주입 모드.
  if (injectMode) {
    const file = argValue('--inject-file', null);
    const updates = JSON.parse(fsReadFileSync(file, 'utf8'));
    const accepted = [];
    for (const update of updates) {
      const receivedAtMs = Date.now();
      const message = normalizeUpdate(update);
      if (!message) { accepted.push({ skip: true, updateId: update?.update_id ?? null }); continue; }
      message.receivedAtMs = receivedAtMs;
      try {
        const result = await pipeline.ingest(message);
        accepted.push({ updateId: message.updateId, mode: result.mode, kind: result.kind ?? null, chatId: message.chatId, text: message.text });
      } catch (error) {
        accepted.push({ updateId: message.updateId, error: String(error?.code ?? error?.message ?? 'INGEST_FAILED').slice(0, 120) });
      }
    }
    const drained = await pipeline.drain(60_000);
    const stats = pipeline.stats();
    const out = { contract: RECEIVE_CONTRACT, ackSlaMs: ACK_SLA_MS, accepted, stats, drained, latency: evidence };
    print(hasFlag('--json') ? out : [
      `수신 ${stats.received}건 / 접수응답 ${stats.acks}건 / 답변 ${stats.answers}건 / 명령 ${stats.commands}건 / 지시 ${stats.instructions}건`,
      `SLA(2s) 위반: ${stats.sloViolations}건 / 최대 접수응답 ${stats.maxAckMs}ms / 발송실패 ${stats.sendFailures}건`,
      ...evidence.map((entry) => `  [${entry.kind}/${entry.intent}] recv→classify ${entry.recvToClassifyMs}ms →queue ${entry.recvToQueueMs ?? '-'}ms →ack ${entry.recvToAckMs ?? '-'}ms →final ${entry.recvToFinalMs ?? '-'}ms (slo=${entry.sloMet})`),
    ].join('\n'));
    process.exit(0);
  }

  // long-poll(최대 40초) 중에도 즉시 종료되도록 fetch 를 중단 가능하게 만든다.
  const abort = new AbortController();
  const onStop = () => { stopping = true; try { abort.abort(); } catch { /* ignore */ } };
  process.on('SIGTERM', onStop);
  process.on('SIGINT', onStop);
  await appendCommandLog(STATE_ROOT, { event: 'POLLER_START', transport: 'app-bot', pid: process.pid, offset, pipeline: RECEIVE_CONTRACT });
  try {
    while (!stopping) {
      let response;
      try {
        const pollSignal = typeof AbortSignal.any === 'function'
          ? AbortSignal.any([AbortSignal.timeout(40_000), abort.signal])
          : AbortSignal.timeout(40_000);
        response = await fetch(`https://api.telegram.org/bot${cfg.token}/getUpdates?timeout=25&limit=20&offset=${offset}`, { signal: pollSignal })
          .then(async (res) => ({ status: res.status, json: await res.json().catch(() => null) }))
          .catch((error) => ({ status: 0, json: null, error: String(error?.message ?? '') }));
      } catch (error) {
        response = { status: 0, json: null, error: String(error?.code ?? error?.message ?? 'FETCH_FAILED').slice(0, 120) };
      }
      if (response.status === 409) {
        await appendCommandLog(STATE_ROOT, { event: 'POLLER_CONFLICT', transport: 'app-bot', detail: 'another getUpdates consumer' });
        break;
      }
      if (response.status === 0) {
        if (stopping) break;
        await appendCommandLog(STATE_ROOT, { event: 'POLLER_NETWORK_ERROR', transport: 'app-bot', error: response.error ?? null });
        await new Promise((done) => { setTimeout(done, 2000); });
        continue;
      }
      const updates = Array.isArray(response.json?.result) ? response.json.result : [];
      for (const update of updates) {
        const receivedAtMs = Date.now();
        offset = Math.max(offset, Number(update.update_id ?? 0) + 1);
        const message = normalizeUpdate(update);
        if (!message) { writeOffset(STATE_ROOT, 'app-bot', offset); continue; }
        message.receivedAtMs = receivedAtMs;
        try {
          // 중요: 여기서 기다리는 것은 "분류 + (지시라면) 큐 저장" 까지다.
          // 느린 답변과 발송은 파이프라인 내부에서 비동기로 진행되므로 다음 메시지를 막지 않는다.
          await pipeline.ingest(message);
        } catch (error) {
          await appendCommandLog(STATE_ROOT, { event: 'POLLER_INGEST_ERROR', transport: 'app-bot', updateId: message.updateId, error: String(error?.code ?? error?.message ?? 'UNKNOWN').slice(0, 120) });
        }
        writeOffset(STATE_ROOT, 'app-bot', offset); // 메시지 단위 내구성(재수신 시 중복 실행 방지)
      }
      writeOffset(STATE_ROOT, 'app-bot', offset);
      if (hasFlag('--once')) break;
      if (updates.length === 0) await new Promise((done) => { setTimeout(done, 1000); });
    }
  } finally {
    releasePollerLock(lock.path);
    await appendCommandLog(STATE_ROOT, { event: 'POLLER_STOP', transport: 'app-bot', pid: process.pid, offset, ...pipeline.stats() });
  }
  process.exit(0);
}

/* ── 지연 실측 리포트(어느 단계가 느린지 실제 로그로 확인) ─────────────── */
if (sub === 'latency') {
  const path = controlPath(STATE_ROOT, 'commands.jsonl');
  const limit = Number(argValue('--limit', '60'));
  let rows = [];
  try {
    rows = fsReadFileSync(path, 'utf8').trim().split('\n')
      .map((line) => { try { return JSON.parse(line); } catch { return null; } })
      .filter((entry) => entry && entry.event === 'MSG_LATENCY')
      .slice(-limit);
  } catch { rows = []; }
  const pick = (key) => rows.map((row) => row[key]).filter((value) => Number.isFinite(value));
  const pct = (values, p) => (values.length === 0 ? null : [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor((values.length - 1) * p))]);
  const summary = {
    contract: RECEIVE_CONTRACT,
    ackSlaMs: ACK_SLA_MS,
    samples: rows.length,
    violations: rows.filter((row) => row.sloMet === false).length,
    recvToClassifyMs: { p50: pct(pick('recvToClassifyMs'), 0.5), max: pct(pick('recvToClassifyMs'), 1) },
    recvToQueueMs: { p50: pct(pick('recvToQueueMs'), 0.5), max: pct(pick('recvToQueueMs'), 1) },
    recvToAckMs: { p50: pct(pick('recvToAckMs'), 0.5), max: pct(pick('recvToAckMs'), 1) },
    recvToFinalMs: { p50: pct(pick('recvToFinalMs'), 0.5), max: pct(pick('recvToFinalMs'), 1) },
  };
  if (hasFlag('--json')) print({ ...summary, rows });
  else print([
    `지연 실측(최근 ${summary.samples}건, SLA ${ACK_SLA_MS}ms) — 위반 ${summary.violations}건`,
    `• 수신→분류   p50 ${summary.recvToClassifyMs.p50}ms / max ${summary.recvToClassifyMs.max}ms`,
    `• 수신→큐저장 p50 ${summary.recvToQueueMs.p50}ms / max ${summary.recvToQueueMs.max}ms`,
    `• 수신→접수응답 p50 ${summary.recvToAckMs.p50}ms / max ${summary.recvToAckMs.max}ms`,
    `• 수신→최종응답 p50 ${summary.recvToFinalMs.p50}ms / max ${summary.recvToFinalMs.max}ms`,
    ...rows.slice(-12).map((row) => `  [${row.kind}/${row.intent}] classify ${row.recvToClassifyMs}ms · queue ${row.recvToQueueMs ?? '-'}ms · ack ${row.recvToAckMs ?? '-'}ms · final ${row.recvToFinalMs ?? '-'}ms`),
  ].join('\n'));
  process.exit(0);
}

/* ── 기존 Goose 봇 연동(수신 소비자 교체 없음, 모든 문장 처리) ─────────── */
if (sub === 'bridge') {
  const goose = loadGooseBotConfig();
  // 브리지도 동일한 작업 보고 라우팅을 쓴다: 자동매매방 chat id 는 절대 목적지가 될 수 없다.
  const bridgeWorkCfg = loadWorkReportConfig(REPO);
  const pairedChatId = String(argValue('--chat-id', bridgeWorkCfg.chatId));
  if (!goose.token) { print({ ok: false, reason: 'GOOSE_BOT_TOKEN_MISSING' }); process.exit(2); }
  if (!hasFlag('--dry-run')) {
    try { await fetch(`https://api.telegram.org/bot${goose.token}/getMe`, { signal: AbortSignal.timeout(8_000) }); } catch { /* 무시 */ }
  }
  const dbPath = argValue('--sessions-db', '/root/.local/share/goose/sessions/sessions.db');
  const sessionId = argValue('--session-id', '20261126_1');
  const lock = acquirePollerLock(STATE_ROOT, 'goose-bridge');
  if (!lock.acquired) { print({ ok: false, reason: lock.reason, holder: lock.holder ?? null }); process.exit(0); }
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const stmt = db.prepare('select id, role, content_json, metadata_json from messages where session_id = ? and role = ? and id > ? order by id asc limit 50');
  let cursor = readOffset(STATE_ROOT, 'goose-bridge');
  if ((cursor === 0 || hasFlag('--reset-cursor')) && !hasFlag('--from-start')) {
    const row = db.prepare('select coalesce(max(id),0) as maxId from messages where session_id = ?').get(sessionId);
    cursor = Number(row?.maxId ?? 0); // 최초 시작/재시작 시 과거 메시지를 재실행하지 않는다.
    writeOffset(STATE_ROOT, 'goose-bridge', cursor);
  }
  let stopping = false;
  const dryRun = hasFlag('--dry-run');

  // 이전 구현은 /stop|/status|/resume|/help|/tasks 만 통과시키고 나머지 문장을 조용히 버렸다.
  // 사용자가 보낸 "추가 지시"가 바로 그 필터에 걸려 응답이 없던 것이 실제 버그였다 → 모든 문장을 처리한다.
  const bridgeSend = async (chatId, text) => {
    // 요구 4: 그룹 채팅(-100…)에서 온 명령/질문의 응답도 전용 채팅으로만 보낸다(dry-run 출력도 동일).
    const routing = resolveWorkTarget(chatId, { workChatId: bridgeWorkCfg.chatId, autoTradingChatId: bridgeWorkCfg.autoTradingChatId });
    if (dryRun) { print({ dryRun: true, chatId: routing.chatId, requestedChatId: routing.requestedChatId ?? null, routing: routing.reason, preview: String(text).split('\n')[0] }); return { ok: true, status: 0, description: 'DRY_RUN' }; }
    try {
      const sent = await sendWorkReport(REPO, text, { chatId: routing.chatId, timeoutMs: 8_000 });
      if (routing.forced) {
        await appendCommandLog(STATE_ROOT, { event: 'RESPONSE_REROUTED', transport: 'goose-bot', requestedChatId: routing.requestedChatId ?? null, chatId: routing.chatId, reason: routing.reason });
      }
      return sent;
    }
    catch (error) { return { ok: false, status: 0, description: String(error?.code ?? error?.message ?? 'SEND_FAILED').slice(0, 80) }; }
  };
  const pipeline = createReceivePipeline({
    handle: (args) => handleMessage({ ...args, deps }),
    send: bridgeSend,
    log: (entry) => appendCommandLog(STATE_ROOT, entry),
    transport: 'goose-bot',
  });

  process.on('SIGTERM', () => { stopping = true; });
  process.on('SIGINT', () => { stopping = true; });
  await appendCommandLog(STATE_ROOT, { event: 'BRIDGE_START', transport: 'goose-bot', pid: process.pid, cursor, sessionId, pipeline: RECEIVE_CONTRACT });
  try {
    while (!stopping) {
      let rows = [];
      try { rows = stmt.all(sessionId, 'user', cursor); } catch (error) {
        await appendCommandLog(STATE_ROOT, { event: 'BRIDGE_READ_ERROR', transport: 'goose-bot', error: String(error?.code ?? error?.message ?? 'UNKNOWN').slice(0, 120) });
        rows = [];
      }
      for (const row of rows) {
        cursor = Math.max(cursor, Number(row.id));
        // 내부 주입 메시지(turn-context / 압축 요약 / 도구 응답)를 명령으로 오인하면
        // 실제로 없는 "지시"가 큐에 쌓인다 → metadata 로 걸러낸다(실제 텔레그램 사용자 발화만 통과).
        let meta = {};
        try { meta = JSON.parse(row.metadata_json ?? '{}') ?? {}; } catch { meta = {}; }
        if (meta.turnContext === true || meta.compactionSummary === true) continue;
        if (meta.userVisible !== true) continue;
        let parts = [];
        try { parts = JSON.parse(row.content_json); } catch { parts = []; }
        const texts = parts.filter((part) => part?.type === 'text' && typeof part.text === 'string').map((part) => part.text);
        if (texts.length === 0) continue; // toolResponse 등은 사용자 명령이 아니다
        const text = texts.join('\n').trim();
        if (!text) continue;
        const message = {
          updateId: Number(row.id),
          messageId: Number(row.id),
          chatId: pairedChatId,
          userId: pairedChatId,
          text,
          receivedAtMs: Date.now(),
        };
        try {
          const result = await pipeline.ingest(message);
          await appendCommandLog(STATE_ROOT, { event: 'BRIDGE_HANDLED', transport: 'goose-bot', mode: result.mode, kind: result.kind ?? null, messageRowId: row.id });
        } catch (error) {
          await appendCommandLog(STATE_ROOT, { event: 'BRIDGE_INGEST_ERROR', transport: 'goose-bot', messageRowId: row.id, error: String(error?.code ?? error?.message ?? 'UNKNOWN').slice(0, 120) });
        }
        writeOffset(STATE_ROOT, 'goose-bridge', cursor);
      }
      writeOffset(STATE_ROOT, 'goose-bridge', cursor);
      if (hasFlag('--once')) break;
      await new Promise((done) => { setTimeout(done, 1500); });
    }
    // 종료 전에 접수 응답/답변이 모두 실제로 나갔는지 기다린다(발송 유실 방지).
    await pipeline.drain(90_000);
  } finally {
    try { db.close(); } catch { /* ignore */ }
    releasePollerLock(lock.path);
    await appendCommandLog(STATE_ROOT, { event: 'BRIDGE_STOP', transport: 'goose-bot', cursor, ...pipeline.stats() });
  }
  process.exit(0);
}

print({ ok: false, reason: 'UNKNOWN_SUBCOMMAND', sub, usage: ['status', 'stop', 'resume', 'goal', 'poll', 'bridge'] });
process.exit(2);
