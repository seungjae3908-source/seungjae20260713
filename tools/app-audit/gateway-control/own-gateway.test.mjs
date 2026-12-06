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
  let poll = 0;
  return {
    sent, edited,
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
  };
}

const message = (id, text, { userId = USER, chatId = USER } = {}) => ({
  update_id: id,
  message: { message_id: id * 10, from: { id: Number(userId) }, chat: { id: Number(chatId) }, text },
});

function makeGateway({ api, runControl = async () => ({ ok: true, text: '제어 완료' }), spawnAgent = null, messages = [], withConsult = false, canRunConsult = null }) {
  const spawned = [];
  const consulted = [];
  const logs = [];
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
    readAgentMessages: () => messages,
    agentMessageCursor: () => 0,
    log: async (entry) => { logs.push(entry); },
    streamIntervalMs: 0,
    pollTimeoutSec: 0,
  });
  return { gateway, spawned, consulted, logs };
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
  assert.ok(texts.includes('작업 결과입니다.'), '최종 답변이 전송되어야 한다');
  assert.ok(api.edited.some((entry) => entry.text.startsWith('✅ 완료')), '진행 메시지는 완료로 마감한다');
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
  assert.equal(spawned[1].text, '둘째 작업');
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
