/**
 * production-fixes.test.mjs — 2026-12-06 텔레그램 실사고 회귀 테스트(행동 계약).
 *
 * 사용자 증상
 *   1) "멈춰" 라고 해도 하던 작업이 계속된다
 *   2) 작업 중에 말을 걸어도 답이 없다
 *
 * 각 테스트는 그 증상의 **직접 원인**을 고정한다.
 *   A. `/stop 이라고 보내면 멈춰?` 같은 질문이 실제 중단을 실행하던 파괴적 오탐
 *   B. 그룹 채팅(=자동매매방) 구성원이면 누구나 상태 변경 명령을 실행할 수 있던 권한 우회
 *   C. 자연어 "멈춰" 가 수신 루프를 ~10초 블로킹해 다음 메시지/접수응답이 막히던 문제
 *   D. /stop 이 모델 턴을 취소하지 않아 작업이 다시 시작되던 문제(대상 턴 선택 근거)
 *   E. "3번 취소해" 가 인식되지 않던 문제
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCommand, handleMessage, detectReorderIntent } from './commands.mjs';
import { createReceivePipeline } from './receive-loop.mjs';
import { discoverGatewayTurns } from './agent-turn.mjs';

const sleep = (ms) => new Promise((done) => { setTimeout(done, ms); });

function fakeDeps(overrides = {}) {
  const calls = { stop: 0, resume: 0, resumePrevious: 0, status: 0, cancelQueued: 0, reorder: 0, enqueue: 0 };
  const deps = {
    allowedUserIds: ['6174128992'],
    allowedChatIds: ['6174128992'],
    stop: async () => { calls.stop += 1; return { ok: true, state: 'STOPPED', stopSeq: 3, interrupted: { found: false, workKilled: 0, idle: true, turns: [] }, targets: [], terminated: [], survived: [], skippedProtected: [], docker: [] }; },
    status: async () => { calls.status += 1; return { state: 'STOPPED', queue: null }; },
    resume: async () => { calls.resume += 1; return { ok: true, reason: 'RESUME_STARTED' }; },
    resumePrevious: async () => { calls.resumePrevious += 1; return { ok: true, reason: 'RESUME_STARTED' }; },
    switchGoal: async () => ({ ok: true }),
    chat: async () => ({ ok: true, reply: '테스트 답변', result: { model: 'test' } }),
    isBusy: async () => false,
    enqueue: async () => { calls.enqueue += 1; return { item: { seq: 1 } }; },
    reorder: async () => { calls.reorder += 1; return { ok: true, pending: [] }; },
    cancelQueued: async () => { calls.cancelQueued += 1; return { ok: true, cancelled: 1, item: { seq: 3, text: 'x' }, pending: [] }; },
    log: async () => {},
    ...overrides,
  };
  return { deps, calls };
}

/* ── A. 파괴적 슬래시 명령 오탐 ──────────────────────────────────────────── */

test('"/stop 이라고 보내면 멈춰?" 는 명령이 아니라 질문이다(작업을 죽이지 않는다)', async () => {
  const parsed = parseCommand('/stop 이라고 보내면 멈춰?');
  assert.equal(parsed.kind, 'chat');
  assert.equal(parsed.executable, false);

  const { deps, calls } = fakeDeps();
  const result = await handleMessage({ text: '/stop 이라고 보내면 멈춰?', userId: '6174128992', chatId: '6174128992', deps });
  assert.equal(calls.stop, 0, '질문에 작업이 중단되면 안 된다');
  assert.notEqual(result.kind, 'stop');
});

test('"/resume 해줘?", "/status 확인해줘" 도 실행되지 않는다', async () => {
  const { deps, calls } = fakeDeps();
  await handleMessage({ text: '/resume 해줘?', userId: '6174128992', chatId: '6174128992', deps });
  await handleMessage({ text: '/status 확인해줘', userId: '6174128992', chatId: '6174128992', deps });
  assert.equal(calls.resume, 0);
  assert.equal(calls.status, 0);
});

test('정확한 명령과 강조어 1개는 그대로 동작한다(/stop, /stop now, /stop@bot)', async () => {
  for (const text of ['/stop', '/stop now', '/stop@seungjae_goose_assistant_bot', '/중단']) {
    assert.equal(parseCommand(text).kind, 'stop', text);
  }
  const { deps, calls } = fakeDeps();
  await handleMessage({ text: '/stop now', userId: '6174128992', chatId: '6174128992', deps });
  assert.equal(calls.stop, 1);
});

/* ── B. 그룹 채팅 권한 우회 ─────────────────────────────────────────────── */

test('자동매매방(그룹) 구성원이 보낸 /stop 은 거부된다(채팅방은 신원이 아니다)', async () => {
  const { deps, calls } = fakeDeps({ allowedChatIds: ['-1004468062565'] });
  const result = await handleMessage({ text: '/stop', userId: '999', chatId: '-1004468062565', deps });
  assert.equal(result.ok, false);
  assert.match(result.reply, /권한이 없습니다/u);
  assert.equal(calls.stop, 0, '제3자가 작업을 중단시킬 수 있으면 안 된다');
});

test('자연어 "멈춰" 도 같은 권한 규칙을 따른다(그룹 제3자 거부, 허용 사용자 통과)', async () => {
  const denied = fakeDeps({ allowedChatIds: ['-1004468062565'] });
  await handleMessage({ text: '멈춰', userId: '999', chatId: '-1004468062565', deps: denied.deps });
  assert.equal(denied.calls.stop, 0);

  const allowed = fakeDeps({ allowedChatIds: ['-1004468062565'] });
  await handleMessage({ text: '멈춰', userId: '6174128992', chatId: '-1004468062565', deps: allowed.deps });
  assert.equal(allowed.calls.stop, 1, '허용 사용자는 그룹에서도 중단할 수 있어야 한다');
});

test('읽기 전용(/status)은 채팅 허용목록으로도 가능하다(권한 최소주의 예외)', async () => {
  const { deps, calls } = fakeDeps({ allowedChatIds: ['-1004468062565'] });
  await handleMessage({ text: '/status', userId: '999', chatId: '-1004468062565', deps });
  assert.equal(calls.status, 1);
  assert.equal(calls.stop, 0);
});

/* ── C. 자연어 중단의 수신 루프 블로킹 ─────────────────────────────────── */

test('자연어 "멈춰" 는 수신 루프를 막지 않는다(느린 중단 핸들러 3초여도 ingest 는 즉시 반환)', async () => {
  let handleCalledAt = null;
  const sent = [];
  const pipeline = createReceivePipeline({
    handle: async () => { handleCalledAt = Date.now(); await sleep(3_000); return { kind: 'stop', ok: true, reply: '⏹ 중단' }; },
    send: async (chatId, text) => { sent.push({ chatId, text }); return { ok: true, status: 200 }; },
    transport: 'test',
  });
  const startedAt = Date.now();
  const result = await pipeline.ingest({ updateId: 1, messageId: 1, chatId: '6174128992', userId: '6174128992', text: '멈춰', receivedAtMs: Date.now() });
  const elapsed = Date.now() - startedAt;

  assert.equal(result.mode, 'command', '중단은 지시 대기열이 아니라 즉시 실행 경로여야 한다');
  assert.equal(result.kind, 'stop');
  assert.ok(elapsed < 1_000, `ingest 가 ${elapsed}ms 블로킹됐다(2초 SLA 위반)`);
  await sleep(50);
  assert.ok(handleCalledAt !== null, '중단 실행은 백그라운드에서 시작되어야 한다');
  await pipeline.drain(10_000);
});

test('자연어 "이어서 해" · "2번 먼저 해" 도 명령 경로로 즉시 접수된다', async () => {
  const sent = [];
  const pipeline = createReceivePipeline({
    handle: async () => { await sleep(1_200); return { kind: 'resume', ok: true, reply: '▶️ 재개' }; },
    send: async (chatId, text) => { sent.push(text); return { ok: true, status: 200 }; },
    transport: 'test',
  });
  const r1 = await pipeline.ingest({ updateId: 1, messageId: 1, chatId: '6174128992', userId: '6174128992', text: '이어서 해', receivedAtMs: Date.now() });
  const r2 = await pipeline.ingest({ updateId: 2, messageId: 2, chatId: '6174128992', userId: '6174128992', text: '2번 먼저 해', receivedAtMs: Date.now() });
  assert.equal(r1.mode, 'command');
  assert.equal(r1.kind, 'resume');
  assert.equal(r2.mode, 'command');
  assert.equal(r2.kind, 'reorder');
  await pipeline.drain(10_000);
});

/* ── D. /stop 대상 턴 선택 ─────────────────────────────────────────────── */

test('게이트웨이 세션(cwd 기준)만 /stop 대상으로 좁힌다 — 무관한 터미널 세션은 제외', () => {
  const table = [
    { pid: 100, pgid: 100, session: 100, starttime: 1, comm: 'goose', cmdline: 'goose session', cwd: '/root/.config/goose/gateway/telegram/6174128992', alive: true, state: 'S' },
    { pid: 200, pgid: 200, session: 200, starttime: 1, comm: 'goose', cmdline: 'goose session', cwd: '/root/seungjae20260713', alive: true, state: 'S' },
  ];
  const scoped = discoverGatewayTurns({ processes: table, selfPid: 999999 });
  assert.equal(scoped.confident, true);
  assert.deepEqual(scoped.turns.map((turn) => turn.pid), [100], '게이트웨이 세션만 대상이어야 한다');
  assert.deepEqual(scoped.all.map((turn) => turn.pid), [100, 200]);
});

test('게이트웨이 세션을 식별할 수 없으면 전체로 폴백하되 confident=false 로 정직하게 보고한다', () => {
  const table = [
    { pid: 200, pgid: 200, session: 200, starttime: 1, comm: 'goose', cmdline: 'goose session', cwd: '/root/seungjae20260713', alive: true, state: 'S' },
  ];
  const scoped = discoverGatewayTurns({ processes: table, selfPid: 999999 });
  assert.equal(scoped.confident, false);
  assert.equal(scoped.reason, 'FALLBACK_ALL_TURNS');
  assert.deepEqual(scoped.turns.map((turn) => turn.pid), [200]);
});

/* ── E. 대기 지시 취소 ─────────────────────────────────────────────────── */

test('"3번 취소해" 는 대기 지시 취소로 인식된다', async () => {
  assert.deepEqual(detectReorderIntent('3번 취소해'), { isReorder: true, signal: 'CANCEL', ordinal: 3, goal: null, reason: 'CANCEL_ORDINAL' });
  const { deps, calls } = fakeDeps();
  const result = await handleMessage({ text: '3번 취소해', userId: '6174128992', chatId: '6174128992', deps });
  assert.equal(calls.cancelQueued, 1, 'cancelInstruction 경로가 호출되어야 한다');
  assert.equal(result.ok, true);
  assert.match(result.reply, /취소/u);
});
