/**
 * telegram-peek.test.mjs — 긴급 제어 레인(텔레그램 큐 비파괴 엿보기) 회귀 테스트.
 *
 * 실제 사고(2026-12-06): 긴 작업 중 사용자가 "멈춰"를 보냈지만 게이트웨이가 턴을 직렬화하느라
 * 그 메시지를 읽지 않았고, sessions.db 에도 없어서 브리지가 중단 명령을 **볼 수 없었다**.
 * 이 레인은 offset 없이 getUpdates 를 엿봐 중단/재개만 즉시 실행한다(소비하지 않음).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseCommand, classifyControlKind } from './commands.mjs';
import {
  PEEK_CONTRACT, PEEK_STATE_FILE,
  createPeekControl, extractPeekMessage, isAllowedPeekSender, loadPeekState, peekUpdates, savePeekState, selectControlUpdates,
} from './telegram-peek.mjs';

const USER = '6174128992';

/** 실제 컨트롤러가 쓰는 분류기와 동일한 규칙. */
function classify(text) {
  return classifyControlKind(parseCommand(text), text);
}

const update = (id, text, { userId = USER, chatId = USER } = {}) => ({
  update_id: id,
  message: { message_id: id + 1000, from: { id: Number(userId) }, chat: { id: Number(chatId) }, text },
});

function fakeFetch(payload) {
  return async () => ({ json: async () => payload });
}

test('메시지에서 발화·발신자·채팅을 꺼낸다(편집 메시지 포함)', () => {
  assert.deepEqual(extractPeekMessage(update(11, '멈춰')), { updateId: 11, messageId: 1011, text: '멈춰', userId: USER, chatId: USER });
  const edited = { update_id: 12, edited_message: { message_id: 1012, from: { id: 1 }, chat: { id: 1 }, text: '이어서 해' } };
  assert.equal(extractPeekMessage(edited).text, '이어서 해');
  assert.equal(extractPeekMessage({ update_id: 13 }), null);
  assert.equal(extractPeekMessage(update(14, '   ')), null);
});

test('발신자는 userId 허용목록만 인정한다(채팅방은 신원이 아니다)', () => {
  assert.equal(isAllowedPeekSender({ userId: USER }, { allowedUserIds: [USER] }), true);
  assert.equal(isAllowedPeekSender({ userId: '999' }, { allowedUserIds: [USER] }), false);
  assert.equal(isAllowedPeekSender({ userId: USER }, { allowedUserIds: [] }), false, '허용목록이 비면 아무도 통과시키지 않는다');
});

test('중단/재개는 제어로, 작업 지시·질문은 가로채지 않는다', () => {
  assert.equal(classify('멈춰'), 'stop');
  assert.equal(classify('/stop'), 'stop');
  assert.equal(classify('이어서 해'), 'resume');
  assert.equal(classify('2번 먼저 해'), 'reorder');
  assert.equal(classify('다음작업뭐야?'), null, '질문은 게이트웨이가 처리해야 한다');
  assert.equal(classify('로그인 화면 고쳐줘'), null, '작업 지시를 peeking 으로 가로채면 게이트웨이가 영영 못 받는다');
});

test('제어 발화만 추리고, 이미 처리한 updateId 와 다른 발신자는 걸러진다', () => {
  const updates = [update(21, '멈춰'), update(22, '다음작업뭐야?'), update(23, '멈춰', { userId: '999' }), update(24, '이어서 해')];
  const picked = selectControlUpdates(updates, { allowedUserIds: [USER], classify });
  assert.deepEqual(picked.filter((item) => !item.ignored).map((item) => [item.updateId, item.kind]), [[21, 'stop'], [24, 'resume']]);
  assert.equal(picked.find((item) => item.updateId === 23).ignored, 'SENDER_NOT_ALLOWED');
  const afterHandled = selectControlUpdates(updates, { allowedUserIds: [USER], classify, handled: new Set([21]) });
  assert.deepEqual(afterHandled.filter((item) => !item.ignored).map((item) => item.updateId), [24]);
});

test('getUpdates 를 offset 없이 호출한다(= 메시지를 소비하지 않는 엿보기)', async () => {
  let calledUrl = null;
  const fetchImpl = async (url) => { calledUrl = String(url); return { json: async () => ({ ok: true, result: [update(31, '멈춰')] }) }; };
  const result = await peekUpdates({ token: 'T', fetchImpl });
  assert.equal(result.ok, true);
  assert.equal(result.updates.length, 1);
  assert.match(calledUrl, /getUpdates\?timeout=0/u);
  assert.doesNotMatch(calledUrl, /offset=/u, 'offset 을 넘기면 Telegram 이 그 이전 업데이트를 삭제한다(게이트웨이가 영영 못 받는다)');
});

test('409 Conflict 는 충돌로 표시한다(다른 폴러가 롱폴 중)', async () => {
  const result = await peekUpdates({ token: 'T', fetchImpl: fakeFetch({ ok: false, error_code: 409, description: 'Conflict: terminated by other getUpdates request' }) });
  assert.equal(result.ok, false);
  assert.equal(result.conflict, true);
});

test('네트워크 오류는 예외로 터지지 않고 정직하게 반환된다', async () => {
  const result = await peekUpdates({ token: 'T', fetchImpl: async () => { throw Object.assign(new Error('boom'), { code: 'ECONNRESET' }); } });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'ECONNRESET');
});

test('처리 이력 저장/복구(재시작해도 같은 메시지를 두 번 실행하지 않는다)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'peek-state-'));
  try {
    const path = join(dir, PEEK_STATE_FILE);
    assert.deepEqual(loadPeekState(path), { contract: PEEK_CONTRACT, lastUpdateId: 0, handled: [] });
    savePeekState(path, { lastUpdateId: 44, handled: [43, 44] });
    assert.deepEqual(loadPeekState(path), { contract: PEEK_CONTRACT, lastUpdateId: 44, handled: [43, 44] });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('runOnce: "멈춰" 를 한 번만 실행하고, 두 번째 호출에서는 다시 실행하지 않는다', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'peek-once-'));
  try {
    const handled = [];
    const logs = [];
    const control = createPeekControl({
      token: 'T',
      statePath: join(dir, PEEK_STATE_FILE),
      allowedUserIds: [USER],
      classify,
      handle: async (item) => { handled.push(item.kind); },
      fetchImpl: fakeFetch({ ok: true, result: [update(51, '멈춰')] }),
      log: async (entry) => { logs.push(entry.event); },
      minIntervalMs: 0,
    });
    const first = await control.runOnce({ force: true });
    assert.deepEqual(first.handled.map((item) => item.kind), ['stop']);
    const second = await control.runOnce({ force: true });
    assert.deepEqual(second.handled, [], '이미 처리한 update 는 재실행하지 않는다(중단 폭주 방지)');
    assert.deepEqual(handled, ['stop']);
    assert.ok(logs.includes('PEEK_CONTROL_HANDLED'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('runOnce: 질문/작업 지시만 있으면 아무 것도 실행하지 않는다', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'peek-quiet-'));
  try {
    const handled = [];
    const control = createPeekControl({
      token: 'T', statePath: join(dir, PEEK_STATE_FILE), allowedUserIds: [USER], classify,
      handle: async (item) => { handled.push(item); },
      fetchImpl: fakeFetch({ ok: true, result: [update(61, '다음작업뭐야?'), update(62, '테스트 코드 고쳐줘')] }),
      minIntervalMs: 0,
    });
    const result = await control.runOnce({ force: true });
    assert.deepEqual(result.handled, []);
    assert.deepEqual(handled, []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('runOnce: 409 Conflict 후에는 backoff 하고 로그를 반복하지 않는다(게이트웨이 보호)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'peek-conflict-'));
  try {
    const logs = [];
    let calls = 0;
    const control = createPeekControl({
      token: 'T', statePath: join(dir, PEEK_STATE_FILE), allowedUserIds: [USER], classify,
      handle: async () => {},
      fetchImpl: async () => { calls += 1; return { json: async () => ({ ok: false, error_code: 409, description: 'Conflict' }) }; },
      log: async (entry) => { logs.push(entry.event); },
      minIntervalMs: 0, conflictBackoffMs: 30_000,
    });
    const first = await control.runOnce({ force: true });
    assert.equal(first.skipped, 'PEEK_CONFLICT');
    const second = await control.runOnce();
    assert.equal(second.skipped, 'CONFLICT_BACKOFF');
    assert.equal(calls, 1, 'backoff 중에는 텔레그램을 다시 건드리지 않는다');
    assert.deepEqual(logs, ['PEEK_CONFLICT_BACKOFF'], '충돌 로그는 한 번만 남긴다');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('runOnce: 실행 실패도 기록해서 무한 재시도하지 않는다(다음엔 sessions.db 경로가 처리)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'peek-fail-'));
  try {
    const control = createPeekControl({
      token: 'T', statePath: join(dir, PEEK_STATE_FILE), allowedUserIds: [USER], classify,
      handle: async () => { throw new Error('STOP_FAILED'); },
      fetchImpl: fakeFetch({ ok: true, result: [update(71, '멈춰')] }),
      minIntervalMs: 0,
    });
    const first = await control.runOnce({ force: true });
    assert.equal(first.handled[0].ok, false);
    assert.equal(first.handled[0].error, 'STOP_FAILED');
    const second = await control.runOnce({ force: true });
    assert.deepEqual(second.handled, []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('질문은 새 작업(newgoal)으로 분류되지 않는다 — "다음작업뭐야?" 가 워커를 스폰하던 사고', () => {
  assert.equal(parseCommand('다음작업뭐야?').kind, 'chat');
  assert.equal(parseCommand('다음 작업 뭐야').kind, 'chat');
  assert.equal(parseCommand('다음작업 뭐가 남았어').kind, 'chat');
  assert.equal(parseCommand('작업 변경 뭐 있어').kind, 'chat');
  // 진짜 지시는 그대로 새 작업이어야 한다(과잉 차단 금지).
  assert.equal(parseCommand('다음 작업은 차트 화면 수정해').kind, 'newgoal');
  assert.equal(parseCommand('새 작업: 리서치 화면').kind, 'newgoal');
});

test('classifyControlKind: /stop 류 슬래시 명령도 중단으로 인식한다', () => {
  assert.equal(classify('/stop'), 'stop');
  assert.equal(classify('/stop@seungjae_goose_assistant_bot'), 'stop');
  assert.equal(classify('/resume'), 'resume');
  assert.equal(classify('/stop 이라고 보내면 멈춰?'), null, '질문은 실행하지 않는다');
});
