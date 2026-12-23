/**
 * own-gateway-e2e.test.mjs — 자체 수신기 격리 E2E(가짜 텔레그램 서버 + 실제 controller 서브프로세스).
 *
 * 실제 `controller.mjs own --once` 를 띄워 다음을 증명한다:
 *   1) getUpdates 로 받은 메시지가 라우팅된다(/status → 즉시 상태 응답, 에이전트 턴 없음)
 *   2) 답변이 올바른 chat 으로 발송된다
 *   3) 처리한 update 이후로 offset 이 전진해 재처리되지 않는다
 *   4) 허용목록 밖 발신자는 무시된다
 *
 * 실제 텔레그램/운영 상태 경로는 건드리지 않는다(임시 state root·임시 DB·가짜 API).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

const HERE = dirname(fileURLToPath(import.meta.url));
const CONTROLLER = resolve(HERE, 'controller.mjs');
const USER = '6174128992';

function startFakeTelegram({ updates }) {
  const sends = [];
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      const method = String(request.url ?? '').split('/').pop();
      const payload = body ? JSON.parse(body) : {};
      let result = true;
      if (method === 'getUpdates') result = updates;
      if (method === 'sendMessage') { sends.push(payload); result = { message_id: 5000 + sends.length }; }
      if (method === 'editMessageText') { sends.push({ edit: true, ...payload }); result = true; }
      if (method === 'getMe') result = { id: 9095017509, username: 'fake_bot' };
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ ok: true, result }));
    });
  });
  return new Promise((done) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      done({ server, port, sends, url: `http://127.0.0.1:${port}` });
    });
  });
}

function makeDb(path, sessionId) {
  const db = new DatabaseSync(path);
  db.exec(`create table if not exists messages (id integer primary key, message_id text, session_id text, role text, content_json text, metadata_json text, created_timestamp integer);
           create table if not exists sessions (id text primary key, name text, session_type text, working_dir text, created_at text, updated_at text);`);
  db.prepare('insert into sessions (id,name,session_type,working_dir,created_at,updated_at) values (?,?,?,?,?,?)').run(sessionId, 'test', 'gateway', '/root/.config/goose/gateway/telegram/6174128992', '2026-12-06', '2026-12-06 05:00:00');
  db.prepare('insert into messages (id,message_id,session_id,role,content_json,metadata_json,created_timestamp) values (?,?,?,?,?,?,?)')
    .run(1, '1', sessionId, 'user', JSON.stringify([{ type: 'text', text: '이전 질문' }]), JSON.stringify({ userVisible: true, agentVisible: true }), 1);
  db.close();
}

test('자체 수신기 E2E: /status 는 즉시 답하고, 허용목록 밖 발신자는 무시하며, offset 이 전진한다', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'own-gw-e2e-'));
  const fake = await startFakeTelegram({
    updates: [
      { update_id: 101, message: { message_id: 11, from: { id: Number(USER) }, chat: { id: Number(USER) }, text: '/status' } },
      { update_id: 102, message: { message_id: 12, from: { id: 999 }, chat: { id: -1004468062565 }, text: '/stop' } },
    ],
  });
  try {
    const dbPath = join(dir, 'sessions.db');
    makeDb(dbPath, 'TEST_SESSION');
    // 주의: spawnSync 로 띄우면 같은 프로세스의 가짜 텔레그램 서버가 응답할 수 없어 교착한다.
    //       반드시 비동기 spawn 으로 띄워 이벤트 루프가 살아 있게 한다.
    const result = await new Promise((done) => {
      const child = spawn(process.execPath, [
        CONTROLLER, 'own', '--once', '--state-root', dir, '--session-id', 'TEST_SESSION',
        '--sessions-db', dbPath, '--api-base', fake.url,
      ], { env: { ...process.env, PRODUCTION_STATE_ROOT: dir } });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
      child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
      const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } }, 120_000);
      child.on('exit', (status) => { clearTimeout(timer); done({ status, stdout, stderr }); });
      child.on('error', (error) => { clearTimeout(timer); done({ status: 1, stdout, stderr: String(error) }); });
    });

    assert.equal(result.status, 0, `own --once 실패: ${result.stderr}`);
    // pretty-print 된 JSON 이므로 첫 '{' 부터 파싱한다(경고 문구가 앞에 붙는다).
    const raw = result.stdout;
    const summary = JSON.parse(raw.slice(raw.indexOf('{')));
    assert.equal(summary.ok, true);
    assert.equal(summary.handled, 2);
    assert.equal(summary.offset, 103, '처리한 update + 1 로 전진해야 재처리하지 않는다');

    const replies = fake.sends.filter((entry) => !entry.edit);
    assert.ok(replies.length >= 1, '/status 응답이 발송되어야 한다');
    assert.equal(String(replies[0].chat_id), USER);
    assert.match(String(replies[0].text), /상태|STATUS|실행|중단/u);
    assert.equal(fake.sends.filter((entry) => String(entry.chat_id) === '-1004468062565').length, 0, '허용목록 밖 발신자에게는 아무것도 보내지 않는다');

    const offsetFile = join(dir, 'ai-dev-loop', 'control', 'own-gateway-offset.json');
    assert.ok(existsSync(offsetFile), 'offset 파일이 영속되어야 한다');
    assert.equal(JSON.parse(readFileSync(offsetFile, 'utf8')).offset, 103);
    const ownState = JSON.parse(readFileSync(join(dir, 'ai-dev-loop', 'control', 'own-gateway.json'), 'utf8'));
    assert.equal(ownState.sessionId, 'TEST_SESSION');
  } finally {
    fake.server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
