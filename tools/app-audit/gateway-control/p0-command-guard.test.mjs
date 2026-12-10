/**
 * p0-command-guard.test.mjs — 관리자 승인 P0 결함 4건 회귀 테스트.
 *
 * 실제 사고(2026-12-06): 사용자가 보낸 1668자 장문 지시문이 "이전 작업 재개 + 새 작업 전환" 으로
 * 오탐되어 워커 프로세스가 실제로 실행됐다. 그리고 그 응답이 그룹 채팅으로 되돌아갔으며,
 * 최종 응답 뒤에 '⏳ 처리 중' 이 도착했다.
 *
 * 검증:
 *   1) 명령과 인용문 분리 — 장문/코드블록/표/인용문 안의 명령 표현은 비실행 텍스트
 *   2) 새 작업 전환 검증 — 장문 goal 차단, 질문/지시문의 자동 전환 금지
 *   3) ACK/최종 응답 순서 — 실제 발송 순서까지 직렬화
 *   4) 그룹 채팅 응답 경로 — 전용 채팅(6174128992) 으로만, 자동매매방 절대 금지
 *   5) 중복 PID / 유령 워커 정합성
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import {
  MAX_GOAL_CHARS, classifyIntent, detectResumeIntent, detectStopIntent, detectSwitchIntent, executableLine, handleMessage, parseCommand, stripNonExecutable, validateGoal,
} from './commands.mjs';
import { createReceivePipeline } from './receive-loop.mjs';
import { DEFAULT_WORK_CHAT_ID, FORBIDDEN_WORK_CHAT_ID, loadWorkReportConfig, resolveWorkTarget } from './telegram-transport.mjs';
import { pruneRegistry } from './state-store.mjs';
import { upsertTask } from './state-store.mjs';
import { mkdirSync, writeFileSync } from 'node:fs';

const sleep = (ms) => new Promise((done) => { setTimeout(done, ms); });

/** 실제 사고 메시지 재현(명령 예시·코드블록·인용문이 섞인 장문 지시문). */
const INCIDENT_MESSAGE = [
  '관리자 승인 — P0 텔레그램 제어 시스템 결함 4건 수정.',
  '',
  '중요: 이 메시지는 코드 수정 승인이다. 기존 체크포인트를 복원하거나 워커를 실행하지 마라.',
  '특히 아래 명령은 예시일 뿐이므로 실행하면 안 된다.',
  '',
  '```',
  '/stop',
  '/resume',
  '이전 작업 이어서 해',
  '```',
  '',
  '| 명령 | 의미 |',
  '| --- | --- |',
  '| /stop | 중단 |',
  '',
  '> 실제 운영에서는 작업 중단하고 새 작업을 먼저 진행해 라고 말할 수 있다.',
  '',
  '"지금 작업 중단하고 차트부터 고쳐" 라는 표현도 인용된 예시다.',
  '"2번 작업을 먼저 해" 라고 쓰면 전환으로 처리되지만, 이 문장은 설명문이다.',
  '"이전 작업 이어서 해" 라는 문장도 여기서는 예시일 뿐이다.',
  '각 항목의 근거와 재현 절차를 정리해서 보고해 주세요. 변경 파일과 테스트 결과도 함께 정리하고,',
  '보호 대상(BTC Grid 4022323, cron 42줄, Gateway)이 그대로인지 확인한 뒤 커밋 가능 상태로 정리해 주세요.',
].join('\n');

/* ── 1. 명령과 인용문 분리 ─────────────────────────────────────────────── */

test('장문 지시문(코드블록·표·인용문 포함)은 명령으로 실행되지 않는다(사고 재현)', () => {
  const parsed = parseCommand(INCIDENT_MESSAGE);
  assert.equal(parsed.kind, 'chat', '장문 지시문이 명령으로 분류되면 실제 작업이 실행된다');
  assert.equal(parsed.executable, false);
  assert.equal(parsed.switchIntent.isSwitch, false, '인용문 안의 전환 표현을 오탐하면 안 된다');
  assert.equal(detectResumeIntent(INCIDENT_MESSAGE).isResume, false, '인용문 안의 재개 표현을 오탐하면 안 된다');
  // 인용/코드 영역은 실제로 제거된다.
  const stripped = stripNonExecutable(INCIDENT_MESSAGE);
  assert.equal(stripped.includes('/stop'), false);
  assert.equal(stripped.includes('이전 작업 이어서 해'), false);
});

test('인용문·코드블록·표·여러 줄 메시지에서는 어떤 명령도 인정하지 않는다', () => {
  const cases = [
    '아래처럼 보내면 돼:\n/stop',
    '`/stop` 이라고 입력하면 됩니다',
    '```\n/status\n```',
    '| 명령 |\n| --- |\n| /resume |',
    '> /stop@seungjae_goose_assistant_bot',
    '"/stop" 이 명령이야',
    `/${'x'.repeat(500)}`,
  ];
  for (const text of cases) {
    const parsed = parseCommand(text);
    assert.equal(parsed.kind, 'chat', `비실행 텍스트가 명령으로 분류됨: ${JSON.stringify(text.slice(0, 40))}`);
    assert.equal(parsed.executable, false);
    assert.equal(executableLine(text), null);
  }
});

test('단독 명령행과 명시적 접두어만 실행된다', () => {
  assert.equal(parseCommand('/stop').kind, 'stop');
  assert.equal(parseCommand('  /STATUS ').kind, 'status');
  assert.equal(parseCommand('/stop@seungjae_goose_assistant_bot').kind, 'stop');
  assert.equal(parseCommand('/stop now').arg, 'now');
  assert.equal(parseCommand('중단').kind, 'stop');
  assert.equal(parseCommand('상태').kind, 'status');
  assert.equal(parseCommand('/new 차트 재연결 오류 수정').kind, 'newgoal');
  // 맨 단어가 문장 속에 섞여 있으면 명령이 아니다.
  assert.equal(parseCommand('stop 이라고 입력하지 마').kind, 'chat');
  assert.equal(parseCommand('중단 버튼이 안 먹어').kind, 'chat');
});

test('일반 질문은 전환/재개로 오탐되지 않는다', async () => {
  const questions = [
    '지금 작업 상태가 어떻게 되?',
    '이전 작업 이어서 해야 하나?',
    '2번 작업을 먼저 하면 어떻게 돼?',
    '작업 중단하고 새로 시작하는 게 나을까?',
  ];
  for (const text of questions) {
    assert.equal(detectResumeIntent(text).isResume, false, `질문을 재개로 오탐: ${text}`);
    const intent = detectSwitchIntent(text);
    assert.equal(intent.isSwitch, false, `질문을 전환으로 오탐: ${text}`);
  }
});

/* ── 2. 새 작업 전환 검증 ──────────────────────────────────────────────── */

test('장문 메시지 전체는 goal 이 될 수 없다(길이·여러 줄 차단)', () => {
  assert.equal(validateGoal('차트 재연결 오류 수정').ok, true);
  const long = '차트 '.repeat(80);
  const tooLong = validateGoal(long);
  assert.equal(tooLong.ok, false);
  assert.equal(tooLong.reason, 'GOAL_TOO_LONG');
  assert.equal(validateGoal('차트 수정\n그리고 테스트').reason, 'GOAL_MULTILINE');
  assert.equal(validateGoal('`/stop` 실행').reason, 'GOAL_CONTAINS_CODE');
  assert.equal(validateGoal('> 차트 수정').reason, 'GOAL_CONTAINS_QUOTE_OR_TABLE');
  assert.equal(validateGoal('차트가 왜 안 돼?').reason, 'GOAL_IS_QUESTION');
  assert.equal(validateGoal('리서치 화면').reason, 'GOAL_NOT_DIRECTIVE');
  // 명시적 /new 는 형태만 검사한다(사용자가 직접 지정했으므로 의도는 명확하다).
  assert.equal(validateGoal('리서치 화면', { explicit: true }).ok, true);
  // 작업 ID 형태는 그 자체로 목표가 된다.
  assert.equal(validateGoal('P2-LIVE-STREAM-RECONNECT').ok, true);
});

function fakeDeps(overrides = {}) {
  const calls = { stop: 0, status: 0, resume: 0, chat: 0, enqueue: 0, switchGoal: 0, resumePrevious: 0, log: [] };
  const deps = {
    allowedUserIds: ['6174128992'],
    allowedChatIds: [],
    stop: async () => { calls.stop += 1; return { ok: true, state: 'STOPPED', stopSeq: 1, targets: [], terminated: [], survived: [], verification: { allGone: true } }; },
    status: async () => { calls.status += 1; return { state: 'RUNNING', stateLabel: '실행 중', task: { taskId: 'T1', phase: 'TEST' }, queue: { total: 1, open: 1, done: 0, blocked: 0 } }; },
    resume: async () => { calls.resume += 1; return { ok: true, pid: 1 }; },
    resumePrevious: async () => { calls.resumePrevious += 1; return { ok: true, pid: 789, taskId: 'T1', phase: 'PATCH' }; },
    switchGoal: async ({ goal }) => { calls.switchGoal += 1; calls.lastGoal = goal; return { ok: true, taskId: 'G', goal, pid: 5, previousStopped: true, previousVerification: { allGone: true } }; },
    enqueue: async ({ text, kind }) => { calls.enqueue += 1; return { ok: true, duplicate: false, position: 1, item: { seq: 1, text, kind } }; },
    goalForOrdinal: async () => '차트 오류 수정',
    chat: async () => { calls.chat += 1; return { ok: true, reply: '답변', taskAlive: true, model: 'test' }; },
    isBusy: async () => true,
    formatStatus: () => 'status',
    log: async (entry) => { calls.log.push(entry); },
    ...overrides,
  };
  return { deps, calls };
}

test('/new 에 장문 메시지를 넘기면 작업을 만들지 않고 거부한다', async () => {
  const { deps, calls } = fakeDeps();
  const result = await handleMessage({ text: `/new ${'차트 '.repeat(80)}`, userId: '6174128992', chatId: '1', deps });
  assert.equal(calls.switchGoal, 0, '장문 goal 로 작업이 생성되면 안 된다');
  assert.equal(result.kind, 'newgoal-rejected');
  assert.match(result.reply, /새 작업을 시작하지 않았습니다/);
  assert.match(result.reply, /최대 \d+자/);
  assert.ok(calls.log.some((entry) => entry.event === 'NEW_GOAL_REJECTED'));
});

test('장문 지시문은 자연어 전환으로 새 작업을 만들지 않는다', async () => {
  const { deps, calls } = fakeDeps();
  const result = await handleMessage({ text: INCIDENT_MESSAGE, userId: '6174128992', chatId: '1', deps });
  assert.equal(calls.switchGoal, 0, '장문 지시문이 새 작업으로 변환되면 안 된다');
  assert.equal(calls.resumePrevious, 0, '장문 지시문이 재개로 이어지면 안 된다');
  assert.notEqual(result.kind, 'switch');
  assert.ok(result.kind === 'queued' || result.kind === 'chat');
});

test('전환 신호가 있어도 goal 이 작업 지시 형태가 아니면 전환하지 않는다', async () => {
  const { deps, calls } = fakeDeps();
  await handleMessage({ text: '지금 작업 중단하고 이걸 우선해', userId: '6174128992', chatId: '1', deps });
  assert.equal(calls.switchGoal, 0, '불명확한 goal 로 작업을 갈아치우면 안 된다');
  assert.ok(calls.log.some((entry) => entry.event === 'SWITCH_GOAL_REJECTED' && entry.reason === 'GOAL_NOT_DIRECTIVE'));
});

test('"현재 작업 보류하고 작업 2를 먼저 진행해" 는 순번으로 대기 지시를 찾아 전환한다', async () => {
  const { deps, calls } = fakeDeps();
  const result = await handleMessage({ text: '현재 작업 보류하고 작업 2를 먼저 진행해', userId: '6174128992', chatId: '1', deps });
  assert.equal(calls.switchGoal, 1);
  assert.equal(calls.lastGoal, '차트 오류 수정');
  assert.equal(result.kind, 'switch');
});

test('runtime.switchGoal 도 장문 goal 을 마지막 방어선에서 거부한다', async () => {
  const { createRuntime } = await import('./runtime.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'p0-goal-guard-'));
  const runtime = createRuntime({ stateRoot: dir, repoRoot: process.cwd(), loopId: 'app-dev' });
  const result = await runtime.switchGoal({ goal: '차트 '.repeat(200), by: 'test', transport: 'test' });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'GOAL_REJECTED_TOO_LONG');
  assert.ok(result.max === MAX_GOAL_CHARS);
});

/* ── 3. ACK/최종 응답 순서 ─────────────────────────────────────────────── */

test('느린 접수 ACK 라도 최종 응답이 먼저 나가지 않는다(실제 발송 순서 직렬화)', async () => {
  const sent = [];
  const pipeline = createReceivePipeline({
    // 느린 ACK(120ms) 를 흉내낸다: 접수 응답이 늦게 끝나도 최종 응답이 앞서면 안 된다.
    send: async (_chatId, text) => {
      const isAck = /접수했습니다/.test(text);
      if (isAck) await sleep(120);
      sent.push({ text, atMs: Date.now() });
      return { ok: true, status: 200 };
    },
    handle: async () => ({ kind: 'chat', ok: true, reply: 'ANSWER' }),
    transport: 'test',
  });
  await pipeline.ingest({ updateId: 1, messageId: 1, chatId: '1', userId: '1', text: '지금 뭐 해?', receivedAtMs: Date.now() });
  await pipeline.drain(10_000);
  assert.deepEqual(sent.map((entry) => (entry.text === 'ANSWER' ? 'answer' : 'ack')), ['ack', 'answer'], `순서 역전: ${JSON.stringify(sent.map((e) => e.text))}`);
});

test('중간 응답(⏳)이 최종 응답 뒤에 도착하지 않는다(모든 타이밍 조합)', async () => {
  for (const handleDelay of [0, 30, 120, 400, 1200]) {
    const sent = [];
    const pipeline = createReceivePipeline({
      interimAckMs: 100,
      handle: async () => { if (handleDelay) await sleep(handleDelay); return { kind: 'switch', ok: true, reply: 'FINAL' }; },
      send: async (_chatId, text) => { sent.push(text); return { ok: true, status: 200 }; },
      transport: 'test',
    });
    await pipeline.ingest({ updateId: 1, messageId: 1, chatId: '1', userId: '1', text: '지금 작업 중단하고 차트부터 고쳐', receivedAtMs: Date.now() });
    await pipeline.drain(10_000);
    const finalIndex = sent.indexOf('FINAL');
    assert.notEqual(finalIndex, -1);
    assert.equal(sent.slice(finalIndex + 1).some((text) => text.includes('⏳')), false, `완료 후 '⏳' 도착: ${JSON.stringify(sent)}`);
    assert.ok(finalIndex === sent.length - 1, `최종 응답이 마지막이 아님: ${JSON.stringify(sent)}`);
  }
});

test('제어명령의 접수/중간 응답과 최종 응답 순서도 뒤집히지 않는다', async () => {
  const sent = [];
  const pipeline = createReceivePipeline({
    interimAckMs: 60,
    handle: async () => { await sleep(200); return { kind: 'stop', ok: true, reply: 'STOPPED' }; },
    send: async (_chatId, text) => { sent.push(text); return { ok: true, status: 200 }; },
    transport: 'test',
  });
  await pipeline.ingest({ updateId: 1, messageId: 1, chatId: '1', userId: '1', text: '/stop', receivedAtMs: Date.now() });
  await pipeline.drain(10_000);
  assert.equal(sent[sent.length - 1], 'STOPPED', `최종 응답이 마지막이 아님: ${JSON.stringify(sent)}`);
});

/* ── 4. 그룹 채팅 응답 경로 고정 ───────────────────────────────────────── */

test('그룹/자동매매방/미허용 chat id 는 전용 채팅(6174128992)으로 강제된다', () => {
  const opts = { workChatId: DEFAULT_WORK_CHAT_ID, autoTradingChatId: FORBIDDEN_WORK_CHAT_ID };
  const group = resolveWorkTarget('-1001234567890', opts);
  assert.equal(group.chatId, DEFAULT_WORK_CHAT_ID);
  assert.equal(group.forced, true);

  const autoRoom = resolveWorkTarget(FORBIDDEN_WORK_CHAT_ID, opts);
  assert.equal(autoRoom.chatId, DEFAULT_WORK_CHAT_ID, '자동매매방으로는 절대 보내지 않는다');
  assert.equal(autoRoom.reason, 'AUTO_TRADING_ROOM_FORCED');

  const work = resolveWorkTarget(DEFAULT_WORK_CHAT_ID, opts);
  assert.equal(work.forced, false);
  assert.equal(work.reason, 'WORK_CHAT');

  assert.equal(resolveWorkTarget(null, opts).chatId, DEFAULT_WORK_CHAT_ID);
  assert.equal(resolveWorkTarget('', opts).chatId, DEFAULT_WORK_CHAT_ID);

  // 전용 채팅 설정이 오염되어 금지 목록에 들어가도 기본 전용 채팅으로 되돌린다.
  const polluted = resolveWorkTarget('그룹', { workChatId: FORBIDDEN_WORK_CHAT_ID, autoTradingChatId: FORBIDDEN_WORK_CHAT_ID });
  assert.equal(polluted.chatId, DEFAULT_WORK_CHAT_ID);
});

test('운영 설정(자동매매방)이 섞여도 응답 목적지는 전용 채팅 하나뿐이다', () => {
  const repo = mkdtempSync(join(tmpdir(), 'p0-route-'));
  mkdirSync(join(repo, 'api-server'), { recursive: true });
  writeFileSync(join(repo, 'api-server/.env'), `TELEGRAM_BOT_TOKEN=x\nTELEGRAM_CHAT_ID=${FORBIDDEN_WORK_CHAT_ID}\nTELEGRAM_AUTO_TRADING_CHAT_ID=${FORBIDDEN_WORK_CHAT_ID}\n`);
  const cfg = loadWorkReportConfig(repo, { env: {} });
  assert.equal(cfg.chatId, DEFAULT_WORK_CHAT_ID);
  for (const requested of [FORBIDDEN_WORK_CHAT_ID, '-1001234567890', '123456789', null]) {
    const target = resolveWorkTarget(requested, { workChatId: cfg.chatId, autoTradingChatId: cfg.autoTradingChatId });
    assert.equal(target.chatId, DEFAULT_WORK_CHAT_ID, `허용되지 않은 목적지: ${requested}`);
  }
});

test('송신 경로는 resolveWorkTarget 을 반드시 거친다(구조 검사)', () => {
  const here = dirname(new URL(import.meta.url).pathname);
  const controller = readFileSync(resolve(here, 'controller.mjs'), 'utf8');
  const transport = readFileSync(resolve(here, 'telegram-transport.mjs'), 'utf8');
  // controller 는 직접 sendTelegramMessage 를 호출하지 않는다(라우팅 우회 금지).
  assert.equal(/sendTelegramMessage\s*\(/u.test(controller), false, 'controller 가 라우팅을 우회해 직접 발송하면 안 된다');
  const resolveCalls = controller.match(/resolveWorkTarget\s*\(/gu) ?? [];
  assert.ok(resolveCalls.length >= 2, `poll/bridge 두 경로 모두 라우팅을 강제해야 한다(현재 ${resolveCalls.length}곳)`);
  // sendWorkReport 자체도 요청 chat id 를 그대로 쓰지 않는다.
  assert.match(transport, /const routing = resolveWorkTarget\(chatId/u);
});

/* ── 5. 중복 PID / 유령 워커 ───────────────────────────────────────────── */

test('동일 PID 가 여러 작업으로 등록되면 하나만 남는다', () => {
  const dir = mkdtempSync(join(tmpdir(), 'p0-registry-'));
  upsertTask(dir, { taskId: 'P2-LIVE-STREAM-RECONNECT', role: 'worker', pid: 453917, state: 'RUNNING', startedAtIso: '2026-12-06T02:07:16.760Z' });
  upsertTask(dir, { taskId: 'WORKER-453917', role: 'worker', pid: 453917, state: 'EXITED', startedAtIso: '2026-12-06T01:58:00.000Z' });
  const result = pruneRegistry(dir, { aliveCheck: () => false });
  assert.ok(result.duplicates.some((entry) => entry.reason === 'DUPLICATE_PID'));
  const kept = JSON.parse(readFileSync(resolve(dir, 'ai-dev-loop/control/registry.json'), 'utf8')).tasks;
  assert.equal(kept.filter((task) => Number(task.pid) === 453917).length, 1, '같은 PID 가 두 작업으로 남으면 안 된다');
});

test('RUNNING 으로 표시된 종료 프로세스(유령 워커)는 EXITED 로 정정된다', () => {
  const dir = mkdtempSync(join(tmpdir(), 'p0-ghost-'));
  upsertTask(dir, { taskId: 'P2-LIVE-STREAM-RECONNECT', role: 'worker', pid: 453917, state: 'RUNNING' });
  upsertTask(dir, { taskId: 'LIVE-WORKER', role: 'worker', pid: 460000, state: 'RUNNING' });
  const result = pruneRegistry(dir, { aliveCheck: (pid) => Number(pid) === 460000 });
  assert.equal(result.ghosts.length, 1);
  assert.equal(result.ghosts[0].taskId, 'P2-LIVE-STREAM-RECONNECT');
  const kept = JSON.parse(readFileSync(resolve(dir, 'ai-dev-loop/control/registry.json'), 'utf8')).tasks;
  const ghost = kept.find((task) => task.taskId === 'P2-LIVE-STREAM-RECONNECT');
  assert.equal(ghost.state, 'EXITED');
  assert.equal(ghost.staleReason, 'PID_GONE');
  // 살아있는 작업은 건드리지 않는다.
  assert.equal(kept.find((task) => task.taskId === 'LIVE-WORKER').state, 'RUNNING');
});

test('같은 taskId 중복은 살아있는 항목을 우선 보존한다', () => {
  const dir = mkdtempSync(join(tmpdir(), 'p0-dup-task-'));
  // 실제 운영 registry 처럼 파일에 두 항목이 함께 남아 있는 상태를 재현한다(upsert 는 하나로 합친다).
  mkdirSync(resolve(dir, 'ai-dev-loop/control'), { recursive: true });
  writeFileSync(resolve(dir, 'ai-dev-loop/control/registry.json'), JSON.stringify({
    schemaVersion: 1,
    contract: 'goose-gateway-control-registry/v1',
    tasks: [
      { taskId: 'WORKER-1', role: 'worker', pid: 111, state: 'RUNNING', loopId: 'app-dev', startedAtIso: '2026-12-06T02:00:00.000Z', updatedAtIso: '2026-12-06T02:00:00.000Z' },
      { taskId: 'WORKER-1', role: 'worker', pid: 222, state: 'EXITED', loopId: 'app-dev', startedAtIso: '2026-12-06T01:00:00.000Z', updatedAtIso: '2026-12-06T01:00:00.000Z' },
    ],
  }));
  const result = pruneRegistry(dir, { aliveCheck: (pid) => Number(pid) === 111 });
  assert.equal(result.duplicates.some((entry) => entry.reason === 'DUPLICATE_TASK'), true);
  const kept = JSON.parse(readFileSync(resolve(dir, 'ai-dev-loop/control/registry.json'), 'utf8')).tasks;
  assert.equal(kept.length, 1);
  assert.equal(Number(kept[0].pid), 111);
});

/* ───────── 추가 회귀(2026-12-06 실측 결함 2건): 자연어 전환 정상 동작 + 장문 대기열 차단 ───────── */

test('자연어 "작업 중단하고 차트 기능 먼저 진행해" 는 새 작업 전환으로 동작한다(동사 소실 결함)', () => {
  const text = '지금 작업 중단하고 차트 기능 먼저 진행해';
  const intent = detectSwitchIntent(text);
  assert.equal(intent.isSwitch, true, '전환 의도가 감지되어야 한다');
  assert.equal(intent.signal, 'SUSPEND_THEN');
  assert.equal(intent.goal, '차트 기능 먼저 진행해', '꼬리 요청어를 떼면서 동사까지 잃으면 안 된다');
  assert.equal(validateGoal(intent.goal).ok, true, '지시 동사가 살아 있어야 goal 검증을 통과한다');
});

test('"차트 기능부터 개발해" 도 우선순위 전환으로 감지된다(FROM_FIRST 동사 목록)', () => {
  const intent = detectSwitchIntent('차트 기능부터 개발해');
  assert.equal(intent.isSwitch, true);
  assert.equal(intent.signal, 'FROM_FIRST');
  assert.equal(validateGoal(intent.goal).ok, true);
});

test('"작업은 유지하고 … 우선순위에 추가" 는 작업 지시(대기열)로만 처리되고 전환/중단되지 않는다', () => {
  const text = '현재 작업은 유지하고 차트 기능에 우선순위에 추가 해줘';
  assert.equal(detectSwitchIntent(text).isSwitch, false, '유지 요청을 중단/전환으로 해석하면 안 된다');
  assert.equal(parseCommand(text).kind, 'chat');
});

test('장문(코드블록·인용·표 포함) 메시지는 대기열에 적재되지 않는다(작업 미생성)', async () => {
  const incident = [
    '관리자 승인 — P0 텔레그램 제어 시스템 결함 4건 수정.',
    '중요: 이 메시지는 코드 수정 승인이다. 새로운 개발 작업을 시작하지 마라.',
    '```', '/stop', '/resume', '이전 작업 이어서 해', '```',
    '> 실제 운영에서는 "지금 작업 중단하고 차트부터 고쳐" 라고 말할 수 있다.',
    '| 명령 | 의미 |', '| --- | --- |', '| /stop | 중단 |',
    '아래 4개 결함만 직접 수정하라. 길이·문장 형태·명시적 작업 의도 검증을 통과하지 못하면 작업을 생성하지 않는다.',
  ].join('\n');
  const parsed = parseCommand(incident);
  assert.equal(parsed.executable, false, '장문/여러 줄은 실행 형식이 아니다');
  const calls = [];
  const deps = {
    allowedUserIds: ['U'], allowedChatIds: [],
    stop: async () => { calls.push('stop'); return { ok: true }; },
    status: async () => ({ state: 'RUNNING' }),
    resume: async () => { calls.push('resume'); return { ok: true }; },
    resumePrevious: async () => { calls.push('resumePrevious'); return { ok: true }; },
    switchGoal: async () => { calls.push('switchGoal'); return { ok: true }; },
    enqueue: async () => { calls.push('enqueue'); return { item: { seq: 1 }, position: 1 }; },
    chat: async () => ({ ok: true, reply: '요약 응답' }),
    log: async () => {},
  };
  const handled = await handleMessage({ text: incident, userId: 'U', chatId: DEFAULT_WORK_CHAT_ID, deps, transport: 'test' });
  assert.equal(handled.kind, 'chat', '장문은 일반 메시지로 처리되어야 한다');
  assert.deepEqual(calls, [], `어떤 실행/적재 경로도 호출되면 안 된다(실제: ${calls.join(',')})`);
});

test('짧은 단일 행 지시는 기존대로 대기열에 적재된다(기능 유지)', async () => {
  const calls = [];
  const deps = {
    allowedUserIds: ['U'], allowedChatIds: [],
    stop: async () => ({ ok: true }),
    status: async () => ({ state: 'RUNNING' }),
    resume: async () => ({ ok: true }),
    resumePrevious: async () => ({ ok: true }),
    switchGoal: async () => ({ ok: true }),
    enqueue: async ({ text }) => { calls.push(text); return { item: { seq: 7, text }, position: 1 }; },
    chat: async () => ({ ok: true, reply: 'x' }),
    log: async () => {},
  };
  const handled = await handleMessage({ text: '차트 범례 색상 수정해', userId: 'U', chatId: DEFAULT_WORK_CHAT_ID, deps, transport: 'test' });
  assert.equal(handled.kind, 'queued');
  assert.deepEqual(calls, ['차트 범례 색상 수정해']);
});

/* ───────── 추가 회귀(2026-12-06 실사용 신고): 작업 중 질문이 '지시'로 오분류되어 답변이 없던 문제 ───────── */

test('작업 중 질문(동작 동사 포함)은 지시가 아니라 질문으로 분류되어 답변된다', async () => {
  const text = '딥씨크. 내가 지금 텔레그램으로 너에게 작업을 시키는데 중간에 내가 멈춰 하면 멈춰야되는데 이전일을 계속해. 그리고 작업중에 내가 말을걸면 기존 작업하면서 응답을 해야되믄데 안해 뭐가문제일까?';
  assert.equal(classifyIntent(text), 'question', "'멈춰' 같은 동사가 있어도 물음표·의문사가 있으면 질문이다");
  const calls = [];
  const deps = {
    allowedUserIds: ['U'], allowedChatIds: [],
    stop: async () => { calls.push('stop'); return { ok: true }; },
    status: async () => ({ state: 'RUNNING' }),
    resume: async () => ({ ok: true }),
    resumePrevious: async () => ({ ok: true }),
    switchGoal: async () => { calls.push('switchGoal'); return { ok: true }; },
    enqueue: async () => { calls.push('enqueue'); return { item: { seq: 1 }, position: 1 }; },
    chat: async ({ text: asked }) => { calls.push(`chat:${asked.slice(0, 10)}`); return { ok: true, reply: '진단 답변', taskAlive: true }; },
    log: async () => {},
  };
  const handled = await handleMessage({ text, userId: 'U', chatId: DEFAULT_WORK_CHAT_ID, deps, transport: 'test' });
  assert.equal(handled.kind, 'chat', '질문은 답변 경로로 가야 한다');
  assert.equal(handled.ok, true);
  assert.deepEqual(calls.filter((c) => c === 'enqueue'), [], '질문을 대기열(작업 지시)에 넣으면 안 된다');
  assert.match(handled.reply, /진단 답변/);
});

test('질문/지시 분류 회귀: 지시는 그대로 지시로 남는다', () => {
  assert.equal(classifyIntent('차트 기능부터 개발해'), 'instruction');
  assert.equal(classifyIntent('차트 범례 색상 수정해'), 'instruction');
  assert.equal(classifyIntent('2번 작업 먼저 진행해'), 'instruction');
  assert.equal(classifyIntent('지금 작업 상태가 어떻게 되?'), 'question');
  assert.equal(classifyIntent('작업 중인데 지금 뭐 하고 있어?'), 'question');
});

/* ───────── 추가 회귀(2026-12-06 실사용 신고): "멈춰"라고 말해도 멈추지 않던 문제 ───────── */

test('자연어 "멈춰" 는 /stop 과 같은 경로로 실제 중단을 실행한다', async () => {
  const calls = [];
  const deps = {
    allowedUserIds: ['U'], allowedChatIds: [],
    stop: async (args) => { calls.push(args.reason ?? 'NO_REASON'); return { ok: true, state: 'STOPPED', stopSeq: 11, targets: [], terminated: [], survived: [] }; },
    status: async () => ({ state: 'STOPPED' }),
    resume: async () => ({ ok: true }),
    resumePrevious: async () => ({ ok: true }),
    switchGoal: async () => ({ ok: true }),
    enqueue: async () => { calls.push('enqueue'); return { item: { seq: 1 }, position: 1 }; },
    chat: async () => { calls.push('chat'); return { ok: true, reply: 'x' }; },
    log: async () => {},
  };
  for (const text of ['멈춰', '지금 작업 멈춰줘', '그만해', '스톱', '작업 중단해줘']) {
    calls.length = 0;
    const handled = await handleMessage({ text, userId: 'U', chatId: DEFAULT_WORK_CHAT_ID, deps, transport: 'test' });
    assert.equal(handled.kind, 'stop', `"${text}" 가 중단으로 처리되어야 한다(실제: ${handled.kind})`);
    assert.deepEqual(calls, ['USER_STOP_NL'], `"${text}" 는 실제 stop 을 호출해야 한다(실제: ${calls.join(',')})`);
    assert.doesNotMatch(String(handled.reply), /대기 ?번호/);
  }
});

test('전환 문장("중단하고 …")은 중단이 아니라 전환으로 남는다(회귀 방지)', () => {
  assert.equal(detectStopIntent('지금 작업 중단하고 차트부터 고쳐').isStop, false);
  assert.equal(detectSwitchIntent('지금 작업 중단하고 차트부터 고쳐').isSwitch, true);
  assert.equal(detectStopIntent('작업 중단하고 P1-차트 구현 진행해').isStop, false);
  // 질문형("멈춰?")은 중단이 아니다.
  assert.equal(detectStopIntent('멈춰?').isStop, false);
});
