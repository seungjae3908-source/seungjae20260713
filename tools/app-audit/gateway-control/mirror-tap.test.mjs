/**
 * mirror-tap.test.mjs — 채널 왕복 미러 회귀.
 *
 * 핵심 계약:
 *   1) 텔레그램(게이트웨이) 세션 기록은 되돌려 보내지 않는다(무한 루프 방지).
 *   2) 비밀값(봇 토큰·패스워드)은 마스킹한다.
 *   3) 셸 창(TTY) 표시는 **표시 전용**이며 커서로 중복 표시를 막는다.
 *   4) 이미지/도구 응답/턴 컨텍스트는 미러하지 않는다.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { appendMirror } from './mirror-log.mjs';
import {
  classifyRow, extractFinalText, extractText, formatTtyLine, listActiveTtys, maskSecrets, readTapState, runTapOnce, writeTapState,
} from './mirror-tap.mjs';

const row = (id, { sessionId = 'TERM_1', role = 'user', text = 'hello', extra = [] } = {}) => ({
  id,
  session_id: sessionId,
  role,
  content_json: JSON.stringify([{ type: 'text', text }, ...extra]),
});

test('비밀값은 마스킹된다(미러가 방으로 새지 않게)', () => {
  assert.equal(maskSecrets('TELEGRAM_BOT_TOKEN=9095017509:AAGaVHX4wv6zvBEYADKjGPJsSNaJ_7zSYMA').includes('AAGaVHX4'), false);
  assert.match(maskSecrets('API_KEY=abcdef123456'), /<MASKED>/u);
  assert.match(maskSecrets('sk-abcdefghijklmnopqrstuv'), /sk-<MASKED>/u);
});

test('도구 응답·턴 컨텍스트·빈 텍스트는 미러하지 않는다', () => {
  assert.equal(classifyRow(row(1, { text: '<turn-context>2026-12-06</turn-context>' })), null);
  assert.equal(classifyRow({ id: 2, session_id: 'TERM_1', role: 'user', content_json: JSON.stringify([{ type: 'toolResponse', toolResult: {} }]) }), null);
  assert.equal(classifyRow(row(3, { text: '' })), null);
  assert.equal(extractText(JSON.stringify([{ type: 'text', text: '본문' }, { type: 'toolRequest' }])), '본문');
  // 대화 압축 요약·턴 컨텍스트는 사용자 글이 아니므로 미러하지 않는다.
  assert.equal(classifyRow(row(4, { text: '# Conversation Summary\n## User Intent ...' })), null);
  assert.equal(classifyRow(row(5, { text: 'Your context was compacted. The previous message contains...' })), null);
  assert.equal(extractFinalText(JSON.stringify([{ type: 'text', text: 'Your context was compacted. 이전 대화 요약' }])), '');
});

test('텔레그램(게이트웨이) 세션은 되돌려 보내지 않는다 — 무한 루프 방지', () => {
  const gatewayRow = row(10, { sessionId: '20261126_1', text: '텔레그램에서 온 작업' });
  assert.equal(classifyRow(gatewayRow, { gatewaySessionIds: ['20261126_1'] }), null);
  const terminalRow = row(11, { sessionId: '20261206_3', text: '서버에서 한 작업' });
  assert.deepEqual(classifyRow(terminalRow, { gatewaySessionIds: ['20261126_1'] }), { kind: 'user', text: '서버에서 한 작업' });
});

test('터미널 발화는 텔레그램으로, 텔레그램 발화는 TTY 로 (표시 전용)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tapit-'));
  const ttyFile = join(root, 'tty.log');
  const sent = [];
  const rows = [
    row(101, { sessionId: 'TERM_1', role: 'user', text: '서버에서 질문합니다' }),
    row(102, { sessionId: 'TERM_1', role: 'assistant', text: '서버에서 답합니다' }),
    row(103, { sessionId: 'GW_1', role: 'user', text: '텔레그램에서 온 것' }),
  ];
  const db = {
    prepare(sql) {
      if (sql.includes('max(id)')) return { get: () => ({ m: 103 }) };
      if (sql.includes('id >')) return { all: () => rows };
      return { get: () => null, all: () => [] };
    },
  };
  // 이미 100번까지 미러했다고 가정 → 101~103 만 대상(부트스트랩으로 과거를 훑지 않는다).
  writeTapState(root, { lastMessageId: 100, lastMirrorAtMs: 0 });
  appendMirror(root, { channel: 'telegram', kind: 'inbound', text: '폰에서 보낸 메시지', atMs: 5_000 });
  const ttyWrites = [];
  const result = await runTapOnce({
    stateRoot: root,
    db,
    send: async (text) => { sent.push(text); return { ok: true }; },
    gatewaySessionIds: ['GW_1'],
    pushToTty: true,
    ttys: [ttyFile],
    onMirror: async () => {},
    nowMs: 10_000,
  });
  assert.equal(result.forwarded.length, 2, '터미널 user/assistant 두 건만 전송');
  assert.ok(sent[0].includes('서버에서 질문합니다'));
  assert.ok(sent[0].startsWith('🖥 PC(나)'));
  assert.ok(sent[1].startsWith('🖥 PC(AI)'));
  assert.ok(!sent.some((text) => text.includes('텔레그램에서 온 것')), '게이트웨이 세션은 제외');
  assert.equal(result.pushed, 1, '텔레그램 발화는 TTY 로 1건 표시');
  assert.equal(readTapState(root).lastMessageId, 103, '커서는 최대 id 로 전진(중복 방지)');

  // 같은 사이클을 다시 돌려도 중복 전송하지 않는다.
  appendMirror(root, { channel: 'telegram', kind: 'inbound', text: '또 하나', atMs: 20_000 });
  const again = await runTapOnce({ stateRoot: root, db: { prepare: () => ({ get: () => ({ m: 103 }), all: () => [] }) }, send: async () => ({ ok: true }), gatewaySessionIds: ['GW_1'], pushToTty: true, ttys: [ttyFile], nowMs: 21_000 });
  assert.equal(again.forwarded.length, 0, '같은 메시지를 두 번 보내지 않는다');
  rmSync(root, { recursive: true, force: true });
});

test('TTY 표시는 흐리게 한 줄로, 실행 문자가 들어가지 않는다', () => {
  const line = formatTtyLine({ channel: 'telegram', kind: 'inbound', text: '이어서해', atMs: Date.parse('2026-12-06T06:41:00Z') });
  assert.match(line, /\[TG 15:41\]/u);
  assert.match(line, /사용자: 이어서해/u);
  assert.ok(line.endsWith('\r\n'), '셸 프롬프트를 깨지 않게 줄바꿈으로 끝난다');
  assert.equal(line.split('\n').length - 1, 2, 'CRLF 두 번(앞/뒤)만 사용한다');
});

test('활성 TTY 목록은 who 출력에서 뽑는다(없으면 빈 배열)', () => {
  assert.deepEqual(listActiveTtys({ whoOutput: 'root     pts/0        2026-12-06 09:09 (1.2.3.4)\nroot     pts/1        2026-12-06 13:08 (5.6.7.8)\n' }), ['/dev/pts/0', '/dev/pts/1']);
  assert.deepEqual(listActiveTtys({ whoOutput: '' }), []);
  assert.deepEqual(listActiveTtys({ runWho: () => { throw new Error('no who'); } }), []);
});

/* ── ① 턴이 끝난 최종 답변만 ─────────────────────────────────────────────── */

const makeDb = (rows, { activityRows = [] } = {}) => {
  const maxId = rows.reduce((max, item) => Math.max(max, Number(item.id) || 0), 0);
  return {
    prepare(sql) {
      if (sql.includes('max(id)')) return { get: () => ({ m: maxId }) };
      if (sql.includes('left join sessions')) return { all: () => activityRows };
      if (sql.includes('id >')) return { all: () => rows };
      return { get: () => null, all: () => [] };
    },
  };
};

const partsRow = (id, { sessionId = 'TERM_1', role = 'assistant', ts = 1_796_539_600, parts }) => ({
  id,
  session_id: sessionId,
  role,
  created_timestamp: ts,
  content_json: JSON.stringify(parts),
});

test('중간 사고 과정은 보내지 않고, 턴이 끝난 최종 답변만 보낸다', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tapfinal-'));
  const sent = [];
  const rows = [
    partsRow(201, { role: 'user', ts: 1_796_539_600, parts: [{ type: 'text', text: '미러 고쳐줘' }] }),
    partsRow(202, { ts: 1_796_539_610, parts: [{ type: 'thinking', thinking: '생각 중' }, { type: 'toolRequest', toolCall: { value: { name: 'shell', arguments: { command: 'ls' } } } }] }),
    partsRow(203, { ts: 1_796_539_620, parts: [{ type: 'text', text: '중간 보고입니다 — 지금 고치는 중' }, { type: 'toolRequest', toolCall: { value: { name: 'shell', arguments: { command: 'pwd' } } } }] }),
    partsRow(204, { ts: 1_796_539_700, parts: [{ type: 'text', text: '최종 답변입니다. 세 가지 모두 반영했습니다.' }] }),
  ];
  writeTapState(root, { lastMessageId: 200, lastMirrorAtMs: 0 });
  const result = await runTapOnce({
    stateRoot: root, db: makeDb(rows), send: async (text) => { sent.push(text); return { ok: true }; },
    gatewaySessionIds: ['GW_1'], pushToTty: false, nowMs: 1_796_539_800_000,
  });
  assert.equal(result.forwarded.length, 2, '사용자 발화 + 최종 답변 두 건');
  assert.ok(sent[0].startsWith('🖥 PC(나)') && sent[0].includes('미러 고쳐줘'));
  assert.ok(sent[1].startsWith('🖥 PC(AI)') && sent[1].includes('최종 답변입니다'), '최종 답변만 간다');
  assert.equal(sent.some((text) => text.includes('중간 보고')), false, '중간 발화는 보내지 않는다');
  rmSync(root, { recursive: true, force: true });
});

test('턴 종료 판정은 조용해진 뒤(settleMs)에 하고, 다음 발화가 오면 그 전에 flush 한다', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tapsettle-'));
  const sent = [];
  const rows = [partsRow(301, { role: 'user', ts: 1_796_540_000, parts: [{ type: 'text', text: '첫 지시' }] }), partsRow(302, { ts: 1_796_540_010, parts: [{ type: 'text', text: '첫 답변' }] })];
  writeTapState(root, { lastMessageId: 300, lastMirrorAtMs: 0 });
  const args = { stateRoot: root, send: async (text) => { sent.push(text); return { ok: true }; }, gatewaySessionIds: ['GW_1'], pushToTty: false, settleMs: 5_000 };

  // 아직 조용해지지 않았다(2초) → 최종 답변은 보류
  const early = await runTapOnce({ ...args, db: makeDb(rows), nowMs: 1_796_540_012_000 });
  assert.equal(early.forwarded.length, 1, '사용자 발화만 먼저');
  assert.equal(readTapState(root).pending.TERM_1?.text, '첫 답변', '최종 답변은 pending 에 보관');

  // 조용해졌다(6초) → 최종 답변 전송
  const late = await runTapOnce({ ...args, db: makeDb(rows), nowMs: 1_796_540_016_000 });
  assert.equal(late.forwarded.length, 1);
  assert.ok(sent.at(-1).includes('첫 답변'));
  assert.equal(readTapState(root).pending.TERM_1, undefined, '보낸 뒤 pending 은 비운다');

  // 다음 발화가 먼저 오면 그 시점에 flush 된다(순서 보존)
  const next = [partsRow(310, { role: 'user', ts: 1_796_541_000, parts: [{ type: 'text', text: '두 번째 지시' }] }), partsRow(311, { ts: 1_796_541_010, parts: [{ type: 'text', text: '두 번째 답변' }] })];
  writeTapState(root, { lastMessageId: 309, lastMirrorAtMs: 0, pending: { TERM_1: { lastId: 302, text: '첫 답변', atMs: 1_796_540_010_000, lastSeenAtMs: 1_796_540_010_000 } } });
  sent.length = 0;
  const flushed = await runTapOnce({ ...args, db: makeDb(next), nowMs: 1_796_541_011_000 });
  assert.equal(flushed.forwarded.length, 2);
  assert.ok(sent[0].includes('첫 답변'), '이전 턴 최종 답변이 먼저');
  assert.ok(sent[1].includes('두 번째 지시'));
  rmSync(root, { recursive: true, force: true });
});

/* ── ③ 텔레그램 작업 로그 → 셸 창 ────────────────────────────────────────── */

test('텔레그램 명령의 실시간 작업 로그가 쉘 창에 흘러간다(도구 호출·발화, thinking 제외)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'taplive-'));
  const ttyFile = join(root, 'tty.log');
  const rows = [
    partsRow(401, { sessionId: 'GW_1', role: 'user', ts: 1_796_542_000, parts: [{ type: 'text', text: '배포해줘' }] }),
    partsRow(402, { sessionId: 'GW_1', ts: 1_796_542_002, parts: [{ type: 'thinking', thinking: '비밀스런 사고' }, { type: 'toolRequest', toolCall: { value: { name: 'shell', arguments: { command: 'systemctl restart app' } } } }] }),
    partsRow(403, { sessionId: 'GW_1', ts: 1_796_542_005, parts: [{ type: 'text', text: '재시작했습니다.' }] }),
  ];
  writeTapState(root, { lastMessageId: 400, lastMirrorAtMs: 0, lastLiveLogId: 400 });
  const result = await runTapOnce({
    stateRoot: root, db: makeDb(rows), send: async () => ({ ok: true }),
    gatewaySessionIds: ['GW_1'], pushToTty: true, ttys: [ttyFile], nowMs: 1_796_542_006_000,
  });
  const written = readFileSync(ttyFile, 'utf8');
  assert.equal(result.forwarded.length, 0, '게이트웨이 세션은 방으로 되보내지 않는다');
  assert.ok(written.includes('🔧 shell: systemctl restart app'), '도구 호출이 쉘 창에 보인다');
  assert.ok(written.includes('💬 재시작했습니다.'), '진행 발화도 보인다');
  assert.equal(written.includes('비밀스런 사고'), false, 'thinking 은 흘리지 않는다');
  assert.ok(result.livePushed >= 2);
  assert.equal(readTapState(root).lastLiveLogId, 403, '실시간 커서로 중복 표시를 막는다');

  const again = await runTapOnce({ stateRoot: root, db: makeDb(rows), send: async () => ({ ok: true }), gatewaySessionIds: ['GW_1'], pushToTty: true, ttys: [ttyFile], nowMs: 1_796_542_007_000 });
  assert.equal(again.livePushed, 0, '같은 로그를 두 번 표시하지 않는다');
  rmSync(root, { recursive: true, force: true });
});

/* ── ④ 서버 작업 중 → 방에 "입력 중…" ─────────────────────────────────────── */

test('서버(쉘)에서 작업 중이면 방에 "입력 중…"을 보낸다 — 텔레그램 세션은 제외', async () => {
  const root = mkdtempSync(join(tmpdir(), 'taptyping-'));
  const typing = [];
  const nowSec = 1_796_543_000;
  const activityRows = [{ id: 1, session_id: '20261206_3', role: 'assistant', created_timestamp: nowSec, session_type: 'user', working_dir: '/root/seungjae20260713' }];
  const busy = await runTapOnce({
    stateRoot: root, db: makeDb([], { activityRows }), send: async () => ({ ok: true }),
    gatewaySessionIds: ['GW_1'], pushToTty: false, nowMs: nowSec * 1000,
    sendTyping: async (info) => { typing.push(info); },
  });
  assert.equal(busy.serverBusy.busy, true);
  assert.equal(typing.length, 1, '서버 작업 중이면 타이핑 1회');
  assert.equal(busy.serverBusy.sessionId, '20261206_3');

  // 게이트웨이(텔레그램) 세션의 기록만 있으면 타이핑하지 않는다(수신기가 직접 표시).
  const gatewayOnly = [{ id: 2, session_id: 'GW_1', role: 'assistant', created_timestamp: nowSec, session_type: 'gateway', working_dir: '/root/.config/goose/gateway/telegram/6174128992' }];
  typing.length = 0;
  const idle = await runTapOnce({
    stateRoot: root, db: makeDb([], { activityRows: gatewayOnly }), send: async () => ({ ok: true }),
    gatewaySessionIds: ['GW_1'], pushToTty: false, nowMs: nowSec * 1000,
    sendTyping: async (info) => { typing.push(info); },
  });
  assert.equal(idle.serverBusy.busy, false);
  assert.equal(typing.length, 0, '텔레그램 작업 중에는 미러가 타이핑을 보내지 않는다');
  rmSync(root, { recursive: true, force: true });
});

test('PC 최종 답변도 텔레그램 규칙으로 정리해 보낸다(줄바꿈·기호 제거, 사용자 발화는 한 줄)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tapfmt-'));
  const sent = [];
  const rows = [
    partsRow(211, { role: 'user', ts: 1_796_541_000, parts: [{ type: 'text', text: '양식 고쳐줘' }] }),
    partsRow(212, {
      ts: 1_796_541_100,
      parts: [{ type: 'text', text: '## 결과\n- **고침**: `formatTelegramText`\n- 남은 것: 없음' }],
    }),
  ];
  writeTapState(root, { lastMessageId: 210, lastMirrorAtMs: 0 });
  const result = await runTapOnce({
    stateRoot: root, db: makeDb(rows), send: async (text) => { sent.push(text); return { ok: true }; },
    gatewaySessionIds: ['GW_1'], pushToTty: false, nowMs: 1_796_541_200_000,
  });
  assert.equal(result.forwarded.length, 2);
  assert.equal(sent[0], '🖥 PC(나): 양식 고쳐줘', '사용자 발화는 한 줄로 붙인다');
  const answer = sent[1];
  assert.ok(answer.startsWith('🖥 PC(AI)\n\n'), `라벨은 첫 줄, 본문은 빈 줄 뒤: ${JSON.stringify(answer)}`);
  assert.doesNotMatch(answer, /\*\*|`/u, '마크다운 기호가 남으면 안 된다');
  assert.match(answer, /^■ 결과$/mu);
  assert.match(answer, /^• 고침: formatTelegramText$/mu);
  rmSync(root, { recursive: true, force: true });
});
