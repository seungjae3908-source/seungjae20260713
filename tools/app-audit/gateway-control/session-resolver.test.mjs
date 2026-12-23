/**
 * session-resolver.test.mjs — 세션 회전 자동 추적 회귀 테스트.
 *
 * 실제 사고(2026-12-06): bridge 가 20261126_1 을 고정으로 읽는 동안 대화는 20261206_1 로
 * 회전해서, 사용자의 "멈춰"·질문이 하나도 처리되지 않았다.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { resolveActiveSession, selectHumanUserMessages, SESSION_RESOLVER_CONTRACT } from './session-resolver.mjs';

function makeDb() {
  const dir = mkdtempSync(join(tmpdir(), 'gwctl-session-'));
  const path = join(dir, 'sessions.db');
  const db = new DatabaseSync(path);
  db.exec(`
    create table sessions (id text primary key, name text, session_type text default 'user', working_dir text default '/root', created_at text, updated_at text);
    create table messages (id integer primary key autoincrement, session_id text, role text, content_json text, metadata_json text);
  `);
  return { db, dir, path };
}

const userText = (text) => JSON.stringify([{ type: 'text', text }]);
const toolResponse = (id) => JSON.stringify([{ type: 'toolResponse', id, toolResult: { status: 'success' } }]);

test('세션이 회전하면 최신 사람 발화가 있는 세션을 고른다', () => {
  const { db, dir } = makeDb();
  try {
    db.prepare('insert into sessions (id,name,created_at,updated_at) values (?,?,?,?)').run('20261126_1', 'old', '2026-11-26', '2026-12-06 03:53:40');
    db.prepare('insert into sessions (id,name,created_at,updated_at) values (?,?,?,?)').run('20261206_1', 'new', '2026-12-06', '2026-12-06 03:58:06');
    const ins = db.prepare('insert into messages (session_id, role, content_json, metadata_json) values (?,?,?,?)');
    ins.run('20261126_1', 'user', userText('예전 질문'), null);
    ins.run('20261206_1', 'user', userText('딥씨크. 내가 지금 텔레그램으로…'), null);

    const resolved = resolveActiveSession(db, { fallbackSessionId: '20261126_1' });
    assert.equal(resolved.contract, SESSION_RESOLVER_CONTRACT);
    assert.equal(resolved.sessionId, '20261206_1');
    assert.equal(resolved.reason, 'ROTATED_SESSION');
  } finally {
    db.close(); rmSync(dir, { recursive: true, force: true });
  }
});

test('toolResponse 만 있는 세션은 사람 발화 세션으로 오인하지 않는다', () => {
  const { db, dir } = makeDb();
  try {
    db.prepare('insert into sessions (id,name,created_at,updated_at) values (?,?,?,?)').run('auto', 'auto', '2026-12-06', '2026-12-06 09:00:00');
    db.prepare('insert into sessions (id,name,created_at,updated_at) values (?,?,?,?)').run('human', 'human', '2026-12-06', '2026-12-06 08:00:00');
    const ins = db.prepare('insert into messages (session_id, role, content_json, metadata_json) values (?,?,?,?)');
    ins.run('auto', 'user', toolResponse('call_1'), null);
    ins.run('auto', 'assistant', JSON.stringify([{ type: 'text', text: '작업 결과' }]), null);
    ins.run('human', 'user', userText('상태 알려줘'), null);

    const resolved = resolveActiveSession(db, { fallbackSessionId: 'auto' });
    assert.equal(resolved.sessionId, 'human');
  } finally {
    db.close(); rmSync(dir, { recursive: true, force: true });
  }
});

test('사람 발화가 없으면 fallback 세션을 유지한다(하위 호환)', () => {
  const { db, dir } = makeDb();
  try {
    db.prepare('insert into sessions (id,name,created_at,updated_at) values (?,?,?,?)').run('only-tools', 'x', '2026-12-06', '2026-12-06 09:00:00');
    db.prepare('insert into messages (session_id, role, content_json, metadata_json) values (?,?,?,?)').run('only-tools', 'user', toolResponse('c'), null);
    const resolved = resolveActiveSession(db, { fallbackSessionId: 'fallback-1' });
    assert.equal(resolved.sessionId, 'fallback-1');
    assert.equal(resolved.reason, 'FALLBACK_NO_HUMAN_MESSAGE');
  } finally {
    db.close(); rmSync(dir, { recursive: true, force: true });
  }
});

test('cursor 이후 사람 발화를 세션과 무관하게 읽는다(회전 중 메시지 유실 방지)', () => {
  const { db, dir } = makeDb();
  try {
    const ins = db.prepare('insert into messages (session_id, role, content_json, metadata_json) values (?,?,?,?)');
    ins.run('20261126_1', 'user', userText('old'), null);
    ins.run('20261206_1', 'user', userText('new-message'), null);
    ins.run('20261206_1', 'user', toolResponse('call_9'), null);
    const cursor = Number(db.prepare('select max(id) as id from messages').get().id) - 2;
    const rows = selectHumanUserMessages(db, { cursor, limit: 10 });
    assert.equal(rows.length, 1);
    assert.match(String(rows[0].content_json), /new-message/u);
  } finally {
    db.close(); rmSync(dir, { recursive: true, force: true });
  }
});

test('터미널 세션이 더 최근이어도 게이트웨이(텔레그램) 세션을 고른다', () => {
  const { db, dir } = makeDb();
  try {
    // 게이트웨이 세션 표식: session_type='gateway' + working_dir 이 ~/.config/goose/gateway/…
    db.prepare('insert into sessions (id,name,session_type,working_dir,created_at,updated_at) values (?,?,?,?,?,?)')
      .run('telegram', 'telegram', 'gateway', '/root/.config/goose/gateway/telegram/6174128992', '2026-12-06', '2026-12-06 04:13:43');
    db.prepare('insert into sessions (id,name,session_type,working_dir,created_at,updated_at) values (?,?,?,?,?,?)')
      .run('terminal', 'terminal', 'user', '/root/seungjae20260713', '2026-12-06', '2026-12-06 04:12:48');
    const ins = db.prepare('insert into messages (session_id, role, content_json, metadata_json) values (?,?,?,?)');
    // 게이트웨이가 주입한 텔레그램 발화
    ins.run('telegram', 'user', userText('멈춰'), JSON.stringify({ userVisible: true, agentVisible: false }));
    ins.run('telegram', 'assistant', JSON.stringify([{ type: 'text', text: '확인 중' }]), JSON.stringify({ userVisible: true, agentVisible: true }));
    // 사용자가 터미널에서 직접 친 발화: agentVisible=true → 더 최근이지만 텔레그램 세션이 아니다
    ins.run('terminal', 'user', userText('tmux attach-session -t deepseek-goose'), JSON.stringify({ userVisible: true, agentVisible: true }));
    ins.run('terminal', 'assistant', JSON.stringify([{ type: 'text', text: 'no server running' }]), JSON.stringify({ userVisible: true, agentVisible: true }));

    const resolved = resolveActiveSession(db, {});
    assert.equal(resolved.sessionId, 'telegram');
    assert.equal(resolved.reason, 'GATEWAY_SESSION');
    assert.equal(resolved.gatewaySessionId, 'telegram');
  } finally {
    db.close(); rmSync(dir, { recursive: true, force: true });
  }
});

test('게이트웨이 발화가 없으면 기존 규칙(최신 사람 발화)을 그대로 쓴다', () => {
  const { db, dir } = makeDb();
  try {
    db.prepare('insert into sessions (id,name,created_at,updated_at) values (?,?,?,?)').run('a', 'a', '2026-12-06', '2026-12-06 01:00:00');
    db.prepare('insert into sessions (id,name,created_at,updated_at) values (?,?,?,?)').run('b', 'b', '2026-12-06', '2026-12-06 02:00:00');
    const ins = db.prepare('insert into messages (session_id, role, content_json, metadata_json) values (?,?,?,?)');
    ins.run('a', 'user', userText('먼저'), JSON.stringify({ userVisible: true, agentVisible: true }));
    ins.run('b', 'user', userText('나중'), JSON.stringify({ userVisible: true, agentVisible: true }));
    const resolved = resolveActiveSession(db, {});
    assert.equal(resolved.sessionId, 'b');
    assert.equal(resolved.reason, 'LATEST_HUMAN_MESSAGE');
    assert.equal(resolved.gatewaySessionId, null);
  } finally {
    db.close(); rmSync(dir, { recursive: true, force: true });
  }
});

test('게이트웨이 주입 발화가 agentVisible:true 로 기록되어도 사람 발화로 인식한다(실측 회귀)', () => {
  const { db, dir } = makeDb();
  try {
    db.prepare('insert into sessions (id,name,session_type,working_dir,created_at,updated_at) values (?,?,?,?,?,?)')
      .run('gw', 'gw', 'gateway', '/root/.config/goose/gateway/telegram/6174128992', '2026-12-06', '2026-12-06 04:43:00');
    const ins = db.prepare('insert into messages (session_id, role, content_json, metadata_json) values (?,?,?,?)');
    // 실제 게이트웨이가 주입한 행의 metadata (2026-12-06 04:43:15 실측)
    ins.run('gw', 'user', userText('기존작업 이어서해'), JSON.stringify({ userVisible: true, agentVisible: true }));
    const resolved = resolveActiveSession(db, {});
    assert.equal(resolved.sessionId, 'gw');
    assert.equal(resolved.reason, 'GATEWAY_SESSION');
    assert.equal(resolved.lastUserMessageId, 1);
  } finally {
    db.close(); rmSync(dir, { recursive: true, force: true });
  }
});

test('turnContext 행은 "사람이 한 말"로 세지 않는다(가장 최근 행이어도)', () => {
  const { db, dir } = makeDb();
  try {
    db.prepare('insert into sessions (id,name,session_type,working_dir,created_at,updated_at) values (?,?,?,?,?,?)')
      .run('gw', 'gw', 'gateway', '/root/.config/goose/gateway/telegram/6174128992', '2026-12-06', '2026-12-06 04:43:00');
    const ins = db.prepare('insert into messages (session_id, role, content_json, metadata_json) values (?,?,?,?)');
    ins.run('gw', 'user', userText('진짜 명령'), JSON.stringify({ userVisible: true, agentVisible: true }));
    ins.run('gw', 'user', userText('<turn-context>\n<current-time>…'), JSON.stringify({ userVisible: false, agentVisible: true, turnContext: true }));
    const resolved = resolveActiveSession(db, {});
    assert.equal(resolved.lastUserMessageId, 1, 'turnContext 를 사람 발화로 세면 커서가 앞으로 튄다');
  } finally {
    db.close(); rmSync(dir, { recursive: true, force: true });
  }
});
