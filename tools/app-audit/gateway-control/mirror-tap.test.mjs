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
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { appendMirror } from './mirror-log.mjs';
import {
  classifyRow, extractText, formatTtyLine, listActiveTtys, maskSecrets, readTapState, runTapOnce, writeTapState,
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
});

test('텔레그램(게이트웨이) 세션은 되돌려 보내지 않는다 — 무한 루프 방지', () => {
  const gatewayRow = row(10, { sessionId: '20261126_1', text: '텔레그램에서 온 작업' });
  assert.equal(classifyRow(gatewayRow, { gatewaySessionIds: ['20261126_1'] }), null);
  const terminalRow = row(11, { sessionId: '20261206_3', text: '서버에서 한 작업' });
  assert.deepEqual(classifyRow(terminalRow, { gatewaySessionIds: ['20261126_1'] }), { kind: 'user', text: '서버에서 한 작업' });
});

test('터미널 발화는 텔레그램으로, 텔레그램 발화는 TTY 로 (표시 전용)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tapit-'));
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
    ttys: ['/dev/ttyFAKE'],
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
  const again = await runTapOnce({ stateRoot: root, db: { prepare: () => ({ get: () => ({ m: 103 }), all: () => [] }) }, send: async () => ({ ok: true }), gatewaySessionIds: ['GW_1'], pushToTty: true, ttys: ['/dev/ttyFAKE'], nowMs: 21_000 });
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
