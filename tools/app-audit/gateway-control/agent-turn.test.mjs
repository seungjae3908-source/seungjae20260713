/**
 * agent-turn.test.mjs — 세션 턴 발견·중단 회귀 테스트.
 *
 * 실제 사고(2026-12-06): /stop 이 registry 의 detached 작업만 대상으로 삼아,
 * 대화 세션 턴 안에서 도는 작업(툴 실행)은 하나도 중단되지 않았다.
 * 그리고 자기 자신/조상 턴을 죽이면 제어 경로 자체가 사라지므로 반드시 제외해야 한다.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { discoverAgentTurns, interruptAgentTurn, turnWorkChildren, ancestorPidSet, AGENT_TURN_CONTRACT } from './agent-turn.mjs';

function fakeTable(rows) {
  return rows.map((row) => ({ alive: true, state: 'S', ppid: 1, pgid: row.pid, session: row.pid, starttime: 1, comm: 'x', cmdline: '', ...row }));
}

test('goose session / goose run 을 턴으로 발견하고 controller 는 제외한다', () => {
  const table = fakeTable([
    { pid: 100, comm: 'goose', cmdline: 'goose session' },
    { pid: 200, comm: 'goose', cmdline: '/root/.local/bin/goose run -r --session-id 1 -t x' },
    { pid: 300, comm: 'node', cmdline: 'node tools/app-audit/gateway-control/controller.mjs poll' },
  ]);
  const turns = discoverAgentTurns({ processes: table, selfPid: 999999 });
  assert.deepEqual(turns.map((turn) => turn.pid), [100, 200]);
  assert.equal(turns[0].kind, 'session');
  assert.equal(turns[1].kind, 'run');
});

test('MCP 런타임 자식은 작업 프로세스로 보지 않는다(죽이면 세션이 망가진다)', () => {
  const table = fakeTable([
    { pid: 100, comm: 'goose', cmdline: 'goose session' },
    { pid: 101, ppid: 100, comm: 'docker', cmdline: 'docker run -i --rm --read-only ghcr.io/github/github-mcp-server stdio' },
    { pid: 102, ppid: 100, comm: 'bash', cmdline: 'bash -c "npm test"' },
    { pid: 103, ppid: 102, comm: 'node', cmdline: 'node --test x.test.mjs' },
  ]);
  const kids = turnWorkChildren({ pid: 100 }, { processes: table });
  assert.deepEqual(kids.map((entry) => entry.pid).sort((a, b) => a - b), [102, 103]);
});

test('자기 자신/조상 턴은 발견·중단 대상에서 제외한다(제어 경로 보존)', () => {
  const own = ancestorPidSet();
  assert.equal(own.has(process.pid), true);
  assert.equal(own.has(process.ppid), true);
  // 조상 pid 를 "턴"으로 위장해도 걸러져야 한다(제어 평면이 세션 안에서 도는 경우).
  const table = fakeTable([
    { pid: process.ppid, comm: 'goose', cmdline: 'goose session' },
    { pid: 4242, comm: 'goose', cmdline: 'goose session' },
  ]);
  const turns = discoverAgentTurns({ processes: table });
  assert.deepEqual(turns.map((turn) => turn.pid), [4242]);
});

test('실제 자식 프로세스를 종료하고 생존을 검증한다', async () => {
  // "턴" 역할의 셸이 오래 도는 자식을 하나 띄운다.
  const turn = spawn('/bin/bash', ['-c', 'sleep 30 & echo $!; wait'], { stdio: ['ignore', 'pipe', 'ignore'] });
  const childPid = await new Promise((resolve) => {
    turn.stdout.once('data', (chunk) => resolve(Number(String(chunk).trim().split('\n')[0])));
  });
  assert.ok(Number.isInteger(childPid) && childPid > 0);

  const result = await interruptAgentTurn({
    turn: { pid: turn.pid, pgid: turn.pid, kind: 'session', starttime: null },
    termGraceMs: 300, killGraceMs: 200, monitorMs: 1_200, pollMs: 200,
  });
  assert.equal(result.contract, AGENT_TURN_CONTRACT);
  assert.equal(result.found, true);
  assert.ok(result.childrenKilled.some((entry) => entry.pid === childPid), '작업 자식이 종료 대상에 포함되어야 한다');
  assert.equal(result.idle, true, '확인 시간 후 작업 자식이 남아있지 않아야 한다');

  let alive = true;
  try { process.kill(childPid, 0); } catch { alive = false; }
  assert.equal(alive, false);
  try { turn.kill('SIGKILL'); } catch { /* 이미 종료 */ }
});

test('턴이 없으면 found=false 로 정직하게 보고한다', async () => {
  const result = await interruptAgentTurn({ turn: null, processes: [] });
  assert.equal(result.found, false);
  assert.equal(result.idle, true);
  assert.equal(result.childrenKilled.length, 0);
});

test('STOPPED 중 수거는 게이트웨이(텔레그램) 턴과 실제 작업에만 적용한다 — 사람이 쓰는 터미널 명령은 보존', async () => {
  const { reapAgentTurnChildren } = await import('./agent-turn.mjs');
  const table = fakeTable([
    { pid: 500, comm: 'goose', cmdline: 'goose session', cwd: '/root' },                                   // 사용자가 쓰는 SSH 세션
    { pid: 501, ppid: 500, comm: 'bash', cmdline: 'bash -c "node --test x.test.mjs"', cwd: '/root' },
    { pid: 600, comm: 'goose', cmdline: 'goose run -r --session-id 1 -t x', cwd: '/root/.config/goose/gateway/telegram/6174128992' },
    { pid: 601, ppid: 600, comm: 'node', cmdline: 'node tools/app-audit/ai-dev-loop-worker.mjs', cwd: '/root/seungjae20260713' },
  ]);
  const WORK = [/ai-dev-loop/u];
  const killed = [];
  const out = await reapAgentTurnChildren({
    processes: table,
    termGraceMs: 0,
    shouldReap: (turn, child) => {
      const gatewayTurn = /\/\.config\/goose\/gateway\//u.test(String(turn?.cwd ?? ''));
      return gatewayTurn || WORK.some((re) => re.test(String(child?.cmdline ?? '')));
    },
  });
  for (const entry of out) for (const child of entry.killed) killed.push(child.pid);
  assert.deepEqual(killed, [601], '게이트웨이 턴의 작업 자식만 수거한다(터미널 명령 501 은 보존)');
});
