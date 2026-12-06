/**
 * own-gateway.test.mjs — 자체 수신기(폴링이 에이전트 턴에 막히지 않는 구조) 회귀 테스트.
 *
 * 핵심 계약:
 *   1) 에이전트 턴이 도는 중에도 "멈춰"는 **즉시** 실행된다(폴링 루프 비블로킹).
 *   2) 일반 메시지는 ACK → 에이전트 턴 → 최종 답변 순서로 처리되고, 턴은 직렬화된다.
 *   3) 발신자 허용목록 밖이면 아무 것도 실행하지 않는다.
 *   4) 409 Conflict 는 충돌로 보고하고 폭주하지 않는다.
 *   5) 긴 답변은 4096자 이하로 분할 발송된다.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { EventEmitter } from 'node:events';
import { parseCommand } from './commands.mjs';
import { classifyControlKind } from './commands.mjs';
import { ACK_TEXT, createOwnGateway, normalizeOwnUpdate, setOwnTextParser, splitMessage } from './own-gateway.mjs';

const USER = '6174128992';

setOwnTextParser((text) => parseCommand(text));

/** 텔레그램 API 대역. */
function fakeApi(updatesPerPoll = []) {
  const sent = [];
  const edited = [];
  const actions = [];
  const pinned = [];
  let poll = 0;
  return {
    sent, edited, actions, pinned,
    async getUpdates({ offset }) {
      const batch = updatesPerPoll[poll] ?? [];
      poll += 1;
      return { ok: true, result: batch.filter((update) => update.update_id >= offset) };
    },
    async sendMessage(chatId, text, options = {}) {
      sent.push({ chatId, text, options });
      return { ok: true, result: { message_id: 9000 + sent.length } };
    },
    async editMessage(chatId, messageId, text) {
      edited.push({ chatId, messageId, text });
      return { ok: true, result: true };
    },
    async answerCallback() { return { ok: true, result: true }; },
    async sendChatAction(chatId, action) { actions.push({ chatId, action }); return { ok: true, result: true }; },
    async pinChatMessage(chatId, messageId) { pinned.push({ chatId, messageId }); return { ok: true, result: true }; },
  };
}

const message = (id, text, { userId = USER, chatId = USER } = {}) => ({
  update_id: id,
  message: { message_id: id * 10, from: { id: Number(userId) }, chat: { id: Number(chatId) }, text },
});

function makeGateway({ api, runControl = async () => ({ ok: true, text: '제어 완료' }), spawnAgent = null, messages = [], withConsult = false, canRunConsult = null, mirrors = null, lease = null }) {
  const spawned = [];
  const consulted = [];
  const logs = [];
  const mirrored = mirrors ?? [];
  const gateway = createOwnGateway({
    api,
    allowedUserIds: [USER],
    sessionId: 'S1',
    classifyControl: (parsed) => classifyControlKind(parsed, parsed?.raw ?? ''),
    runControl: async (args) => { const result = await runControl(args); return result; },
    spawnAgent: ({ text, sessionId, onExit }) => {
      const child = new EventEmitter();
      child.kill = () => { child.killed = true; };
      spawned.push({ text, sessionId, child, exit: onExit });
      if (spawnAgent) spawnAgent({ text, sessionId, onExit });
      return child;
    },
    // 작업 중 질문 병렬 응답 대역(실제로는 별도 goose 프로세스).
    ...(withConsult ? {
      spawnConsult: ({ text, context, onExit }) => {
        const child = new EventEmitter();
        child.kill = () => { child.killed = true; };
        consulted.push({ text, context, child, exit: onExit });
        return child;
      },
      readConsultContext: () => '진행 기록: 차트 화면 수정 중',
      canRunConsult,
    } : {}),
    ...(mirrors ? { onMirror: async (entry) => { mirrors.push(entry); } } : {}),
    ...(lease ? {
      acquireWorkLease: () => lease.acquire(),
      releaseWorkLease: () => { lease.released += 1; },
    } : {}),
    readAgentMessages: () => messages,
    agentMessageCursor: () => 0,
    log: async (entry) => { logs.push(entry); },
    streamIntervalMs: 0,
    pollTimeoutSec: 0,
    typingIntervalMs: 10,
  });
  return { gateway, spawned, consulted, logs, mirrored };
}

test('4096자를 넘는 답변은 문단 경계에서 분할된다', () => {
  const long = `${'가'.repeat(2_500)}\n${'나'.repeat(2_500)}`;
  const parts = splitMessage(long);
  assert.equal(parts.length, 2);
  assert.ok(parts.every((part) => part.length <= 4_000));
  assert.deepEqual(splitMessage('짧은 답변'), ['짧은 답변']);
  assert.deepEqual(splitMessage('   '), []);
});

test('업데이트 정규화: 메시지/콜백만 통과하고 편집 메시지는 별도 표시', () => {
  assert.equal(normalizeOwnUpdate(message(1, '안녕')).text, '안녕');
  assert.equal(normalizeOwnUpdate({ update_id: 2, edited_message: { message_id: 1, from: { id: 1 }, chat: { id: 1 }, text: '고침' } }).edited, true);
  assert.equal(normalizeOwnUpdate({ update_id: 3, callback_query: { id: 'cb', from: { id: 1 }, message: { message_id: 2, chat: { id: 1 } }, data: 'approve' } }).kind, 'callback');
  assert.equal(normalizeOwnUpdate({ update_id: 4 }), null);
});

test('긴 작업 중에도 "멈춰"는 즉시 실행된다(폴링이 턴에 막히지 않는다)', async () => {
  const api = fakeApi([[message(1, '오래 걸리는 작업 해줘')], [message(2, '멈춰')]]);
  const controls = [];
  const { gateway, spawned } = makeGateway({
    api,
    runControl: async ({ control }) => { controls.push(control); return { ok: true, text: '⏹ 멈췄습니다' }; },
  });

  // 1회차: 일반 메시지 → ACK + 에이전트 턴 시작(끝나지 않은 상태)
  const first = await gateway.pollOnce({ offset: 0, timeoutSec: 0 });
  await gateway.settle();
  assert.equal(first.handled, 1);
  assert.equal(spawned.length, 1, '에이전트 턴이 시작되어야 한다');
  assert.ok(api.sent.some((entry) => entry.text === ACK_TEXT), '먼저 접수 ACK 를 보낸다');

  // 2회차: 턴이 진행 중인 상태에서 "멈춰" → 즉시 실행
  const second = await gateway.pollOnce({ offset: first.offset, timeoutSec: 0 });
  await gateway.settle();
  assert.equal(second.handled, 1);
  assert.deepEqual(controls, ['stop'], '턴이 도는 중에도 중단이 즉시 실행되어야 한다');
  assert.ok(spawned[0].child.killed === true, '진행 중인 에이전트 자식도 함께 종료한다');
});

test('일반 메시지는 ACK → 턴 실행 → 최종 답변 순서로 처리된다', async () => {
  const api = fakeApi([[message(1, '상태 알려줘 말고 작업')]]);
  const messages = [];
  const { gateway, spawned } = makeGateway({
    api,
    messages,
    spawnAgent: ({ onExit }) => { messages.push({ id: 11, text: '작업 결과입니다.' }); queueMicrotask(() => onExit(0)); },
  });
  await gateway.pollOnce({ offset: 0, timeoutSec: 0 });
  await gateway.settle();
  assert.equal(spawned.length, 1);
  const texts = api.sent.map((entry) => entry.text);
  assert.equal(texts[0], ACK_TEXT);
  const edited = api.edited.map((entry) => entry.text);
  // 요청 1건 = 메시지 1건: 접수 메시지를 최종 답변으로 편집한다(새 메시지 금지).
  // 본문 + 완료 표식(— ✅ 작업 완료 …) 한 건으로 편집된다.
  assert.ok(edited.some((text) => text.startsWith('작업 결과입니다.') && /✅ 완료 \d/u.test(text)), '최종 답변은 접수 메시지를 편집해 1건으로 보낸다');
  assert.equal(api.sent.length, 1, '추가 전송이 없어야 한다(2건씩 오던 문제)');
});

test('턴은 직렬화된다(두 번째 메시지는 첫 턴이 끝난 뒤 실행)', async () => {
  const api = fakeApi([[message(1, '첫 작업'), message(2, '둘째 작업')]]);
  const messages = [];
  const exits = [];
  const { gateway, spawned } = makeGateway({
    api,
    messages,
    spawnAgent: ({ onExit }) => { exits.push(onExit); },
  });
  await gateway.pollOnce({ offset: 0, timeoutSec: 0 });
  await gateway.settle();
  assert.equal(spawned.length, 1, '동시에 두 개의 에이전트 턴을 돌리지 않는다');
  assert.equal(gateway.queueLength(), 1);
  messages.push({ id: 21, text: '첫 결과' });
  exits.shift()(0);
  await gateway.settle();
  assert.equal(spawned.length, 2, '첫 턴이 끝나면 대기 메시지가 실행된다');
  assert.ok(spawned[1].text.startsWith('둘째 작업'), `원문이 보존되어야 한다: ${spawned[1].text}`);
});

test('허용목록 밖 발신자는 아무 것도 실행하지 않는다', async () => {
  const api = fakeApi([[message(1, '/stop', { userId: '999', chatId: '-100999' })]]);
  const controls = [];
  const { gateway, logs } = makeGateway({ api, runControl: async ({ control }) => { controls.push(control); return { ok: true, text: 'x' }; } });
  await gateway.pollOnce({ offset: 0, timeoutSec: 0 });
  await gateway.settle();
  assert.deepEqual(controls, []);
  assert.equal(api.sent.length, 0);
  assert.ok(logs.some((entry) => entry.event === 'OWN_IGNORED_SENDER'));
});

test('/status 는 제어 명령으로 즉시 조회해 답한다(에이전트 턴 없음)', async () => {
  const api = fakeApi([[message(1, '/status')]]);
  const calls = [];
  const { gateway, spawned } = makeGateway({ api, runControl: async ({ control }) => { calls.push(control); return { ok: true, text: '📊 상태: 실행 중' }; } });
  await gateway.pollOnce({ offset: 0, timeoutSec: 0 });
  await gateway.settle();
  assert.deepEqual(calls, ['status']);
  assert.equal(spawned.length, 0);
  assert.ok(api.sent.some((entry) => entry.text.includes('상태')));
});

test('409 Conflict 는 충돌로 보고하고 아무 것도 실행하지 않는다', async () => {
  const logs = [];
  const api = { async getUpdates() { return { ok: false, errorCode: 409, description: 'Conflict' }; }, async sendMessage() { return { ok: true, result: {} }; }, async editMessage() { return { ok: true }; } };
  const { gateway } = makeGateway({ api });
  gateway; // 사용
  const gw = createOwnGateway({ api, allowedUserIds: [USER], classifyControl: () => null, log: async (entry) => { logs.push(entry); } });
  const result = await gw.pollOnce({ offset: 0, timeoutSec: 0 });
  assert.equal(result.ok, false);
  assert.equal(result.conflict, true);
  assert.ok(logs.some((entry) => entry.event === 'OWN_POLL_CONFLICT'));
});

test('offset 은 처리한 update_id + 1 로 전진한다(중복 처리 방지)', async () => {
  const api = fakeApi([[message(41, '작업 하나'), message(42, '작업 둘')]]);
  const { gateway } = makeGateway({ api, spawnAgent: ({ onExit }) => queueMicrotask(() => onExit(0)) });
  const result = await gateway.pollOnce({ offset: 0, timeoutSec: 0 });
  assert.equal(result.offset, 43);
});

/* ── 작업 중 질문 병렬 응답(Codex/Claude 처럼 "작업하면서 말 걸기") ─────────── */

test('작업 중 질문은 큐에 쌓이지 않고 즉시 병렬 답변을 띄운다(작업 턴은 계속 산다)', async () => {
  const api = fakeApi([[
    message(51, '새 작업: 차트 화면 레이아웃 정리해줘'),
    message(52, '지금 어디까지 했어?'),
  ]]);
  const { gateway, spawned, consulted } = makeGateway({ api, withConsult: true });
  await gateway.pollOnce({ offset: 0, timeoutSec: 0 });
  await gateway.settle();

  assert.equal(spawned.length, 1, '작업 턴은 하나만 실행된다');
  assert.equal(consulted.length, 1, '작업 중 질문은 병렬 보조 턴으로 즉시 답한다');
  assert.equal(gateway.queueLength(), 0, '질문이 큐에 남아 작업 종료까지 기다리면 안 된다(작업 중 답변 불가)');
  assert.equal(gateway.stats().turnAlive, true, '질문에 답하는 동안 작업 턴은 계속 살아 있어야 한다');
  assert.match(consulted[0].context, /진행 기록/u, '답변 근거로 진행 중 세션 기록을 넘긴다');

  consulted[0].exit(0, { stdout: '차트 화면 레이아웃 정리 중입니다.' });
  await gateway.settle();
  assert.ok(api.sent.some((entry) => entry.text.includes('차트 화면 레이아웃 정리 중입니다.')), '병렬 답변이 텔레그램으로 전송된다');
  assert.equal(gateway.stats().turnAlive, true, '답변이 끝나도 작업 턴은 그대로다');
});

test('병렬 답변 자원이 부족하면 큐로 되돌리고 작업 턴을 건드리지 않는다', async () => {
  const api = fakeApi([[message(61, '새 작업: 로그 정리'), message(62, '지금 어디까지 했어?')]]);
  const { gateway, consulted, logs } = makeGateway({ api, withConsult: true, canRunConsult: () => false });
  await gateway.pollOnce({ offset: 0, timeoutSec: 0 });
  await gateway.settle();

  assert.equal(consulted.length, 0, '자원이 부족하면 새 프로세스를 띄우지 않는다');
  assert.equal(gateway.queueLength(), 1, '질문은 큐에 남아 작업 종료 뒤 답변된다');
  assert.ok(logs.some((entry) => entry.event === 'OWN_CONSULT_SKIPPED'), '건너뛴 사실을 정직하게 남긴다');
});

test('작업 중 "멈춰"는 병렬 답변 프로세스도 함께 종료한다', async () => {
  const api = fakeApi([
    [message(71, '새 작업: 배포 스크립트 손봐')],
    [message(72, '지금 뭐 해?')],
    [message(73, '멈춰')],
  ]);
  const { gateway, spawned, consulted } = makeGateway({ api, withConsult: true });
  const first = await gateway.pollOnce({ offset: 0, timeoutSec: 0 });
  await gateway.settle();
  const second = await gateway.pollOnce({ offset: first.offset, timeoutSec: 0 });
  await gateway.settle();
  assert.equal(consulted.length, 1, '질문에는 병렬 답변이 붙는다');

  await gateway.pollOnce({ offset: second.offset, timeoutSec: 0 });
  await gateway.settle();
  assert.equal(consulted[0].child.killed, true, '중단 시 병렬 답변 자식도 정리한다');
  assert.equal(spawned[0].child.killed, true, '진행 중 작업 자식도 정리한다');
});

test('짧은 잡담은 병렬 턴을 띄우지 않는다(자원 낭비 방지)', async () => {
  const api = fakeApi([[message(81, '새 작업: 정리'), message(82, 'ㅇㅋ')]]);
  const { gateway, consulted } = makeGateway({ api, withConsult: true });
  await gateway.pollOnce({ offset: 0, timeoutSec: 0 });
  await gateway.settle();
  assert.equal(consulted.length, 0);
  assert.equal(gateway.queueLength(), 1);
});

/* ── 채널 왕복(미러) · 입력 중 표시 · 진행 배너 · 실행자 단일화 ───────────── */

test('작업 중에는 "입력 중…"(sendChatAction) 을 보낸다 — 방 이름 아래 표시', async () => {
  const api = fakeApi([[message(91, '새 작업: 대시보드 정리')]]);
  const { gateway } = makeGateway({ api });
  await gateway.pollOnce({ offset: 0, timeoutSec: 0 });
  await gateway.settle();
  await gateway.tick();
  assert.ok(api.actions.some((entry) => entry.action === 'typing'), 'typing 액션을 보내야 "입력 중…" 이 뜬다');
});

test('텔레그램 발화와 작업 시작/완료가 미러 이력에 남는다(터미널에서 tail 로 보임)', async () => {
  const api = fakeApi([[message(92, '새 작업: 로그 정리')]]);
  const mirrors = [];
  const { gateway } = makeGateway({ api, mirrors });
  await gateway.pollOnce({ offset: 0, timeoutSec: 0 });
  await gateway.settle();
  assert.ok(mirrors.some((entry) => entry.kind === 'inbound' && entry.text === '새 작업: 로그 정리'), '사용자 발화가 이력에 남는다');
  assert.ok(mirrors.some((entry) => entry.kind === 'task'), '작업 시작이 이력에 남는다');
  assert.ok(mirrors.every((entry) => entry.channel === 'telegram'), '텔레그램에서 온 기록으로 태그된다');
});

test('다른 채널(PC)이 작업 중이면 텔레그램은 시작하지 않고 대기한다(중복 작업 차단)', async () => {
  const api = fakeApi([[message(94, '새 작업: 동시에 시작하면 안 되는 작업')]]);
  const lease = { acquire: () => ({ ok: false, reason: 'HELD_BY_OTHER', holder: 'cli' }), released: 0 };
  const mirrors = [];
  const { gateway, spawned, logs } = makeGateway({ api, lease, mirrors });
  await gateway.pollOnce({ offset: 0, timeoutSec: 0 });
  await gateway.settle();
  assert.equal(spawned.length, 0, '다른 채널이 실행 중이면 에이전트를 띄우지 않는다');
  assert.equal(gateway.queueLength(), 1, '요청은 버리지 않고 대기시킨다(끝나면 실행)');
  assert.ok(logs.some((entry) => entry.event === 'OWN_TURN_LEASE_BLOCKED'));
  assert.ok(mirrors.some((entry) => entry.kind === 'blocked'), '대기 사실을 이력에 남긴다');
});

test('리스가 비면 정상 시작하고, 작업이 끝나면 리스를 풀어준다(다른 채널이 이어받게)', async () => {
  const api = fakeApi([[message(95, '새 작업: 리스 해제 확인')]]);
  const lease = { acquire: () => ({ ok: true }), released: 0 };
  const { gateway, spawned } = makeGateway({ api, lease });
  await gateway.pollOnce({ offset: 0, timeoutSec: 0 });
  await gateway.settle();
  assert.equal(spawned.length, 1);
  spawned[0].exit(0, { stdout: '끝' });
  await gateway.settle();
  assert.equal(lease.released, 1, '작업 종료 시 리스를 해제해야 다른 채널이 막히지 않는다');
});

test('봇이 보낸 메시지(자기 보고 포함)는 작업 지시로 실행하지 않는다 — 자기 루프 방지', async () => {
  const api = fakeApi([[{
    update_id: 96,
    message: { message_id: 960, from: { id: 9095017509, is_bot: true, username: 'seungjae_goose_assistant_bot' }, chat: { id: 6174128992 }, text: '🔧 텔레그램 채널 업데이트 (보고)' },
  }]]);
  const { gateway, spawned, logs } = makeGateway({ api });
  await gateway.pollOnce({ offset: 0, timeoutSec: 0 });
  await gateway.settle();
  assert.equal(spawned.length, 0, '봇 자신의 메시지로 에이전트 턴을 돌리면 자기 대화 루프가 된다');
  assert.equal(gateway.queueLength(), 0);
  assert.ok(logs.some((entry) => entry.event === 'OWN_IGNORED_BOT'));
});

test('작업이 없을 때는 아무 메시지도 보내지 않는다(대기 중 소음 금지)', async () => {
  const api = fakeApi([[]]);
  const { gateway } = makeGateway({ api, mirrors: [] });
  await gateway.pollOnce({ offset: 0, timeoutSec: 0 });
  await gateway.settle();
  await gateway.tick();
  await gateway.tick();
  assert.equal(api.sent.length, 0, '대기 중에는 전송 0건이어야 한다(배너/하트비트 메시지 폐지)');
  assert.equal(api.edited.length, 0);
  assert.equal(api.actions.length, 0, '타이핑도 작업 중일 때만 표시한다');
});

test('"입력 중…" 은 long-poll 과 무관하게 작업 내내 유지되고, 답변이 오면 멈춘다', async () => {
  const api = fakeApi([[message(97, '새 작업: 긴 작업')]]);
  const { gateway, spawned } = makeGateway({ api });
  await gateway.pollOnce({ offset: 0, timeoutSec: 0 });
  await gateway.settle();
  const first = api.actions.length;
  assert.ok(first >= 1, '작업 시작 즉시 타이핑을 보낸다');

  // 폴링 루프를 돌리지 않아도(긴 long-poll 상황) 타이핑이 계속 나가야 한다.
  await new Promise((done) => setTimeout(done, 200));
  const during = api.actions.length;
  assert.ok(during > first, '작업 중에는 타이핑이 반복 전송된다(5초 만료 대응)');

  spawned[0].exit(0, { stdout: '끝' });
  await gateway.settle();
  const afterStop = api.actions.length;
  await new Promise((done) => setTimeout(done, 200));
  assert.equal(api.actions.length, afterStop, '답변이 도착하면 타이핑은 즉시 멈춘다');
});

test('goose stdout 이 답변의 정본이다(세션 DB 누락 시에도 빈 답변이 나가지 않는다)', async () => {
  const api = fakeApi([[message(98, '새 작업: stdout 확인')]]);
  const { gateway } = makeGateway({
    api,
    messages: [],   // 세션 DB 에 아무 것도 없다(실제로 있었던 상황)
    spawnAgent: ({ onExit }) => queueMicrotask(() => onExit(0, { stdout: '(node:1) ExperimentalWarning: SQLite\nPONG\n' })),
  });
  await gateway.pollOnce({ offset: 0, timeoutSec: 0 });
  await gateway.settle();
  const edited = api.edited.map((entry) => entry.text);
  assert.ok(edited.some((text) => text.startsWith('PONG')), `stdout 본문이 답변으로 나가야 한다: ${JSON.stringify(edited)}`);
  assert.ok(!edited.some((entry) => entry.includes('비어 있습니다')), '빈 답변 문구가 나가면 안 된다');
});

test('턴 종료 표식: 완료/중단/비정상을 결정적으로 구분한다(텔레그램에서 끝난 건지 알 수 있게)', async () => {
  const { turnFooter } = await import('./own-gateway.mjs');
  const base = Date.UTC(2026, 11, 6, 10, 7, 36);
  assert.equal(turnFooter({ ok: true, durationMs: 53_000, nowMs: base }), '✅ 완료 53초 · 19:07');
  assert.match(turnFooter({ ok: true, durationMs: 127_000, nowMs: base }), /^✅ 완료 2분 7초/u);
  assert.equal(turnFooter({ cancelled: true, durationMs: 4_000, nowMs: base }), '⏹ 중단 4초');
  assert.match(turnFooter({ ok: false, durationMs: 9_000, exitCode: 1, nowMs: base }), /^⚠️ 실패 \(code=1\)/u);
});

test('텔레그램 답변 계약: 완료 답변은 한국어 결과 요약만 남기라고 지시한다(사용자 요구 2026-12-07)', async () => {
  const { buildTelegramTurnPrompt, TELEGRAM_REPLY_CONTRACT_MARKER } = await import('./own-gateway.mjs');
  const wrapped = buildTelegramTurnPrompt('차트 화면 고쳐줘');
  assert.ok(wrapped.startsWith('차트 화면 고쳐줘'), '사용자 원문은 맨 앞에 그대로 둔다');
  assert.ok(wrapped.includes(TELEGRAM_REPLY_CONTRACT_MARKER), '답변 계약이 붙어야 한다');
  assert.match(wrapped, /한국어/u);
  assert.match(wrapped, /결과만 3~6줄로 요약/u);
  assert.match(wrapped, /번역 금지/u, '코드·에러 원문은 번역하지 말라고 명시한다');
  // 이미 붙은 텍스트에 또 붙이지 않는다(재개·재실행 시 계약이 쌓이지 않게).
  assert.equal(buildTelegramTurnPrompt(wrapped), wrapped);
  assert.equal(buildTelegramTurnPrompt('   '), '');
});

test('텔레그램 에이전트 턴에는 답변 계약이 붙고, 제어 명령 경로에는 붙지 않는다', async () => {
  const api = fakeApi([[message(31, '리서치 요약 돌려줘')], [message(32, '/status')]]);
  const controls = [];
  const { gateway, spawned } = makeGateway({
    api,
    runControl: async ({ control }) => { controls.push(control); return { ok: true, text: '📊 ✅ 완료' }; },
  });
  await gateway.pollOnce({ offset: 0, timeoutSec: 0 });
  await gateway.settle();
  assert.equal(spawned.length, 1);
  assert.match(spawned[0].text, /^리서치 요약 돌려줘[\s\S]*텔레그램 답변 형식 v1/u, '에이전트 턴에는 원문 + 답변 계약이 간다');

  const second = await gateway.pollOnce({ offset: 2, timeoutSec: 0 });
  await gateway.settle();
  assert.deepEqual(controls, ['status'], '제어 명령은 원문 그대로 해석된다');
  assert.equal(spawned.length, 1, '제어 명령은 에이전트 턴을 띄우지 않는다');
});

test('텔레그램 표시 정리: 마크다운 기호/코드펜스/표 파이프를 걷어내고 결과만 남긴다', async () => {
  const { formatTelegramText } = await import('./own-gateway.mjs');
  const raw = [
    '**[상태]**',
    '```',
    '서비스 5개 active',
    '```',
    '| 항목 | 내용 |',
    '|---|---|',
    '| ACK | 22건 |',
    '- 첫째',
    '- 둘째',
    '',
    '',
  ].join('\n');
  const out = formatTelegramText(raw);
  assert.doesNotMatch(out, /\*\*|```|\|/u, `기호가 남아 있다: ${JSON.stringify(out)}`);
  assert.match(out, /^\[상태\]$/mu);
  assert.match(out, /ACK · 22건/u);
  assert.match(out, /• 첫째\n• 둘째/u);
  assert.doesNotMatch(out, /\n{3,}/u);
  // 길면 잘라서 한 화면에 담는다(텔레그램 4096자 제한 회피).
  const long = formatTelegramText('가'.repeat(5_000), { maxChars: 1_000 });
  assert.ok(long.length <= 1_200, `너무 길다: ${long.length}`);
  assert.match(long, /생략/u);
});
