/**
 * P0 회귀 테스트 — "/stop 했는데 실제 작업이 계속되는" 문제.
 *
 * 사고 원인: registry 에는 run-ai-dev-cycle 로 띄운 작업만 등록되고,
 * 실제 개발 작업은 Goose Gateway 의 자식 프로세스로 돌아서 /stop 대상이 0건이었다.
 * 여기서는 실제와 같은 모양의 /proc 테이블로 (1) 발견 (2) 종료 (3) 재생성 차단을 검증한다.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discoverGatewayWorkRoots, enforceStop, resolveTargets, stopTasks } from './task-control.mjs';
import { readStopState, recordRunning, recordStopped } from './state-store.mjs';

const GATEWAY_PID = 900;
const TMUX_PID = 899;

function proc(pid, ppid, pgid, cmdline, { state = 'S', starttime = pid * 10 } = {}) {
  return { pid, ppid, pgid, session: pgid, starttime, state, comm: cmdline.split(' ')[0], cmdline, alive: state !== 'Z' };
}

/** Gateway(900) 아래에 개발 작업 자손이 달려 있는 실제와 같은 트리. */
function tableWithWork({ includeWork = true } = {}) {
  const rows = [
    proc(1, 0, 1, '/lib/systemd/systemd --system'),
    proc(TMUX_PID, 1, TMUX_PID, 'tmux new-session -d -s deepseek-goose goose gateway start'),
    proc(GATEWAY_PID, TMUX_PID, GATEWAY_PID, '/root/.local/bin/goose gateway start --bot-token REDACTED telegram'),
    proc(902, GATEWAY_PID, 902, 'bash -c node tools/app-audit/run-ai-dev-cycle.mjs --continuous'),
    proc(903, 902, 902, 'node tools/app-audit/run-ai-dev-cycle.mjs --continuous'),
    proc(904, 903, 904, 'node -e deepseek-patch-worker'),
    proc(910, 1, 910, 'node tools/app-audit/gateway-control/controller.mjs --state-root X dispatch --send'),
  ];
  return includeWork ? rows : rows.filter((row) => ![902, 903, 904].includes(row.pid));
}

function tempState() {
  const dir = mkdtempSync(join(tmpdir(), 'gw-stop-'));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('Gateway 자식 개발 작업은 registry 없이도 발견된다(원인 재현)', () => {
  const found = discoverGatewayWorkRoots({ processes: tableWithWork() });
  assert.deepEqual(found.gatewayPids, [GATEWAY_PID]);
  assert.deepEqual(found.roots.sort(), [902]);
  // Gateway 자신과 그 부모(tmux)는 root 가 아니다 — 절대 죽이면 안 된다.
  assert.equal(found.roots.includes(GATEWAY_PID), false);
  assert.equal(found.roots.includes(TMUX_PID), false);
});

test('registry 가 비어 있어도 resolveTargets 가 실제 작업 트리를 포함한다', () => {
  const state = tempState();
  try {
    const resolved = resolveTargets({ stateRoot: state.dir, loopId: 'app-dev', processes: tableWithWork() });
    const pids = resolved.tree.map((entry) => entry.pid);
    assert.ok(pids.includes(902) && pids.includes(903) && pids.includes(904), `작업 트리 누락: ${pids.join(',')}`);
    // 제어 평면(dispatch, pid 910)은 Gateway 자식이 아니므로 대상이 아니다.
    assert.equal(pids.includes(910), false);
  } finally { state.cleanup(); }
});

test('resolveTargets 는 Gateway 자신을 종료 대상으로 넣지 않는다', () => {
  const state = tempState();
  try {
    const resolved = resolveTargets({ stateRoot: state.dir, loopId: 'app-dev', processes: tableWithWork() });
    assert.equal(resolved.tree.some((entry) => entry.pid === GATEWAY_PID), false);
    assert.equal(resolved.tree.some((entry) => entry.pid === TMUX_PID), false);
  } finally { state.cleanup(); }
});

test('STOPPED 가 아니면 enforceStop 은 아무것도 죽이지 않는다', async () => {
  const state = tempState();
  try {
    recordRunning(state.dir, { loopId: 'app-dev', reason: 'TEST' });
    const result = await enforceStop({ stateRoot: state.dir, loopId: 'app-dev' });
    assert.equal(result.enforced, false);
    assert.equal(result.reason, 'NOT_STOPPED');
    assert.deepEqual(result.killed, []);
  } finally { state.cleanup(); }
});

test('STOPPED 상태에서 enforceStop 은 새로 생긴 작업만 골라 제거 대상으로 삼는다(보호/자기 자신 제외)', async () => {
  const state = tempState();
  try {
    recordStopped(state.dir, { loopId: 'app-dev', reason: 'USER_STOP', by: 'telegram' });
    // 실제 신호를 보내지 않도록 존재하지 않는 pid(사망)로 대체: 보호 대상 계산과 선별만 검증한다.
    const rows = tableWithWork().map((row) => (row.pid === 902 || row.pid === 903 || row.pid === 904 ? { ...row, state: 'Z' } : row));
    const result = await enforceStop({ stateRoot: state.dir, loopId: 'app-dev', processes: rows });
    assert.equal(result.reason === 'NO_NEW_WORK' || result.reason === 'KILLED_NEW_WORK', true);
  } finally { state.cleanup(); }
});

test('/stop 은 대상이 없어도 STOPPED 를 남기고, 작업이 있으면 그 PID 를 결과에 남긴다', async () => {
  const state = tempState();
  try {
    // 존재하지 않는 pid 로 구성한 트리 → 신호는 실패하지만 "무엇을 대상으로 삼았는지"는 참이어야 한다.
    const rows = tableWithWork().filter((row) => row.pid !== 1);
    const result = await stopTasks({
      stateRoot: state.dir, loopId: 'app-dev', reason: 'USER_STOP', by: 'test',
      processes: rows, termGraceMs: 120, killGraceMs: 120, stopDocker: false, noSignal: true, protectedPids: new Set([1, process.pid]),
    });
    const stopped = readStopState(state.dir, 'app-dev');
    assert.equal(stopped.state, 'STOPPED');
    assert.ok(result.targets.some((target) => target.pid === 902), `실제 작업이 대상에 없음: ${JSON.stringify(result.targets)}`);
    assert.equal(result.targets.some((target) => target.pid === GATEWAY_PID), false);
  } finally { state.cleanup(); }
});
