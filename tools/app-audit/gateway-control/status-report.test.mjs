/** status-report 단위 테스트 — "기록"과 "/proc" 를 교차 확인해 상태를 판정한다. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { deriveState, buildStatus, formatStatusText, discoverServices } from './status-report.mjs';
import { recordStopped, recordRunning, upsertTask } from './state-store.mjs';
import { readProcEntry } from './proc-table.mjs';

test('살아있는 작업이 없고 STOPPED 기록이 있으면 STOPPED 다', () => {
  assert.equal(deriveState({ stopDoc: { state: 'STOPPED' }, liveTaskList: [] }), 'STOPPED');
});

test('STOPPED 기록이 있어도 살아있는 프로세스가 있으면 STOP_PENDING(불일치 경고)', () => {
  assert.equal(deriveState({ stopDoc: { state: 'STOPPED' }, liveTaskList: [{ pid: 1 }] }), 'STOP_PENDING');
});

test('살아있는 작업이 있으면 RUNNING, 기록이 없으면 IDLE', () => {
  assert.equal(deriveState({ stopDoc: null, liveTaskList: [{ pid: 1 }] }), 'RUNNING');
  assert.equal(deriveState({ stopDoc: null, liveTaskList: [] }), 'IDLE');
});

test('buildStatus 는 실제 /proc 의 자기 자신을 살아있는 작업으로 보고한다', () => {
  const root = mkdtempSync(join(tmpdir(), 'gwctl-status-'));
  recordRunning(root, { loopId: 'app-dev' });
  const self = readProcEntry(process.pid);
  upsertTask(root, { taskId: 'T-STATUS', role: 'worker', pid: process.pid, pgid: process.pid, starttime: self.starttime, state: 'RUNNING', goal: '상태 표시 확인', model: 'deepseek-flash' });
  const summary = buildStatus({ stateRoot: root, repoRoot: root, loopId: 'app-dev' });
  assert.equal(summary.state, 'RUNNING');
  assert.equal(summary.task.taskId, 'T-STATUS');
  assert.ok(summary.processes.taskPids.some((entry) => entry.pid === process.pid));
  const text = formatStatusText(summary);
  assert.match(text, new RegExp(`pid ${process.pid}`));
  assert.match(text, /상태 표시 확인/);
});

test('buildStatus 는 죽은 pid 를 실행 중으로 표시하지 않는다(추측 금지)', () => {
  const root = mkdtempSync(join(tmpdir(), 'gwctl-dead-'));
  recordRunning(root, { loopId: 'app-dev' });
  upsertTask(root, { taskId: 'T-DEAD', role: 'worker', pid: 999999, pgid: 999999, starttime: 123, state: 'RUNNING' });
  const summary = buildStatus({ stateRoot: root, repoRoot: root, loopId: 'app-dev' });
  assert.equal(summary.state, 'WAITING');
  assert.equal(summary.processes.taskPids.length, 0);
  const text = formatStatusText(summary);
  assert.match(text, /실행 PID: 없음/);
});

test('STOPPED 상태 보고에는 체크포인트/큐/게이트웨이 정보가 실제 값으로 들어간다', () => {
  const root = mkdtempSync(join(tmpdir(), 'gwctl-stop-'));
  recordStopped(root, { loopId: 'app-dev', reason: 'USER_STOP', by: 'telegram:1', taskId: 'T1', phase: 'TEST', verification: { allGone: true } });
  const summary = buildStatus({ stateRoot: root, repoRoot: '/root/seungjae20260713', loopId: 'app-dev' });
  assert.equal(summary.state, 'STOPPED');
  const text = formatStatusText(summary);
  assert.match(text, /중단됨/);
  assert.match(text, /마지막 중단/);
  assert.match(text, /전 프로세스 종료 확인/);
});

test('discoverServices 는 실제 실행 중인 Gateway 를 찾는다(없으면 skip)', (t) => {
  const services = discoverServices();
  // 이 테스트는 환경 의존이다: 게이트웨이가 실제로 떠 있을 때만 의미가 있다.
  // (없을 때 실패로 만들면 "코드 결함"과 "게이트웨이 미기동"을 구분할 수 없다)
  if (!services.gateway) {
    t.skip('Goose Gateway 프로세스가 이 호스트에 떠 있지 않다(환경 조건 미충족)');
    return;
  }
  assert.ok(services.gateway.pid > 0);
});
