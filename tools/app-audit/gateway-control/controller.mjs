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
import { appendDirective, readPendingDirectives } from './directive-inbox.mjs';
import { enqueueInstruction, finishInstruction, instructionStats, markSupersededDuplicates, recoverInstructions, takeNextInstruction } from './instruction-queue.mjs';
import { liveTasks } from './task-control.mjs';
import { existsSync as fsExists, readFileSync as fsReadFileSync } from 'node:fs';
import {
  acquirePollerLock, loadAppBotConfig, loadGooseBotConfig, normalizeUpdate, parseEnvFile,
  readOffset, releasePollerLock, sendTelegramMessage, writeOffset,
} from './telegram-transport.mjs';
import { appendCommandLog } from './state-store.mjs';

const REPO = resolve(dirname(new URL(import.meta.url).pathname), '../../..');
const argv = process.argv.slice(2);
// 서브커맨드는 위치와 무관하게 찾는다(--state-root 값과 혼동 금지).
const SUBCOMMANDS = new Set(['status', 'stop', 'resume', 'goal', 'ask', 'chat-serve', 'poll', 'bridge', 'dispatch', 'queue']);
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
  switchGoal: (args) => runtime.switchGoal({
    ...args,
    runner: argValue('--runner', 'goose'),
    localCommand: argValue('--cmd', null),
    localArgs: String(argValue('--args', '')).split(' ').filter(Boolean),
  }),
  isBusy: async () => liveTasks(STATE_ROOT, LOOP_ID).filter((task) => task.role !== 'watchdog').length > 0,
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
  const cfg = loadAppBotConfig(REPO);
  let stopping = false;
  process.on('SIGTERM', () => { stopping = true; });
  process.on('SIGINT', () => { stopping = true; });
  await appendCommandLog(STATE_ROOT, { event: 'DISPATCHER_START', pid: process.pid, recovered, dedupe });
  let processed = 0;
  while (!stopping) {
    const busy = liveTasks(STATE_ROOT, LOOP_ID).filter((task) => task.role !== 'watchdog').length > 0;
    if (busy) {
      if (hasFlag('--once')) { print({ ok: true, reason: 'BUSY', processed }); break; }
      await new Promise((done) => { setTimeout(done, 3000); });
      continue;
    }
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
    if (hasFlag('--send') && cfg.token && cfg.chatId) {
      // 발송 실패(네트워크/타임아웃)가 처리기를 죽이면 대기열이 멈춘다 → 반드시 격리한다.
      let sent = { ok: false, status: 0, description: 'NOT_ATTEMPTED' };
      try {
        sent = await sendTelegramMessage(cfg.token, argValue('--send-to', cfg.chatId), reply);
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
    const cfg = loadAppBotConfig(REPO);
    const sent = await sendTelegramMessage(cfg.token, cfg.chatId, handled.reply);
    print({ kind: handled.kind, ok: handled.ok, sent, reply: handled.reply });
  } else {
    print(hasFlag('--json') ? handled : handled.reply);
  }
  process.exit(handled.ok ? 0 : 3);
}

/* ── 기존 app bot long-poll ───────────────────────────────────────────── */
if (sub === 'poll') {
  const cfg = loadAppBotConfig(REPO);
  if (!cfg.token) { print({ ok: false, reason: 'APP_BOT_TOKEN_MISSING' }); process.exit(2); }
  // 주입 모드는 getUpdates 를 소비하지 않으므로 폴러 락이 필요 없다(운영 폴러와 공존).
  const injectMode = hasFlag('--inject-file');
  const lock = injectMode ? { acquired: true, path: null } : acquirePollerLock(STATE_ROOT, 'app-bot');
  if (!lock.acquired) { print({ ok: false, reason: lock.reason, holder: lock.holder ?? null }); process.exit(0); }
  let offset = readOffset(STATE_ROOT, 'app-bot');
  let stopping = false;
  // 실제 수신 경로(normalizeUpdate → handleMessage)를 그대로 태우는 주입 모드.
  if (hasFlag('--inject-file')) {
    const file = argValue('--inject-file', null);
    const updates = JSON.parse(fsReadFileSync(file, 'utf8'));
    const out = [];
    for (const update of updates) {
      const message = normalizeUpdate(update);
      if (!message) { out.push({ skip: true, updateId: update?.update_id ?? null }); continue; }
      const handled = await handleMessage({ text: message.text, userId: message.userId, chatId: message.chatId, deps, transport: 'app-bot' });
      let sent = null;
      if (hasFlag('--send')) {
        // 1차: 메시지가 온 chat 으로 응답. 실패하면(예: 봇이 DM 을 시작할 수 없는 사용자) 설정된 채널로 보낸다.
        try { sent = await sendTelegramMessage(cfg.token, message.chatId || cfg.chatId, handled.reply); }
        catch (error) { sent = { ok: false, status: 0, description: String(error?.code ?? 'SEND_FAILED').slice(0, 80) }; }
        if (!sent.ok && cfg.chatId && String(cfg.chatId) !== String(message.chatId)) {
          const fallback = await sendTelegramMessage(cfg.token, cfg.chatId, handled.reply);
          sent = { ...fallback, fallbackFrom: message.chatId };
        }
      }
      out.push({ kind: handled.kind, ok: handled.ok, reply: handled.reply, sent });
      await appendCommandLog(STATE_ROOT, { event: 'INJECT_HANDLED', kind: handled.kind, ok: handled.ok, sent: sent?.ok ?? null });
    }
    releasePollerLock(lock.path);
    print(hasFlag('--json') ? out : out.map((entry) => `[${entry.kind}] ${String(entry.reply).split('\n')[0]}`).join('\n'));
    process.exit(0);
  }
  process.on('SIGTERM', () => { stopping = true; });
  process.on('SIGINT', () => { stopping = true; });
  await appendCommandLog(STATE_ROOT, { event: 'POLLER_START', transport: 'app-bot', pid: process.pid, offset });
  try {
    while (!stopping) {
      const response = await fetch(`https://api.telegram.org/bot${cfg.token}/getUpdates?timeout=25&limit=20&offset=${offset}`, { signal: AbortSignal.timeout(40_000) })
        .then(async (res) => ({ status: res.status, json: await res.json().catch(() => null) }))
        .catch((error) => ({ status: 0, json: null, error: String(error?.message ?? '') }));
      if (response.status === 409) {
        await appendCommandLog(STATE_ROOT, { event: 'POLLER_CONFLICT', transport: 'app-bot', detail: 'another getUpdates consumer' });
        break;
      }
      const updates = Array.isArray(response.json?.result) ? response.json.result : [];
      for (const update of updates) {
        offset = Math.max(offset, Number(update.update_id ?? 0) + 1);
        const message = normalizeUpdate(update);
        if (!message) continue;
        const handled = await handleMessage({ text: message.text, userId: message.userId, chatId: message.chatId, deps, transport: 'app-bot' });
        if (hasFlag('--dry-run')) {
          print({ dryRun: true, kind: handled.kind, ok: handled.ok, reply: handled.reply });
        } else {
          const sent = await sendTelegramMessage(cfg.token, message.chatId || cfg.chatId, handled.reply);
          await appendCommandLog(STATE_ROOT, { event: 'POLLER_REPLY', transport: 'app-bot', kind: handled.kind, sent: sent.ok, status: sent.status });
        }
        if (handled.kind === 'stop' || handled.kind === 'goal') {
          // 제어 명령은 1건 처리 후 즉시 응답해야 한다(대기 금지).
          writeOffset(STATE_ROOT, 'app-bot', offset);
        }
      }
      writeOffset(STATE_ROOT, 'app-bot', offset);
      if (hasFlag('--once')) break;
      if (updates.length === 0) await new Promise((done) => { setTimeout(done, 1000); });
    }
  } finally {
    releasePollerLock(lock.path);
    await appendCommandLog(STATE_ROOT, { event: 'POLLER_STOP', transport: 'app-bot', pid: process.pid, offset });
  }
  process.exit(0);
}

/* ── 기존 Goose 봇 연동(수신 소비자 교체 없음) ─────────────────────────── */
if (sub === 'bridge') {
  const goose = loadGooseBotConfig();
  const pairedChatId = String(argValue('--chat-id', '6174128992'));
  if (!goose.token) { print({ ok: false, reason: 'GOOSE_BOT_TOKEN_MISSING' }); process.exit(2); }
  const dbPath = argValue('--sessions-db', '/root/.local/share/goose/sessions/sessions.db');
  const sessionId = argValue('--session-id', '20261126_1');
  const lock = acquirePollerLock(STATE_ROOT, 'goose-bridge');
  if (!lock.acquired) { print({ ok: false, reason: lock.reason, holder: lock.holder ?? null }); process.exit(0); }
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const stmt = db.prepare('select id, role, content_json from messages where session_id = ? and role = ? and id > ? order by id asc limit 50');
  let cursor = readOffset(STATE_ROOT, 'goose-bridge');
  if (cursor === 0 && !hasFlag('--from-start')) {
    const row = db.prepare('select coalesce(max(id),0) as maxId from messages where session_id = ?').get(sessionId);
    cursor = Number(row?.maxId ?? 0); // 최초 시작 시 과거 메시지를 재실행하지 않는다.
    writeOffset(STATE_ROOT, 'goose-bridge', cursor);
  }
  let stopping = false;
  process.on('SIGTERM', () => { stopping = true; });
  process.on('SIGINT', () => { stopping = true; });
  await appendCommandLog(STATE_ROOT, { event: 'BRIDGE_START', transport: 'goose-bot', pid: process.pid, cursor, sessionId });
  try {
    while (!stopping) {
      const rows = stmt.all(sessionId, 'user', cursor);
      for (const row of rows) {
        cursor = Math.max(cursor, Number(row.id));
        let parts = [];
        try { parts = JSON.parse(row.content_json); } catch { parts = []; }
        const texts = parts.filter((part) => part?.type === 'text' && typeof part.text === 'string').map((part) => part.text);
        if (texts.length === 0) continue; // toolResponse 등은 명령이 아니다
        const text = texts.join('\n').trim();
        if (!/^\/(stop|status|resume|help|tasks)\b|^(정지|중단|상태|재개|도움말)$/u.test(text)) continue;
        const handled = await handleMessage({ text, userId: pairedChatId, chatId: pairedChatId, deps, transport: 'goose-bot' });
        if (hasFlag('--dry-run')) print({ dryRun: true, kind: handled.kind, ok: handled.ok, reply: handled.reply });
        else {
          const sent = await sendTelegramMessage(goose.token, pairedChatId, handled.reply);
          await appendCommandLog(STATE_ROOT, { event: 'BRIDGE_REPLY', transport: 'goose-bot', kind: handled.kind, sent: sent.ok, status: sent.status, messageRowId: row.id });
        }
        writeOffset(STATE_ROOT, 'goose-bridge', cursor);
      }
      writeOffset(STATE_ROOT, 'goose-bridge', cursor);
      if (hasFlag('--once')) break;
      await new Promise((done) => { setTimeout(done, 1500); });
    }
  } finally {
    try { db.close(); } catch { /* ignore */ }
    releasePollerLock(lock.path);
    await appendCommandLog(STATE_ROOT, { event: 'BRIDGE_STOP', transport: 'goose-bot', cursor });
  }
  process.exit(0);
}

print({ ok: false, reason: 'UNKNOWN_SUBCOMMAND', sub, usage: ['status', 'stop', 'resume', 'goal', 'poll', 'bridge'] });
process.exit(2);
