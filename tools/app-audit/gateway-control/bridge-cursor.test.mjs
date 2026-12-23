/**
 * bridge-cursor.test.mjs — "텔레그램 메시지를 건너뛰던" P0 결함의 회귀 테스트.
 *
 * 실제 사고(2026-12-06):
 *   bridge 는 cursor 를 전역 max(id) 하나로 저장했고, messages 는 활성 세션 하나만 읽었다.
 *   다른 세션(대부분 toolResponse)의 행이 커서를 밀어올려서, 사용자가 보낸 /new·/stop·질문이
 *   "이미 지나간 id"가 되어 영원히 처리되지 않았다. 사용자 증상: "말을 걸어도 답이 없다".
 *
 * 이 테스트는 두 층을 검증한다.
 *   1) bridge-cursor 의 순수 규칙(세션별 커서, lastHandledId 는 새 세션 시작점일 뿐)
 *   2) 실제 controller.mjs bridge 프로세스를 임시 DB·임시 stateRoot 로 실행해
 *      "다른 세션의 대량 행이 있어도 진짜 메시지가 처리된다"를 end-to-end 로 증명
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import {
  BRIDGE_CURSOR_CONTRACT, emptyCursorDoc, migrateLegacyCursor, normalizeCursorDoc,
  sessionCursor, advanceSession, markHandled, bootstrapCursor, describeCursor,
} from './bridge-cursor.mjs';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const CONTROLLER = resolve(HERE, 'controller.mjs');

/* ── 순수 규칙 ─────────────────────────────────────────────────────────── */

test('레거시 {offset:N} 은 lastHandledId 로 승계되고 세션 맵은 비어 있다(과거 재실행 금지)', () => {
  const doc = migrateLegacyCursor({ offset: 22520 });
  assert.equal(doc.contract, BRIDGE_CURSOR_CONTRACT);
  assert.equal(doc.lastHandledId, 22520);
  assert.deepEqual(doc.sessions, {});
  assert.equal(doc.migratedFrom, 'legacy-offset');
});

test('한 번 본 세션은 자기 커서만 쓴다 — 다른 세션/전역 값이 끌어올리지 못한다', () => {
  const doc = emptyCursorDoc();
  doc.lastHandledId = 900;              // 다른 세션이 처리한 최대 id (시간 워터마크)
  advanceSession(doc, 'S_GW', 700);     // 이 세션은 700 까지 처리
  assert.equal(sessionCursor(doc, 'S_GW'), 700, '전역 900 이 이 세션의 700 을 덮으면 메시지를 건너뛴다');

  advanceSession(doc, 'S_OTHER', 1200); // 다른 세션은 더 큰 id 까지 처리
  assert.equal(sessionCursor(doc, 'S_GW'), 700, '다른 세션의 전진은 이 세션 커서를 바꾸지 않는다');
  assert.equal(sessionCursor(doc, 'S_OTHER'), 1200);
});

test('처음 보는 세션은 lastHandledId 에서 시작한다(밀린 과거 명령 재실행 금지)', () => {
  const doc = emptyCursorDoc();
  doc.lastHandledId = 500;
  assert.equal(sessionCursor(doc, 'NEW_SESSION'), 500);
});

test('markHandled 는 워터마크와 세션 커서를 함께 갱신하고, advanceSession 은 세션만 갱신한다', () => {
  const doc = emptyCursorDoc();
  markHandled(doc, 100, 'S1');
  assert.equal(doc.lastHandledId, 100);
  assert.equal(doc.sessions.S1, 100);
  advanceSession(doc, 'S1', 120);
  assert.equal(doc.sessions.S1, 120);
  assert.equal(doc.lastHandledId, 100, '스킵(검토)은 워터마크를 올리지 않는다');
});

test('손상/음수/비숫자 값은 안전하게 정규화된다(커서 0 점프 금지)', () => {
  const doc = normalizeCursorDoc({ lastHandledId: -5, sessions: { A: -1, B: 'x', C: 12.9, '': 3 } });
  assert.equal(doc.lastHandledId, 0);
  assert.deepEqual(doc.sessions, { C: 12 });
  const { lastHandledId, sessions } = describeCursor(doc);
  assert.equal(lastHandledId, 0);
  assert.equal(sessions, 1);
});

test('bootstrap 은 전역 max 까지만 올리고 내리지 않는다', () => {
  const doc = bootstrapCursor(emptyCursorDoc(), 1000);
  assert.equal(doc.lastHandledId, 1000);
  bootstrapCursor(doc, 10);
  assert.equal(doc.lastHandledId, 1000);
});

/* ── end-to-end: 실제 controller bridge 프로세스 ───────────────────────── */

function makeSessionsDb(path, { sessions, messages }) {
  const db = new DatabaseSync(path);
  db.exec(`
    create table sessions (
      id text primary key,
      name text not null default '',
      session_type text not null default 'user',
      working_dir text not null default '/root',
      created_at timestamp default current_timestamp,
      updated_at timestamp default current_timestamp
    );
    create table messages (
      id integer primary key autoincrement,
      message_id text,
      session_id text not null,
      role text not null,
      content_json text not null,
      created_timestamp integer not null,
      timestamp timestamp default current_timestamp,
      tokens integer,
      metadata_json text
    );
  `);
  const insSession = db.prepare('insert into sessions (id, name, session_type, working_dir, created_at, updated_at) values (?,?,?,?,?,?)');
  for (const s of sessions) insSession.run(s.id, s.name ?? s.id, s.session_type ?? 'user', s.working_dir ?? '/root', s.created_at ?? '2026-12-06 04:00:00', s.updated_at ?? '2026-12-06 04:00:00');
  const insMsg = db.prepare('insert into messages (id, message_id, session_id, role, content_json, created_timestamp, metadata_json) values (?,?,?,?,?,?,?)');
  for (const m of messages) insMsg.run(m.id, `m-${m.id}`, m.session_id, m.role ?? 'user', JSON.stringify(m.content ?? [{ type: 'text', text: m.text ?? '' }]), m.created_timestamp ?? 1_766_000_000, JSON.stringify(m.metadata ?? { userVisible: true, agentVisible: false }));
  db.close();
}

/** 텔레그램 사용자 발화(게이트웨이 주입) 행. */
function telegramRow(id, sessionId, text) {
  return { id, session_id: sessionId, role: 'user', text, metadata: { userVisible: true, agentVisible: false } };
}
/** 같은 세션에 쌓이는 도구 응답 행(사람 발화가 아니다). */
function toolResponseRow(id, sessionId) {
  return {
    id, session_id: sessionId, role: 'user',
    content: [{ type: 'toolResponse', toolResult: { ok: true } }],
    metadata: { userVisible: false, agentVisible: false },
  };
}

const GOOSE_ENV = '/root/.config/goose/telegram.env';
const hasGooseToken = existsSync(GOOSE_ENV) && /TELEGRAM_BOT_TOKEN=.+/u.test(readFileSync(GOOSE_ENV, 'utf8'));
const skipReason = hasGooseToken ? false : 'GOOSE 봇 토큰(telegram.env)이 없는 환경 — bridge 실행 불가';

function runBridge({ dbPath, stateRoot }) {
  const result = spawnSync(process.execPath, [CONTROLLER, '--state-root', stateRoot, '--sessions-db', dbPath, 'bridge', '--once', '--dry-run'], {
    cwd: stateRoot, encoding: 'utf8', timeout: 60_000,
  });
  const logPath = join(stateRoot, 'ai-dev-loop', 'control', 'commands.jsonl');
  const events = existsSync(logPath)
    ? readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean)
    : [];
  const cursorPath = join(stateRoot, 'ai-dev-loop', 'control', 'goose-bridge-cursor.json');
  const cursor = existsSync(cursorPath) ? JSON.parse(readFileSync(cursorPath, 'utf8')) : null;
  return { result, events, cursor };
}

function tempStateRoot(seedCursor = null, seedLegacyOffset = null) {
  const dir = mkdtempSync(join(tmpdir(), 'gwctl-bridge-cursor-'));
  const control = join(dir, 'ai-dev-loop', 'control');
  mkdirSync(control, { recursive: true });
  if (seedCursor !== null) writeFileSync(join(control, 'goose-bridge-cursor.json'), typeof seedCursor === 'string' ? seedCursor : JSON.stringify(seedCursor));
  if (seedLegacyOffset !== null) writeFileSync(join(control, 'goose-bridge-offset.json'), JSON.stringify({ offset: seedLegacyOffset }));
  return dir;
}

test('다른 세션의 toolResponse 대량 행이 있어도 실제 텔레그램 메시지는 처리된다', { skip: skipReason }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'gwctl-bridge-db-'));
  const dbPath = join(dir, 'sessions.db');
  const messages = [telegramRow(10, 'S_GW', '/help')];
  for (let id = 11; id <= 510; id += 1) messages.push(toolResponseRow(id, 'S_OTHER'));
  messages.push(telegramRow(520, 'S_GW', '/help'));
  makeSessionsDb(dbPath, {
    sessions: [
      { id: 'S_GW', updated_at: '2026-12-06 04:20:00' },
      { id: 'S_OTHER', updated_at: '2026-12-06 04:30:00' },
    ],
    messages,
  });
  // 이미 돌고 있던 브리지를 가정한다: 게이트웨이 세션은 5까지 처리한 상태.
  // (커서가 전혀 없으면 bootstrap 이 전역 max 로 시작하는 것이 정상 동작이므로 여기서는 제외)
  const stateRoot = tempStateRoot({ contract: 'goose-gateway-bridge-cursor/v2', version: 2, lastHandledId: 5, sessions: { S_GW: 5 } });
  const { result, events, cursor } = runBridge({ dbPath, stateRoot });

  assert.equal(result.status, 0, result.stderr || result.stdout);
  const handled = events.filter((entry) => entry.event === 'BRIDGE_HANDLED').map((entry) => entry.messageRowId);
  assert.deepEqual(handled, [10, 520], '다른 세션 행이 커서를 밀어올려 메시지를 건너뛰면 안 된다');
  assert.equal(cursor.sessions.S_GW, 520);
  assert.equal(cursor.sessions.S_OTHER, undefined, '읽지 않은 다른 세션의 커서를 만들지 않는다');
});

test('이 세션의 기존 커서가 전역 워터마크보다 우선한다(건너뛰기 회귀 방지)', { skip: skipReason }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'gwctl-bridge-db-'));
  const dbPath = join(dir, 'sessions.db');
  makeSessionsDb(dbPath, {
    sessions: [{ id: 'S_GW', updated_at: '2026-12-06 04:20:00' }],
    messages: [telegramRow(8, 'S_GW', '/help'), telegramRow(10, 'S_GW', '/help')],
  });
  const stateRoot = tempStateRoot({ contract: 'goose-gateway-bridge-cursor/v2', version: 2, lastHandledId: 999, sessions: { S_GW: 5 } });
  const { result, events, cursor } = runBridge({ dbPath, stateRoot });

  assert.equal(result.status, 0, result.stderr || result.stdout);
  const handled = events.filter((entry) => entry.event === 'BRIDGE_HANDLED').map((entry) => entry.messageRowId);
  assert.deepEqual(handled, [8, 10], 'S_GW 는 5 이후를 모두 읽어야 한다(전역 999 무시)');
  assert.equal(cursor.sessions.S_GW, 10);
});

test('커서 파일이 깨져도 .bak 사본으로 복구해 과거를 재실행하지 않는다', { skip: skipReason }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'gwctl-bridge-db-'));
  const dbPath = join(dir, 'sessions.db');
  makeSessionsDb(dbPath, {
    sessions: [{ id: 'S_GW', updated_at: '2026-12-06 04:20:00' }],
    messages: [telegramRow(10, 'S_GW', '/help'), telegramRow(30, 'S_GW', '/help')],
  });
  const stateRoot = tempStateRoot('{"contract": "goose-gateway-bridge-cursor/v2", "sessions": {');
  const control = join(stateRoot, 'ai-dev-loop', 'control');
  writeFileSync(join(control, 'goose-bridge-cursor.json.bak'), JSON.stringify({ contract: 'goose-gateway-bridge-cursor/v2', version: 2, lastHandledId: 20, sessions: { S_GW: 20 } }));
  const { result, events } = runBridge({ dbPath, stateRoot });

  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.ok(events.some((entry) => entry.event === 'BRIDGE_CURSOR_READY' && entry.source === 'bak'), '복구 출처를 로그로 남겨야 한다');
  const handled = events.filter((entry) => entry.event === 'BRIDGE_HANDLED').map((entry) => entry.messageRowId);
  assert.deepEqual(handled, [30], '10 은 이미 처리한 과거 행이므로 재실행하지 않는다');
});

test('커서 파일이 전혀 없으면 전역 max 로 bootstrap 하고 과거 명령을 재실행하지 않는다', { skip: skipReason }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'gwctl-bridge-db-'));
  const dbPath = join(dir, 'sessions.db');
  makeSessionsDb(dbPath, {
    sessions: [{ id: 'S_GW', updated_at: '2026-12-06 04:20:00' }],
    messages: [telegramRow(10, 'S_GW', '/help'), { ...toolResponseRow(500, 'S_OTHER') }],
  });
  const stateRoot = tempStateRoot();
  const { result, events, cursor } = runBridge({ dbPath, stateRoot });

  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.ok(events.some((entry) => entry.event === 'BRIDGE_CURSOR_READY' && entry.source === 'bootstrap'));
  const handled = events.filter((entry) => entry.event === 'BRIDGE_HANDLED');
  assert.equal(handled.length, 0, 'bootstrap 은 과거 메시지를 다시 실행하지 않는다');
  assert.equal(cursor.lastHandledId, 500);
});
