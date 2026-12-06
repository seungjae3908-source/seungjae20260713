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
import { readFileSync, existsSync, writeFileSync } from 'node:fs';
import { spawn as spawnCommand } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { createRuntime } from './runtime.mjs';
import { handleMessage, parseCommand, classifyControlKind } from './commands.mjs';
import { discoverServices, formatStatusText, readLoopCheckpoint } from './status-report.mjs';
import { answerQuestion, buildChatFacts, loadFreeChatProvider } from './chat-responder.mjs';
import { acknowledgeDirectives, appendDirective, readPendingDirectives } from './directive-inbox.mjs';
import { enqueueInstruction, finishInstruction, instructionStats, markSupersededDuplicates, recoverInstructions, takeNextInstruction, promoteInstruction, demoteInstruction, cancelInstruction, pendingOrder } from './instruction-queue.mjs';
import { discoverGatewayWorkRoots, enforceStop, hasRealWork, liveTasks, reapCutTurns } from './task-control.mjs';
import { discoverAgentTurns } from './agent-turn.mjs';
import { resolveActiveSession } from './session-resolver.mjs';
import { existsSync as fsExists, readFileSync as fsReadFileSync } from 'node:fs';
import {
  DEFAULT_WORK_CHAT_ID, FORBIDDEN_WORK_CHAT_ID,
  acquirePollerLock, loadAppBotConfig, loadGooseBotConfig, loadWorkReportConfig, normalizeUpdate, parseEnvFile,
  readOffset, releasePollerLock, resolveWorkTarget, sendTelegramMessage, sendWorkChatAction, sendWorkReport, writeOffset,
} from './telegram-transport.mjs';
import { appendCommandLog, controlPath, isHeld, pruneRegistry, readStopState, recordState, writeJsonAtomic } from './state-store.mjs';
import { advanceSession, bootstrapCursor, describeCursor, emptyCursorDoc, markHandled, migrateLegacyCursor, normalizeCursorDoc, sessionCursor } from './bridge-cursor.mjs';
import { createReceivePipeline, RECEIVE_CONTRACT, ACK_SLA_MS } from './receive-loop.mjs';
import { PEAK_RESUME_REASON, currentPeakWindowId, planPeakAction, executePeakAction } from './peak-control.mjs';
import { PEEK_STATE_FILE, createPeekControl } from './telegram-peek.mjs';
import { createOwnGateway, createTelegramApi, loadOffset, readAssistantMessages, spawnGooseAgent, setOwnTextParser } from './own-gateway.mjs';
import { MIRROR_CONTRACT, appendMirror, formatActivity, formatMirror, kstClock, mirrorPaths, readActivity, readMirror, setActivity } from './mirror-log.mjs';
import { listActiveTtys, readTapState, runTapOnce } from './mirror-tap.mjs';
import { acquireLease, heartbeatLease, leaseStatus, readLease, releaseLease } from './work-lease.mjs';

const REPO = resolve(dirname(new URL(import.meta.url).pathname), '../../..');
const argv = process.argv.slice(2);
// 서브커맨드는 위치와 무관하게 찾는다(--state-root 값과 혼동 금지).
const SUBCOMMANDS = new Set(['status', 'stop', 'suspend', 'resume', 'goal', 'ask', 'chat-serve', 'poll', 'bridge', 'dispatch', 'queue', 'latency', 'peak', 'own', 'mirror', 'lease', 'where', 'say', 'mirror-tap']);
const sub = argv.find((token) => SUBCOMMANDS.has(token)) ?? 'status';
const argValue = (flag, fallback = null) => { const index = argv.indexOf(flag); return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback; };
const hasFlag = (flag) => argv.includes(flag);

const STATE_ROOT = argValue('--state-root', '/var/lib/investment-research-production');
const LOOP_ID = argValue('--loop-id', 'app-dev');
const QUEUE = argValue('--queue', null);
const transport = argValue('--transport', 'cli');

function resolveAllowlist() {
  // 실제 결함(2026-12-06): 채팅 허용목록을 api-server/.env 의 TELEGRAM_CHAT_ID(= 자동매매방
  // -1004468062565)에서 가져왔다 → 그 방의 **누구나** /stop 을 실행할 수 있었다(권한 우회).
  // 이제 기본값은 작업 보고 전용 채팅(6174128992)이고, 상태 변경 명령은 userId 로만 인정된다.
  // (api-server/.env 는 더 이상 신뢰 소스가 아니다 — 자동매매방 값이 들어 있을 수 있다)
  const work = loadWorkReportConfig(REPO);
  const users = String(argValue('--allowed-users', DEFAULT_WORK_CHAT_ID)).split(',').map((value) => value.trim()).filter(Boolean);
  const chats = String(argValue('--allowed-chats', process.env.TELEGRAM_CONTROL_CHAT_ID ?? work.chatId ?? DEFAULT_WORK_CHAT_ID))
    .split(',').map((value) => value.trim())
    .filter((value) => value && value !== FORBIDDEN_WORK_CHAT_ID);
  return { users, chats };
}

const allow = resolveAllowlist();
const runtime = createRuntime({ stateRoot: STATE_ROOT, repoRoot: REPO, loopId: LOOP_ID, queuePath: QUEUE });

/**
 * 텔레그램 게이트웨이가 살아 있는가.
 *
 * 게이트웨이가 살아 있으면 사용자의 메시지는 **그 세션의 에이전트**에게도 전달된다.
 * 브리지가 같은 메시지로 resume/switch 를 또 실행하면 같은 작업이 두 번 스폰된다(중복 수정 사고).
 * 그래서 "작업을 새로 시작하는" 명령은 게이트웨이가 살아 있을 때 브리지에서 실행하지 않고,
 * 대화 세션에 위임한다(중단(/stop)은 즉시성이 생명이므로 예외 — 두 번 실행해도 멱등이다).
 */
function gatewayAlive() {
  try {
    const gateway = discoverServices().gateway;
    return gateway ? { alive: true, pid: gateway.pid } : { alive: false, pid: null };
  } catch { return { alive: false, pid: null }; }
}
/** 브리지(goose-bot) 경로에서 온 "작업 시작" 요청은 게이트웨이가 살아 있으면 위임한다. */
function delegateToLiveGateway(args) {
  if (String(args?.transport ?? '') !== 'goose-bot') return null;
  const gateway = gatewayAlive();
  if (!gateway.alive) return null;
  return { contract: 'goose-gateway-runtime', ok: true, reason: 'GATEWAY_ALIVE_DELEGATED', delegated: true, gatewayPid: gateway.pid };
}
/**
 * 사용자가 직접 "이어서 해" 로 재개한 경우를 기록한다.
 *   피크 자동 정지가 사용자의 명시적 재개를 즉시 되돌리면 "이어서 해"가 고장 난 것처럼 보인다.
 *   → 지금 피크 창 id 를 `peakOverrideWindowId` 로 남기고, 그 창에서는 자동 정지를 건너뛴다.
 *   (스케줄러가 스스로 재개한 경우에는 표시하지 않는다)
 */
async function noteUserResume(result, args) {
  try {
    if (result?.ok !== true) return result;
    const by = String(args?.by ?? '');
    if (by.startsWith('scheduler')) return result;
    const windowId = currentPeakWindowId();
    if (!windowId) return result;
    const doc = readStopState(STATE_ROOT, LOOP_ID);
    if (doc?.peakOverrideWindowId === windowId) return result;
    recordState(STATE_ROOT, 'RUNNING', {
      loopId: LOOP_ID, reason: doc?.reason ?? 'USER_RESUME_DURING_PEAK', by,
      peakOverrideWindowId: windowId,
      sessionId: doc?.sessionId ?? null,
    });
    await appendCommandLog(STATE_ROOT, { event: 'PEAK_OVERRIDE_SET', windowId, by });
  } catch { /* 표시 실패가 재개 자체를 막지 않는다 */ }
  return result;
}

const deps = {
  allowedUserIds: allow.users,
  allowedChatIds: allow.chats,
  stop: (args) => runtime.stop(args),
  /** 보류(SUSPENDED) — 피크타임 자동 일시정지도 이 경로를 쓴다(체크포인트 보존). */
  suspend: (args) => runtime.suspend(args),
  status: () => runtime.status(),
  resume: (args) => delegateToLiveGateway(args) ?? runtime.resume(args).then((result) => noteUserResume(result, args)),
  resumePrevious: (args) => delegateToLiveGateway(args) ?? runtime.resumePrevious(args).then((result) => noteUserResume(result, args)),
  switchGoal: (args) => delegateToLiveGateway(args) ?? runtime.switchGoal({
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
  /** "2번 먼저 해" / "이건 나중에 해" — 대기열 재정렬(작업 중단 없음). */
  reorder: async ({ ordinal = null, signal = null, by = 'telegram' } = {}) => {
    if (signal === 'DEMOTE') return demoteInstruction(STATE_ROOT, { position: ordinal, by });
    if (signal === 'ORDER') return { ok: false, reason: 'TARGET_NOT_FOUND', pending: pendingOrder(STATE_ROOT) };
    if (ordinal !== null && ordinal !== undefined) {
      const before = pendingOrder(STATE_ROOT);
      if (before.length === 0) return { ok: false, reason: 'NO_PENDING', pending: [] };
      return promoteInstruction(STATE_ROOT, { position: ordinal, by });
    }
    return { ok: false, reason: 'TARGET_NOT_FOUND', pending: pendingOrder(STATE_ROOT) };
  },
  cancelQueued: async ({ ordinal = null, by = 'telegram' } = {}) => cancelInstruction(STATE_ROOT, { position: ordinal, by }),
  pendingOrder: async () => pendingOrder(STATE_ROOT),
  resumeSession: (args) => delegateToLiveGateway(args) ?? runtime.resumeSession(args).then((result) => noteUserResume(result, args)),
  /**
   * 질문 응답.
   *
   * 사용자 요구(2026-12-06): "답변은 무료 AI 가 아니라 **작업하는 너**가 해야 한다. 그래야 안 헷갈린다."
   * 과거 구현은 무료 Gemini 로 답을 만들어 작업 세션의 답변과 **두 목소리**가 섞였다.
   * 이제 기본은 위임이다:
   *   - 접수만 즉시 알리고(수신 파이프라인 ACK), 실제 답변은 이 대화 세션의 에이전트가 한다.
   *   - 게이트웨이가 죽어 있으면 "답변을 만들 수 없다"를 정직하게 알린다(가짜 답변 금지).
   * 무료 AI 는 비상용으로만 남긴다: GATEWAY_FREE_AI=1
   */
  chat: async ({ text }) => {
    const summary = await runtime.status();
    const running = summary.state === 'RUNNING' || summary.state === 'STOP_PENDING';
    // 사용자 발언을 작업 흐름의 우편함에도 남긴다(작업 담당 흐름이 다음 사이클에서 확인).
    try { appendDirective(STATE_ROOT, { kind: 'note', text, by: `telegram:${process.pid}` }); } catch { /* ignore */ }
    if (process.env.GATEWAY_FREE_AI === '1') {
      const checkpoint = readLoopCheckpoint(STATE_ROOT, LOOP_ID).doc;
      const logPath = resolve(STATE_ROOT, 'ai-dev-loop', 'continuous.jsonl');
      let logTail = [];
      try { if (fsExists(logPath)) logTail = fsReadFileSync(logPath, 'utf8').trim().split('\n').slice(-5); } catch { logTail = []; }
      const facts = buildChatFacts({ summary, checkpoint, directives: readPendingDirectives(STATE_ROOT), logTail });
      const provider = loadFreeChatProvider();
      const answer = await answerQuestion({ question: text, facts, apiKey: provider.apiKey, model: provider.model });
      return { ok: true, reply: answer.text, model: answer.model, reason: answer.reason, taskAlive: running, state: summary.state, freeAi: true };
    }
    const gateway = gatewayAlive();
    if (!gateway.alive) {
      return {
        ok: true, silent: false, delegated: false, model: null, taskAlive: running, state: summary.state,
        reply: [
          '⚠️ 지금은 대화 세션(텔레그램 게이트웨이)이 연결되어 있지 않아 제가 답변을 만들 수 없습니다.',
          '• 확인: systemctl status goose-gateway',
          '• 게이트웨이가 살아나면 그 세션에서 질문을 다시 보내주세요.',
        ].join('\n'),
      };
    }
    // 게이트웨이가 살아 있으면 그 세션이 답한다 — 접수 ACK 로 충분하므로 중복 메시지를 보내지 않는다.
    return { ok: true, silent: true, delegated: true, model: null, taskAlive: running, state: summary.state, gatewayPid: gateway.pid };
  },
  formatStatus: formatStatusText,
  log: (entry) => appendCommandLog(STATE_ROOT, entry),
};

/* ── 피크타임 자동 일시정지/자동 재개 ────────────────────────────────────
 * 사용자 요구(2026-12-06): "피크타임 전에 하던 일 잠깐 멈췄다가, 피크타임 끝나면
 *   자동으로 알림 주고 다시 작업하는 걸 원해."
 *
 * 정책은 기존 AI 개발 루프와 동일(평일 10–13 / 15–19 KST + 10분 버퍼).
 * 안전 규칙:
 *   - 사용자가 "멈춰"(/stop) 한 상태는 절대 자동 재개하지 않는다(피크로 멈춘 PEAK_* 만 재개).
 *   - 실제 작업이 없으면 멈추지 않는다(빈 정지 → 자동 재개 시 무단 스폰 사고 방지).
 *   - 판정(planPeakAction)과 실행(executePeakAction)은 peak-control.mjs 의 순수/주입 구조를 쓴다.
 */
const PEAK_ACTION_RETRY_MS = 60_000;
const peakRuntime = { lastFailedAction: null, lastFailedAtMs: 0, failures: 0 };

/** registry + Gateway 실제 작업 자식까지 포함한 "작업 살아있음" 판정(디스패처와 공유). */
function workAliveProbe() {
  const registryLive = liveTasks(STATE_ROOT, LOOP_ID).filter((task) => task.role !== 'watchdog');
  if (registryLive.length > 0) return { busy: true, source: 'registry', count: registryLive.length };
  try {
    const real = hasRealWork({ stateRoot: STATE_ROOT, loopId: LOOP_ID });
    if (real.real) return { busy: true, source: real.source ?? 'hasRealWork', count: Number(real.count ?? 1) || 1, detail: real };
  } catch { /* 판정 실패 시 아래 패턴 검사로 폴백 */ }
  let roots = [];
  try { roots = discoverGatewayWorkRoots().roots; } catch { roots = []; }
  return { busy: roots.length > 0, source: roots.length > 0 ? 'gateway-work' : 'none', count: roots.length };
}

/** 피크 알림도 작업 보고와 같은 경로(전용 봇 → 6174128992)로만 보낸다. */
async function sendPeakNotice(text) {
  // 리허설용: 실제 발송 없이 로그만 남긴다(운영 상태를 건드리지 않는 검증에서 사용).
  if (String(process.env.GATEWAY_PEAK_NOTIFY_DRY ?? '') === '1') {
    await appendCommandLog(STATE_ROOT, { event: 'PEAK_NOTICE_DRY', preview: String(text).split('\n')[0] });
    return { ok: true, dry: true, chatId: null };
  }
  const workCfg = loadWorkReportConfig(REPO);
  const routing = resolveWorkTarget(null, { workChatId: workCfg.chatId, autoTradingChatId: workCfg.autoTradingChatId });
  const sent = await sendWorkReport(REPO, text, { chatId: routing.chatId, timeoutMs: 8_000 });
  await appendCommandLog(STATE_ROOT, {
    event: 'PEAK_NOTICE_SENT', bot: sent.bot ?? 'goose', chatId: sent.chatId,
    ok: sent.ok === true, status: sent.status ?? 0, routing: routing.reason,
  });
  return sent;
}

/** 피크 종료 후 재개: 대화 세션이 기록돼 있으면 '이어서 해'와 같은 세션 재개 경로를 쓴다. */
async function resumeForPeak({ by = 'scheduler:peak' } = {}) {
  const doc = readStopState(STATE_ROOT, LOOP_ID);
  if (doc?.sessionId) {
    const prompt = `피크 시간대가 끝나 자동으로 재개합니다. ${runtime.buildResumePrompt(doc?.work ?? null, doc)}`;
    const resumed = await runtime.resumeSession({ by, transport: 'scheduler', prompt });
    return { ...resumed, resumedFrom: 'session' };
  }
  return { ...(await runtime.resume({ by, transport: 'scheduler' })), resumedFrom: 'cycle' };
}

/**
 * 한 사이클 판정·실행. 반환값은 항상 plan(+executed) 이다.
 * @param {{execute?:boolean,dryRun?:boolean,nowMs?:number}} options
 */
async function runPeakCycle({ execute = true, dryRun = false, nowMs = Date.now(), assumeLive = false } = {}) {
  const enabled = String(process.env.GATEWAY_PEAK_CONTROL ?? '1') !== '0';
  const doc = readStopState(STATE_ROOT, LOOP_ID);
  const state = doc?.state ?? 'UNKNOWN';
  const live = workAliveProbe();
  const plan = planPeakAction({
    nowMs, state, reason: doc?.reason ?? null,
    liveWork: live.busy === true || assumeLive === true,
    autoPause: enabled, autoResume: enabled,
    overrideWindowId: doc?.peakOverrideWindowId ?? null,
  });
  if (assumeLive) plan.assumeLive = true;
  if (plan.action === 'NONE' || dryRun || !execute) {
    if (plan.action !== 'NONE') await appendCommandLog(STATE_ROOT, { event: 'PEAK_PLAN', action: plan.action, reason: plan.reason, dryRun: dryRun || !execute, state, liveWork: live.busy === true });
    return plan;
  }
  const now = Date.now();
  if (peakRuntime.lastFailedAction === plan.action && (now - peakRuntime.lastFailedAtMs) < PEAK_ACTION_RETRY_MS) {
    return { ...plan, action: 'NONE', reason: 'THROTTLED_AFTER_FAILURE', plannedAction: plan.action };
  }
  const executed = await executePeakAction({
    plan,
    suspend: (args) => runtime.suspend(args),
    resume: (args) => resumeForPeak(args),
    // 같은 동작이 반복 실패할 때 알림을 도배하지 않는다(첫 실패만 알리고, 성공하면 다시 알린다).
    notify: (text) => {
      if (peakRuntime.lastFailedAction === plan.action && peakRuntime.failures > 0) {
        return appendCommandLog(STATE_ROOT, { event: 'PEAK_NOTICE_SUPPRESSED', action: plan.action, failures: peakRuntime.failures });
      }
      return sendPeakNotice(text);
    },
    log: (entry) => appendCommandLog(STATE_ROOT, { ...entry, transport: 'scheduler' }),
    by: 'scheduler:peak',
  });
  if (executed.ok) { peakRuntime.lastFailedAction = null; peakRuntime.lastFailedAtMs = 0; peakRuntime.failures = 0; }
  else { peakRuntime.lastFailedAction = plan.action; peakRuntime.lastFailedAtMs = now; peakRuntime.failures += 1; }
  return { ...plan, executed };
}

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
  if (transport === 'cli') {
    await appendMirror(STATE_ROOT, { channel: 'cli', kind: 'control', text: `중단 요청(CLI): ${result?.ok ? '완료' : '실패'}` });
    setActivity(STATE_ROOT, { status: 'idle' });
    releaseLease(STATE_ROOT, { force: true });
  }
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
  if (transport === 'cli' && result?.ok === true) {
    const doc = readStopState(STATE_ROOT, LOOP_ID);
    await appendMirror(STATE_ROOT, { channel: 'cli', kind: 'control', text: `재개(CLI): ${doc?.goal ?? '이전 작업'}` });
  }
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

/* ── 채널 왕복 미러 데몬(① 터미널→텔레그램 ② 텔레그램→셸 창) ───────────
 * 표시 전용이다. 어떤 명령도 실행하지 않는다(Enter 주입 없음).
 */
if (sub === 'mirror-tap') {
  const dbPath = argValue('--sessions-db', '/root/.local/share/goose/sessions/sessions.db');
  const pushToTty = !hasFlag('--no-tty');
  const once = hasFlag('--once');
  const intervalMs = Number(argValue('--interval', '3')) * 1000 || 3_000;
  const workCfg = loadWorkReportConfig(REPO);
  const routing = resolveWorkTarget(null, { workChatId: workCfg.chatId, autoTradingChatId: workCfg.autoTradingChatId });
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const ownDoc = (() => { try { return JSON.parse(fsReadFileSync(controlPath(STATE_ROOT, 'own-gateway.json'), 'utf8')); } catch { return {}; } })();
  const gatewaySessionIds = [String(ownDoc?.sessionId ?? '')].filter(Boolean);
  const send = async (text) => sendWorkReport(REPO, text, { chatId: routing.chatId, timeoutMs: 8_000 });
  const log = (entry) => appendCommandLog(STATE_ROOT, { transport: 'mirror-tap', ...entry });
  const ttysNow = () => listActiveTtys();
  const noTyping = hasFlag('--no-typing');
  // ④ 서버(쉘) 작업 중이면 방에도 "입력 중…" — 어느 채널에서 하든 상태가 하나로 보이게 한다.
  const sendTyping = noTyping ? null : async (info) => {
    const sent = await sendWorkChatAction(REPO, 'typing', { chatId: routing.chatId, timeoutMs: 6_000 });
    if (!sent.ok && sent.description !== 'WORK_BOT_TOKEN_MISSING') {
      await log({ event: 'MIRROR_TAP_TYPING_FAILED', status: sent.status, description: sent.description });
    }
    return { ...sent, sessionId: info?.sessionId ?? null };
  };
  let previousBusy = false;
  const runCycle = async () => {
    const result = await runTapOnce({
      stateRoot: STATE_ROOT, db, send, gatewaySessionIds, pushToTty, ttys: ttysNow(),
      onMirror: (entry) => appendMirror(STATE_ROOT, entry), sendTyping,
    });
    // activity.json: 서버 작업 중이면 '진행 중(PC)'으로 표시, 끝나면 대기로 되돌린다.
    const busy = Boolean(result?.serverBusy?.busy);
    if (busy && !previousBusy) {
      setActivity(STATE_ROOT, { status: 'running', label: `서버(쉘) 작업 중 · ${result.serverBusy.sessionId ?? '세션 미확인'}`, channel: 'cli', owner: 'cli' });
    } else if (!busy && previousBusy) {
      const current = readActivity(STATE_ROOT);
      if (String(current?.channel ?? '') === 'cli' || String(current?.owner ?? '') === 'cli') setActivity(STATE_ROOT, { status: 'idle' });
    }
    previousBusy = busy;
    return result;
  };
  if (once) {
    const result = await runCycle();
    print({ ...result, ttys: ttysNow(), state: readTapState(STATE_ROOT) });
    process.exit(0);
  }
  await log({ event: 'MIRROR_TAP_START', pid: process.pid, pushToTty, intervalMs, chatId: routing.chatId, gatewaySessionIds, typing: !noTyping });
  let stopping = false;
  const shutdown = () => { stopping = true; };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  while (!stopping) {
    try {
      const result = await runCycle();
      if (result.forwarded.length > 0 || result.pushed > 0 || result.livePushed > 0) {
        await log({
          event: 'MIRROR_TAP_CYCLE',
          forwarded: result.forwarded.length,
          pushed: result.pushed,
          livePushed: result.livePushed,
          cursor: result.cursor,
          liveCursor: result.liveCursor,
          ttys: ttysNow().length,
        });
      }
    } catch (error) {
      await log({ event: 'MIRROR_TAP_ERROR', error: String(error?.code ?? error?.message ?? 'UNKNOWN').slice(0, 120) });
    }
    await new Promise((done) => setTimeout(done, intervalMs));
  }
  await log({ event: 'MIRROR_TAP_STOP', pid: process.pid });
  process.exit(0);
}

/* ── 서버 → 텔레그램 한 줄 보고(미러) ──────────────────────────────────
 * 사용: controller.mjs say --text "..." [--telegram] [--kind note|command|answer]
 * 이 명령은 **표시만** 한다(작업을 실행하지 않는다).
 */
if (sub === 'say') {
  const body = String(argValue('--text', '') ?? '').trim() || argv.slice(argv.indexOf('say') + 1).filter((token) => !token.startsWith('--')).join(' ');
  if (!body) { print({ ok: false, reason: 'TEXT_REQUIRED' }); process.exit(2); }
  const kind = String(argValue('--kind', 'note'));
  await appendMirror(STATE_ROOT, { channel: 'cli', kind, text: body });
  if (hasFlag('--telegram')) {
    const workCfg = loadWorkReportConfig(REPO);
    const routing = resolveWorkTarget(null, { workChatId: workCfg.chatId, autoTradingChatId: workCfg.autoTradingChatId });
    const sent = await sendWorkReport(REPO, `🖥 서버: ${body}`, { chatId: routing.chatId, timeoutMs: 8_000 });
    print({ ok: sent.ok === true, chatId: sent.chatId, status: sent.status ?? 0 });
    process.exit(sent.ok ? 0 : 3);
  }
  print({ ok: true, mirrored: true });
  process.exit(0);
}

/* ── 채널 미러(터미널 ↔ 텔레그램) · 실행자 리스 ──────────────────────── */
if (sub === 'mirror') {
  const limit = Math.max(1, Number(argValue('--tail', '30')) || 30);
  const sinceRaw = String(argValue('--since', '') ?? '').trim();
  let sinceMs = null;
  if (sinceRaw) {
    const match = /^(\d+)\s*([mhd])$/iu.exec(sinceRaw);
    if (!match) { print({ ok: false, reason: 'BAD_SINCE', hint: '예: --since 90m | 12h | 2d' }); process.exit(2); }
    const unitMs = match[2].toLowerCase() === 'm' ? 60_000 : (match[2].toLowerCase() === 'h' ? 3_600_000 : 86_400_000);
    sinceMs = Date.now() - (Number(match[1]) * unitMs);
  }
  const records = readMirror(STATE_ROOT, { limit, sinceMs });
  if (hasFlag('--json')) { print(records); process.exit(0); }
  const lines = formatMirror(records);
  print(lines.length > 0 ? lines.join('\n') : '(이력 없음)');
  process.exit(0);
}
if (sub === 'lease') {
  const action = String(argv[argv.indexOf('lease') + 1] ?? '').toLowerCase();
  const owner = String(argValue('--owner', 'cli'));
  if (action === 'acquire') {
    const result = acquireLease(STATE_ROOT, { owner, label: String(argValue('--label', owner)), ttlMs: Number(argValue('--ttl', '90')) * 1000 });
    if (result.ok) await appendMirror(STATE_ROOT, { channel: 'cli', kind: 'lease', text: `작업 리스 획득(${owner})` });
    print(result); process.exit(result.ok ? 0 : 3);
  }
  if (action === 'release') {
    const result = releaseLease(STATE_ROOT, { owner, force: hasFlag('--force') });
    if (result.ok) await appendMirror(STATE_ROOT, { channel: 'cli', kind: 'lease', text: `작업 리스 해제(${owner})` });
    print(result); process.exit(result.ok ? 0 : 3);
  }
  if (action === 'beat') { print(heartbeatLease(STATE_ROOT, { owner })); process.exit(0); }
  print(leaseStatus(STATE_ROOT)); process.exit(0);
}
if (sub === 'where') {
  const activity = readActivity(STATE_ROOT);
  const lease = leaseStatus(STATE_ROOT);
  const doc = readStopState(STATE_ROOT, LOOP_ID);
  const lines = [
    formatActivity(activity),
    `• 실행자(리스): ${lease.held ? `${lease.owner} (pid ${lease.lease?.pid ?? '?'})` : '없음 — 어느 채널이든 시작 가능'}`,
    `• 제어 상태: ${doc?.state ?? 'UNKNOWN'}${doc?.reason ? ` / ${doc.reason}` : ''}`,
    `• 대화 세션: ${doc?.sessionId ?? '(기록 없음)'}`,
  ];
  const recent = formatMirror(readMirror(STATE_ROOT, { limit: 8 }));
  if (recent.length > 0) lines.push('', '최근 이력(최신 8줄):', ...recent.map((line) => `  ${line}`));
  lines.push(
    '',
    '이어서 하기   : node tools/app-audit/gateway-control/controller.mjs resume',
    '미러 더 보기  : node tools/app-audit/gateway-control/controller.mjs mirror --tail 50',
    `실시간 감시   : tail -f ${mirrorPaths(STATE_ROOT).log}`,
  );
  print(hasFlag('--json') ? { activity, lease, state: doc?.state ?? null, recent } : lines.join('\n'));
  process.exit(0);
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

/* ── 자체 수신기(텔레그램 단일 채널, 우리가 getUpdates 소유) ──────────────
 * goose 기본 게이트웨이는 턴을 직렬화해서 "멈춰"가 수 분 늦게 도착했다.
 * 여기서는 폴링 루프가 에이전트 턴(자식 프로세스)에 막히지 않는다 → 중단이 즉시 먹는다.
 * 제어(중단/재개/상태)는 기존 `ask` 경로(handleMessage)를 서브프로세스로 호출해 단일 규칙을 재사용한다.
 */

/* ── 작업 중 질문 병렬 응답(Codex/Claude 처럼 "작업하면서 말 걸기") ────────────
 * 진행 중인 작업 턴은 그대로 두고, **다른 프로세스**(세션 공유 금지)가 답한다.
 * 근거는 진행 중 세션의 최근 assistant 기록이며, 기록에 없는 것은 추측하지 않는다.
 * 자원이 부족하면(MemAvailable < GATEWAY_CONSULT_MIN_FREE_MB) 병렬 응답을 건너뛰고 큐에 맡긴다.
 */
const CONSULT_TIMEOUT_MS = Number(process.env.GATEWAY_CONSULT_TIMEOUT_MS ?? '') || 180_000;
const CONSULT_MIN_FREE_MB = Number(process.env.GATEWAY_CONSULT_MIN_FREE_MB ?? '') || 700;

function memAvailableMb() {
  try {
    const raw = readFileSync('/proc/meminfo', 'utf8');
    const kb = Number(/MemAvailable:\s+(\d+)\s*kB/u.exec(raw)?.[1] ?? 0);
    return kb > 0 ? Math.round(kb / 1024) : 0;
  } catch { return 0; }
}

/** 병렬 질문 응답을 띄울 만한 여유가 있는가(모르면 보수적으로 판단). */
function consultResourceOk() {
  const mb = memAvailableMb();
  if (mb === 0) return false;
  return mb >= CONSULT_MIN_FREE_MB;
}

function buildConsultPrompt({ text, context }) {
  return [
    '역할: 사용자의 텔레그램 비서. 지금 다른 세션에서 실제 작업이 백그라운드로 계속 돌고 있다.',
    '사용자가 작업 중에 질문을 보냈다. 아래 [진행 기록]만 근거로 즉시 답한다.',
    '',
    '[진행 기록]',
    String(context ?? '').trim() || '(아직 남은 기록이 없다 — 작업이 방금 시작됐을 수 있다)',
    '',
    '[사용자 질문]',
    String(text ?? '').trim(),
    '',
    '규칙:',
    '1) 텔레그램으로 바로 보낼 한국어 답변만 쓴다. 인사·서론·메타설명 금지, 4000자 이내.',
    '2) 기록에 없는 사실은 추측하지 않는다. 모르면 "정확한 상태는 /status 로 확인" 안내.',
    '3) 도구·명령·파일 수정을 실행하지 않는다(진행 중 작업과 충돌 금지). 읽기 전용으로만 답한다.',
  ].join('\n');
}

/** 질문용 에이전트 실행(임시 세션, 짧은 상한, 시간 초과 시 종료). */
function spawnConsultAgent({ text, context, onExit }) {
  const child = spawnGooseAgent({
    text: buildConsultPrompt({ text, context }),
    sessionId: null,
    onExit,
    cwd: REPO,
    maxTurns: '6',
    env: { GOOSE_MODE: 'auto', GOOSE_CONSULT: '1' },
  });
  const timer = setTimeout(() => { try { child.kill('SIGTERM'); } catch { /* ignore */ } }, CONSULT_TIMEOUT_MS);
  timer.unref?.();
  child.on('exit', () => clearTimeout(timer));
  return child;
}

if (sub === 'own') {
  const goose = loadGooseBotConfig();
  if (!goose.token) { print({ ok: false, reason: 'GOOSE_BOT_TOKEN_MISSING' }); process.exit(2); }
  const dbPath = argValue('--sessions-db', '/root/.local/share/goose/sessions/sessions.db');
  const ownStatePath = controlPath(STATE_ROOT, 'own-gateway.json');
  let saved = {};
  try { saved = JSON.parse(readFileSync(ownStatePath, 'utf8')); } catch { saved = {}; }
  const sessionId = argValue('--session-id', null) ?? (String(process.env.GOOSE_OWN_SESSION_ID ?? '').trim() || null) ?? saved.sessionId ?? null;
  if (!sessionId) { print({ ok: false, reason: 'SESSION_ID_REQUIRED', hint: '--session-id <goose 세션 id>' }); process.exit(2); }
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const maxMsg = db.prepare('select coalesce(max(id),0) as maxId from messages where session_id = ?');
  const cursorOf = (sid) => Number(maxMsg.get(String(sid))?.maxId ?? 0) || 0;
  /** 제어/상태는 기존 단일 경로(ask → handleMessage)로 실행한다(규칙 중복 금지). */
  const runControlCli = async ({ text, control }) => {
    const args = [resolve(REPO, 'tools/app-audit/gateway-control/controller.mjs'), '--state-root', STATE_ROOT, '--loop-id', LOOP_ID, 'ask', '--text', String(text)];
    return await new Promise((done) => {
      const child = spawnCommand(process.execPath, args, { cwd: REPO });
      let out = '';
      let err = '';
      child.stdout?.on('data', (chunk) => { out += chunk.toString(); });
      child.stderr?.on('data', (chunk) => { err += chunk.toString(); });
      const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } }, 90_000);
      child.on('exit', (code) => {
        clearTimeout(timer);
        const textOut = out.trim();
        if (code === 0 && textOut) { done({ ok: true, text: textOut }); return; }
        done({ ok: false, text: `⚠️ 제어 실행 실패(code=${code})${err ? `: ${err.trim().slice(0, 120)}` : ''}` });
      });
      child.on('error', (error) => { clearTimeout(timer); done({ ok: false, text: `⚠️ 제어 실행 오류: ${String(error?.message ?? error).slice(0, 80)}` }); });
    });
  };
  const dryRun = hasFlag('--dry-run');
  // 세션 ID 를 상태 파일에 남긴다 → systemd 유닛이 --session-id 없이 기동해도 같은 세션을 이어간다.
  try { writeJsonAtomic(ownStatePath, { ...saved, sessionId, contract: 'goose-own-gateway/v1', updatedAtIso: new Date().toISOString() }); } catch { /* ignore */ }
  // --api-base 는 격리 e2e(가짜 텔레그램 서버)용. 운영 기본값은 실제 API.
  const api = createTelegramApi({ token: goose.token, baseUrl: argValue('--api-base', 'https://api.telegram.org') });
  if (dryRun) {
    const me = await api.getMe();
    print({
      dryRun: true, contract: 'goose-own-gateway/v1', sessionId, dbPath, allowedUsers: allow.users,
      token: me.ok ? { ok: true, username: me.result?.username, id: me.result?.id } : { ok: false, description: me.description },
      cursor: cursorOf(sessionId), offset: loadOffset(controlPath(STATE_ROOT, 'own-gateway-offset.json')),
    });
    process.exit(0);
  }
  const lock = acquirePollerLock(STATE_ROOT, 'own-gateway');
  if (!lock.acquired) { print({ ok: false, reason: lock.reason, holder: lock.holder ?? null }); process.exit(0); }
  setOwnTextParser(parseCommand);
  // 봇 자신의 발신 id — 자기 보고가 자기 입력으로 되돌아오는 루프를 막는다.
  let botSelfId = '';
  try { const self = await api.getMe(); botSelfId = String(self?.result?.id ?? ''); } catch { botSelfId = ''; }
  const gateway = createOwnGateway({
    api,
    allowedUserIds: allow.users,
    botUserId: botSelfId,
    sessionId,
    // 채널 미러 + 실행자 단일화 + 진행 배너
    onMirror: async (entry) => {
      await appendMirror(STATE_ROOT, entry);
      if (entry?.kind === 'task') setActivity(STATE_ROOT, { status: 'running', label: String(entry.text ?? '').replace(/^작업 시작: /u, ''), channel: 'telegram', owner: 'telegram' });
      if (entry?.kind === 'done' || entry?.kind === 'failed') setActivity(STATE_ROOT, { status: 'idle' });
    },
    acquireWorkLease: ({ label }) => acquireLease(STATE_ROOT, { owner: 'telegram', pid: process.pid, label }),
    releaseWorkLease: () => releaseLease(STATE_ROOT, { owner: 'telegram', pid: process.pid }),
    classifyControl: (parsed) => classifyControlKind(parsed, parsed?.raw ?? ''),
    runControl: runControlCli,
    spawnAgent: ({ text, sessionId: sid, onExit }) => spawnGooseAgent({
      text, sessionId: sid, onExit,
      cwd: REPO,
      env: { GOOSE_MODE: 'auto', GATEWAY_OWN: '1' },
    }),
    readAgentMessages: (afterId) => readAssistantMessages(db, sessionId, { afterId }),
    agentMessageCursor: () => cursorOf(sessionId),
    // 작업 중 질문 → 진행 기록을 문맥으로 주고 **별도 프로세스**가 답한다(작업 턴은 계속).
    readConsultContext: () => readAssistantMessages(db, sessionId, { latest: true, limit: 4 })
      .map((entry) => entry.text).join('\n---\n'),
    spawnConsult: ({ text, context, onExit }) => spawnConsultAgent({ text, context, onExit }),
    canRunConsult: () => consultResourceOk(),
    log: (entry) => appendCommandLog(STATE_ROOT, { transport: 'own-gateway', ...entry }),
    pollTimeoutSec: Number(argValue('--poll-timeout', '20')) || 20,
  });
  const writeOffset = (offset) => {
    try { writeJsonAtomic(controlPath(STATE_ROOT, 'own-gateway-offset.json'), { offset, updatedAtIso: new Date().toISOString() }); } catch { /* ignore */ }
  };
  let stopping = false;
  const shutdown = () => { stopping = true; gateway.stop(); };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  const offset = loadOffset(controlPath(STATE_ROOT, 'own-gateway-offset.json'));
  await appendCommandLog(STATE_ROOT, {
    event: 'OWN_GATEWAY_START', pid: process.pid, sessionId, offset,
    allowedUsers: allow.users, dbPath, contract: 'goose-own-gateway/v1',
  });
  if (hasFlag('--once')) {
    const result = await gateway.pollOnce({ offset, timeoutSec: 0 });
    await gateway.settle();
    print({ ok: result.ok, conflict: result.conflict === true, handled: result.handled, offset: result.offset, stats: gateway.stats() });
    if (result.offset !== offset) writeOffset(result.offset);
    db.close();
    releasePollerLock(lock.path);
    process.exit(0);
  }
  try {
    await gateway.run({ offset });
  } finally {
    try { db.close(); } catch { /* ignore */ }
    releasePollerLock(lock.path);
    await appendCommandLog(STATE_ROOT, { event: 'OWN_GATEWAY_STOP', stats: gateway.stats() });
  }
  process.exit(0);
}

/* ── 피크타임 판정/실행(1회) ───────────────────────────────────────────── */
if (sub === 'peak') {
  const atRaw = argValue('--at', null);
  const atMs = atRaw ? Date.parse(atRaw) : null;
  const plan = await runPeakCycle({
    dryRun: hasFlag('--dry-run') || hasFlag('--plan-only'),
    execute: !hasFlag('--plan-only'),
    nowMs: Number.isFinite(atMs) ? Number(atMs) : Date.now(),
    assumeLive: hasFlag('--assume-live'),
  });
  if (hasFlag('--json')) print(plan);
  else {
    print([
      `피크 판정: ${plan.peak?.peak === true ? '피크 구간' : '피크 아님'}${plan.peak?.windowId ? ` (${plan.peak.windowId})` : ''}`,
      `현재 상태: ${plan.state}${plan.executed ? ` → 실행: ${plan.executed.action} (${plan.executed.reason})` : ''}`,
      `판정: ${plan.action} / ${plan.reason}`,
      plan.peak?.resumeAtMs ? `자동 재개 예정: ${new Date(plan.peak.resumeAtMs).toISOString()}` : null,
      plan.notifyText ? `\n${plan.notifyText}` : null,
    ].filter(Boolean).join('\n'));
  }
  process.exit(0);
}

/* ── 지시 순차 처리기(작업이 끝난 뒤 FIFO 로 하나씩 실행) ───────────────── */
if (sub === 'dispatch') {
  const recovered = recoverInstructions(STATE_ROOT);
  const dedupe = markSupersededDuplicates(STATE_ROOT);
  // registry 에 같은 taskId 가 RUNNING/EXITED 로 중복 남으면 "작업 없음" 판정이 흔들린다.
  const registryPruned = pruneRegistry(STATE_ROOT);
  /** registry + Gateway 실제 작업 자식까지 포함한 "작업 살아있음" 판정(피크 판정과 같은 기준). */
  const workAlive = () => workAliveProbe();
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
  let holdReported = null;
  while (!stopping) {
    // 피크타임 자동 일시정지/자동 재개(가장 먼저 판정 — 정지/재개는 대기 지시보다 우선).
    try {
      const peak = await runPeakCycle();
      if (peak?.action === 'PAUSE' || peak?.action === 'RESUME') {
        await appendCommandLog(STATE_ROOT, { event: 'PEAK_CYCLE', action: peak.action, reason: peak.reason, executed: peak.executed ?? null });
      }
    } catch (error) {
      await appendCommandLog(STATE_ROOT, { event: 'PEAK_CYCLE_ERROR', error: String(error?.code ?? error?.message ?? 'UNKNOWN').slice(0, 120) });
    }
    // STOPPED 인 동안에는 새로 생긴 Gateway 작업 자손을 계속 제거한다(진행 중 턴 강제 중단).
    try { await enforceStop({ stateRoot: STATE_ROOT, loopId: LOOP_ID }); } catch (error) { await appendCommandLog(STATE_ROOT, { event: 'STOP_ENFORCE_ERROR', error: String(error?.message ?? error).slice(0, 120) }); }
    // /new 직후: 이전 대화 턴이 다시 띄우는 작업 자식만 계속 걷어낸다(세션은 보존).
    try { await reapCutTurns({ stateRoot: STATE_ROOT, loopId: LOOP_ID }); } catch (error) { await appendCommandLog(STATE_ROOT, { event: 'CUT_TURN_REAP_ERROR', error: String(error?.message ?? error).slice(0, 120) }); }
    // 보류(SUSPENDED)/중단(STOPPED) 상태에서는 대기 지시를 자동 실행하지 않는다(자동 재개 금지).
    //   실제 결함: isHeld 를 import 만 하고 쓰지 않아, 보류 상태에서도 대기 'new-goal' 지시가
    //   워커를 스폰할 수 있었다(운영 반영 중 발견). 반드시 workAlive 판정보다 먼저 검사한다.
    const held = isHeld(STATE_ROOT, LOOP_ID);
    if (held.held) {
      if (holdReported !== held.state) {
        await appendCommandLog(STATE_ROOT, {
          event: 'DISPATCH_HELD', state: held.state, reason: held.doc?.reason ?? null,
          stopSeq: held.doc?.stopSeq ?? null, pending: instructionStats(STATE_ROOT).PENDING ?? null,
        });
        holdReported = held.state;
      }
      if (hasFlag('--once')) { print({ ok: true, reason: 'HELD', state: held.state, processed }); break; }
      await new Promise((done) => { setTimeout(done, 2000); });
      continue;
    }
    holdReported = null;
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

/* ── bridge cursor: 세션별 읽기 위치(파일 + .bak 사본) ─────────────────── */
const BRIDGE_CURSOR_FILE = 'goose-bridge-cursor.json';

/**
 * cursor 문서를 읽는다. 우선순위:
 *   1) goose-bridge-cursor.json (v2)
 *   2) goose-bridge-cursor.json.bak (원자적 교체 찰나에 파일이 깨진 경우)
 *   3) 레거시 goose-bridge-offset.json ({offset:N}) → 세션 맵 없이 lastHandledId 로 승계
 *   4) 아무 것도 없으면 bootstrap(현재 전역 max id) — 과거 명령 재실행 금지
 * 어느 경로로 읽었는지를 반환해 로그에 남긴다(다음 사고 때 바로 추적 가능).
 */
function loadBridgeCursorDoc({ globalMaxId = 0, fromStart = false, reset = false } = {}) {
  const path = controlPath(STATE_ROOT, BRIDGE_CURSOR_FILE);
  if (reset) {
    const doc = emptyCursorDoc();
    return { doc, source: 'reset' };
  }
  for (const candidate of [path, `${path}.bak`]) {
    if (!existsSync(candidate)) continue;
    try {
      const raw = JSON.parse(readFileSync(candidate, 'utf8'));
      const doc = raw && typeof raw === 'object' && raw.sessions && typeof raw.sessions === 'object'
        ? normalizeCursorDoc(raw)
        : (migrateLegacyCursor(raw) ?? null);
      if (doc) return { doc, source: candidate === path ? 'main' : 'bak' };
    } catch { /* 다음 후보로 */ }
  }
  if (fromStart) return { doc: emptyCursorDoc(), source: 'from-start' };
  const legacy = Number(readOffset(STATE_ROOT, 'goose-bridge'));
  if (Number.isFinite(legacy) && legacy > 0) {
    const doc = migrateLegacyCursor({ offset: legacy });
    if (doc) return { doc, source: 'legacy-offset' };
  }
  return { doc: bootstrapCursor(emptyCursorDoc(), globalMaxId), source: 'bootstrap' };
}

/** 원자적 쓰기(tmp → fsync → rename) + 직전 내용 .bak 보존. */
function saveBridgeCursorDoc(doc) {
  const path = controlPath(STATE_ROOT, BRIDGE_CURSOR_FILE);
  doc.updatedAtIso = new Date().toISOString();
  try {
    if (existsSync(path)) writeFileSync(`${path}.bak`, readFileSync(path), { mode: 0o600 });
  } catch { /* 사본 실패가 커서 저장을 막지 않는다 */ }
  writeJsonAtomic(path, doc);
  return path;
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
  // 세션 ID 는 기본적으로 자동 추적한다. (고정하려면 --session-id 로 명시)
  //   실측 결함: 기본값 '20261126_1' 고정 → 세션이 20261206_1 로 회전한 뒤 bridge 가
  //   사용자의 /stop·질문을 하나도 보지 못했다(응답 없음 + 중단 안 됨).
  const pinnedSessionId = argValue('--session-id', null);
  const lock = acquirePollerLock(STATE_ROOT, 'goose-bridge');
  if (!lock.acquired) { print({ ok: false, reason: lock.reason, holder: lock.holder ?? null }); process.exit(0); }
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath, { readOnly: true });
  // 세션 하나만 읽는다. id 하한은 "그 세션의 커서"(다른 세션/toolResponse 가 밀어올리지 못한다).
  const stmt = db.prepare('select id, session_id, role, content_json, metadata_json from messages where session_id = ? and role = ? and id > ? order by id asc limit 200');
  const maxIdStmt = db.prepare('select coalesce(max(id),0) as maxId from messages');
  const globalMaxId = Number(maxIdStmt.get()?.maxId ?? 0) || 0;
  // 운영 DB 를 --from-start 로 훑으면 과거 명령이 통째로 재실행된다(수천 건). dry-run 일 때만 허용.
  if (hasFlag('--from-start') && !hasFlag('--dry-run') && !pinnedSessionId) {
    print({ ok: false, reason: 'FROM_START_REQUIRES_DRY_RUN_OR_SESSION', hint: '--from-start --dry-run 또는 --from-start --session-id <id>' });
    process.exit(2);
  }
  const loadedCursor = loadBridgeCursorDoc({
    globalMaxId,
    fromStart: hasFlag('--from-start'),
    reset: hasFlag('--reset-cursor'),
  });
  const cursorDoc = loadedCursor.doc;
  await appendCommandLog(STATE_ROOT, {
    event: 'BRIDGE_CURSOR_READY', transport: 'goose-bot', source: loadedCursor.source,
    globalMaxId, ...describeCursor(cursorDoc), fromStart: hasFlag('--from-start'), reset: hasFlag('--reset-cursor'),
  });
  saveBridgeCursorDoc(cursorDoc);
  /** 레거시 오프셋 파일은 더 이상 쓰지 않는다(읽기 전용 마이그레이션 소스). */
  let cursor = Number(cursorDoc.lastHandledId ?? 0) || 0;
  let lastSessionId = null;
  /** 매 회차 활성 세션을 다시 계산한다(회전 자동 추적). */
  const currentSession = () => {
    const resolved = resolveActiveSession(db, { fallbackSessionId: pinnedSessionId ?? lastSessionId });
    if (resolved.sessionId && resolved.sessionId !== lastSessionId) {
      void appendCommandLog(STATE_ROOT, {
        event: 'BRIDGE_SESSION_RESOLVED', transport: 'goose-bot',
        sessionId: resolved.sessionId, previousSessionId: lastSessionId, reason: resolved.reason,
        lastUserMessageId: resolved.lastUserMessageId, pinned: Boolean(pinnedSessionId),
      });
      lastSessionId = resolved.sessionId;
    }
    return resolved;
  };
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

  /**
   * 긴급 제어 레인(텔레그램 큐 엿보기).
   *   게이트웨이는 턴을 직렬화하므로, 긴 작업 중에는 새 메시지를 읽지 않는다.
   *   그동안 "멈춰"는 Telegram 큐에만 남아 있고 sessions.db 에는 없다 → 브리지가 볼 수 없다.
   *   그래서 작업이 실제로 돌고 있을 때만 getUpdates 를 **offset 없이** 엿보고(비파괴),
   *   중단/재개/순서변경만 즉시 실행한다(작업 지시·질문은 가로채지 않는다).
   */
  // 자체 수신기(own-gateway)가 켜져 있으면 엿보기는 필요 없고 오히려 409 경쟁만 만든다 → 자동 비활성.
  const ownReceiverAlive = () => {
    try { return listProcesses().some((entry) => /gateway-control\/controller\.mjs/u.test(String(entry.cmdline ?? '')) && /\bown\b/u.test(String(entry.cmdline ?? ''))); } catch { return false; }
  };
  const peekEnabled = String(process.env.GATEWAY_PEEK_CONTROL ?? '1') !== '0' && !ownReceiverAlive();
  // 안전 밸브: 엿보기가 게이트웨이를 죽였는지(PID 변경/소멸) 확인한다.
  //   죽었다면 즉시 엿보기를 15분간 끄고 로그를 남긴다 — 반복 재시작으로 턴을 망가뜨리지 않기 위해.
  let peekGatewayPid = gatewayAlive().pid;
  let peekDisabledUntilMs = 0;
  const peekControl = peekEnabled ? createPeekControl({
    token: goose.token,
    statePath: controlPath(STATE_ROOT, PEEK_STATE_FILE),
    allowedUserIds: deps.allowedUserIds,
    classify: (text) => classifyControlKind(parseCommand(text), text),
    handle: (item) => pipeline.ingest({ updateId: item.updateId, messageId: item.messageId, chatId: item.chatId, userId: item.userId, text: item.text, receivedAtMs: Date.now() }),
    log: (entry) => appendCommandLog(STATE_ROOT, entry),
  }) : null;

  process.on('SIGTERM', () => { stopping = true; });
  process.on('SIGINT', () => { stopping = true; });
  const initialSession = currentSession();
  await appendCommandLog(STATE_ROOT, {
    event: 'BRIDGE_START', transport: 'goose-bot', pid: process.pid, cursor,
    cursorDoc: describeCursor(cursorDoc), cursorSource: loadedCursor.source,
    sessionId: initialSession.sessionId, sessionReason: initialSession.reason,
    pinnedSessionId: pinnedSessionId ?? null, pipeline: RECEIVE_CONTRACT,
  });
  // 같은 행에서 ingest 가 반복 실패하면(손상된 content 등) 영원히 재시도해 뒤 메시지를 막는다.
  //   3회 실패 후에는 그 행을 건너뛰고 BRIDGE_MESSAGE_DROPPED 로 남긴다(조용한 유실 금지).
  const failures = new Map();
  try {
    while (!stopping) {
      // ① 긴급 제어 레인: 작업이 도는 동안 게이트웨이는 폴링하지 않는다 → 중단/재개를 직접 확인.
      if (peekControl && !dryRun && Date.now() >= peekDisabledUntilMs && workAliveProbe().busy) {
        try {
          const peeked = await peekControl.runOnce();
          if (peeked?.handled?.length > 0) {
            await appendCommandLog(STATE_ROOT, { event: 'PEEK_CYCLE', transport: 'goose-bot', handled: peeked.handled });
          }
          // 게이트웨이가 살아있는지 확인 — 엿보기 때문에 죽었다면 즉시 중단한다.
          const current = gatewayAlive();
          if (!current.alive || (peekGatewayPid && current.pid !== peekGatewayPid)) {
            peekDisabledUntilMs = Date.now() + 15 * 60_000;
            await appendCommandLog(STATE_ROOT, {
              event: 'PEEK_GATEWAY_UNSTABLE', transport: 'goose-bot', alive: current.alive,
              pidBefore: peekGatewayPid ?? null, pidAfter: current.pid ?? null, disableMs: 15 * 60_000,
            });
          } else { peekGatewayPid = current.pid ?? peekGatewayPid; }
        } catch (error) {
          await appendCommandLog(STATE_ROOT, { event: 'PEEK_LOOP_ERROR', transport: 'goose-bot', error: String(error?.code ?? error?.message ?? 'UNKNOWN').slice(0, 120) });
        }
      }
      const activeSession = currentSession();
      const sessionId = activeSession.sessionId;
      // 핵심: 커서는 "그 세션의" 커서다. 다른 세션의 행이 커서를 밀어올리지 못한다(P0 사고 원인).
      cursor = sessionId ? sessionCursor(cursorDoc, sessionId) : 0;
      let rows = [];
      try { rows = sessionId ? stmt.all(sessionId, 'user', cursor) : []; } catch (error) {
        await appendCommandLog(STATE_ROOT, { event: 'BRIDGE_READ_ERROR', transport: 'goose-bot', error: String(error?.code ?? error?.message ?? 'UNKNOWN').slice(0, 120) });
        rows = [];
      }
      for (const row of rows) {
        const rowSession = String(row.session_id ?? '');
        if (rowSession !== String(sessionId ?? '')) {
          // 세션 스코프 쿼리라 원칙적으로 올 수 없다. 오면 커서를 건드리지 않고 넘긴다.
          await appendCommandLog(STATE_ROOT, { event: 'BRIDGE_SKIPPED_FOREIGN_SESSION', transport: 'goose-bot', rowSession, activeSession: sessionId, messageRowId: row.id });
          continue;
        }
        // 내부 주입 메시지(turn-context / 압축 요약 / 도구 응답)를 명령으로 오인하면
        // 실제로 없는 "지시"가 큐에 쌓인다 → metadata 로 걸러낸다(실제 텔레그램 사용자 발화만 통과).
        let meta = {};
        try { meta = JSON.parse(row.metadata_json ?? '{}') ?? {}; } catch { meta = {}; }
        if (meta.turnContext === true || meta.compactionSummary === true || meta.userVisible !== true) {
          // 스킵 행은 커서만 올린다(다음 회차에 다시 읽지 않게). 저장은 배치 끝에서 한 번만 한다
          // — 행마다 fsync 하면 toolResponse 수천 건을 따라잡을 때 디스크가 병목이 된다.
          advanceSession(cursorDoc, sessionId, row.id);
          cursor = Number(row.id);
          continue;
        }
        let parts = [];
        try { parts = JSON.parse(row.content_json); } catch { parts = []; }
        const texts = parts.filter((part) => part?.type === 'text' && typeof part.text === 'string').map((part) => part.text);
        const text = texts.join('\n').trim();
        if (texts.length === 0 || !text) {
          // toolResponse 등은 사용자 명령이 아니다 — 커서만 전진(다시 읽지 않는다).
          advanceSession(cursorDoc, sessionId, row.id);
          cursor = Number(row.id);
          continue;
        }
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
          markHandled(cursorDoc, row.id, sessionId);
          saveBridgeCursorDoc(cursorDoc);
          cursor = Number(row.id);
          await appendCommandLog(STATE_ROOT, { event: 'BRIDGE_HANDLED', transport: 'goose-bot', mode: result.mode, kind: result.kind ?? null, messageRowId: row.id, sessionId });
        } catch (error) {
          const attempts = (failures.get(row.id) ?? 0) + 1;
          failures.set(row.id, attempts);
          await appendCommandLog(STATE_ROOT, { event: 'BRIDGE_INGEST_ERROR', transport: 'goose-bot', messageRowId: row.id, sessionId, attempts, error: String(error?.code ?? error?.message ?? 'UNKNOWN').slice(0, 120) });
          if (attempts >= 3) {
            failures.delete(row.id);
            advanceSession(cursorDoc, sessionId, row.id);
            saveBridgeCursorDoc(cursorDoc);
            cursor = Number(row.id);
            await appendCommandLog(STATE_ROOT, { event: 'BRIDGE_MESSAGE_DROPPED', transport: 'goose-bot', messageRowId: row.id, sessionId, attempts });
          }
        }
      }
      if (rows.length > 0) saveBridgeCursorDoc(cursorDoc);
      if (hasFlag('--once')) break;
      await new Promise((done) => { setTimeout(done, 1500); });
    }
    // 종료 전에 접수 응답/답변이 모두 실제로 나갔는지 기다린다(발송 유실 방지).
    await pipeline.drain(90_000);
  } finally {
    try { db.close(); } catch { /* ignore */ }
    releasePollerLock(lock.path);
    await appendCommandLog(STATE_ROOT, { event: 'BRIDGE_STOP', transport: 'goose-bot', cursor, cursorDoc: describeCursor(cursorDoc), ...pipeline.stats() });
  }
  process.exit(0);
}

print({ ok: false, reason: 'UNKNOWN_SUBCOMMAND', sub, usage: ['status', 'stop', 'resume', 'goal', 'poll', 'bridge'] });
process.exit(2);
