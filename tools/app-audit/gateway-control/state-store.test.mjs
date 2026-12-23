/** state-store 단위 테스트 — STOPPED 영속성(재시작/재부팅 복원의 근거). */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, statSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  recordStopped, recordRunning, readStopState, isStopped, stopStatePath,
  upsertTask, readRegistry, patchTask, removeTask,
  acquireControlLock, releaseControlLock, appendCommandLog, readJson, recordState,
} from './state-store.mjs';

function tempRoot(label) {
  return mkdtempSync(join(tmpdir(), `gwctl-${label}-`));
}

test('STOPPED 는 디스크에 남아 "재시작" 후에도 유지된다', () => {
  const root = tempRoot('stop');
  recordStopped(root, { loopId: 'app-dev', reason: 'USER_STOP', by: 'telegram:1', taskId: 'T1', phase: 'TEST' });
  // 새 프로세스가 읽는 상황을 모사: 모듈을 다시 import 하지 않아도 파일에서 읽는다.
  const doc = readStopState(root, 'app-dev');
  assert.equal(doc.state, 'STOPPED');
  assert.equal(doc.taskId, 'T1');
  assert.equal(doc.phase, 'TEST');
  assert.equal(doc.stopSeq, 1);
  assert.equal(isStopped(root, 'app-dev').stopped, true);
});

test('stopSeq 는 중단할 때마다 증가하고 /resume 후 RUNNING 으로 바뀐다', () => {
  const root = tempRoot('seq');
  recordStopped(root, { loopId: 'app-dev', reason: 'USER_STOP' });
  recordStopped(root, { loopId: 'app-dev', reason: 'USER_STOP' });
  assert.equal(readStopState(root, 'app-dev').stopSeq, 2);
  recordRunning(root, { loopId: 'app-dev', reason: 'RESUME' });
  assert.equal(readStopState(root, 'app-dev').state, 'RUNNING');
  assert.equal(isStopped(root, 'app-dev').stopped, false);
});

test('상태 파일은 0600, 디렉터리는 0700 이다', () => {
  const root = tempRoot('perm');
  recordStopped(root, { loopId: 'app-dev' });
  const file = stopStatePath(root);
  assert.ok(existsSync(file));
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(statSync(join(root, 'ai-dev-loop', 'control')).mode & 0o777, 0o700);
});

test('손상된 상태 파일은 null 로 읽혀 fail-safe(없음)로 취급된다', () => {
  const root = tempRoot('corrupt');
  const file = stopStatePath(root);
  mkdirSync(join(root, 'ai-dev-loop', 'control'), { recursive: true });
  writeFileSync(file, '{not json');
  assert.equal(readStopState(root, 'app-dev'), null);
});

test('registry 는 taskId+role 로 upsert 되고 patch/remove 된다', () => {
  const root = tempRoot('reg');
  upsertTask(root, { taskId: 'T1', role: 'worker', pid: 111, pgid: 111, starttime: 5, state: 'RUNNING' });
  upsertTask(root, { taskId: 'T1', role: 'worker', pid: 222, pgid: 222, starttime: 6, state: 'RUNNING' });
  const doc = readRegistry(root);
  assert.equal(doc.tasks.length, 1, '같은 작업은 중복 추가되지 않는다');
  assert.equal(doc.tasks[0].pid, 222);
  patchTask(root, { taskId: 'T1', role: 'worker', patch: { state: 'STOPPED' } });
  assert.equal(readRegistry(root).tasks[0].state, 'STOPPED');
  removeTask(root, { taskId: 'T1', role: 'worker' });
  assert.equal(readRegistry(root).tasks.length, 0);
});

test('control lock 은 중복 실행을 막고 해제 후 재획득된다', () => {
  const root = tempRoot('lock');
  const first = acquireControlLock(root, { owner: 'a' });
  assert.equal(first.acquired, true);
  const second = acquireControlLock(root, { owner: 'b' });
  assert.equal(second.acquired, false);
  assert.equal(second.reason, 'CONTROL_LOCK_HELD');
  releaseControlLock(root, { owner: 'a' });
  assert.equal(acquireControlLock(root, { owner: 'b' }).acquired, true);
});

test('명령 감사 로그는 jsonl 로 남는다', () => {
  const root = tempRoot('log');
  appendCommandLog(root, { event: 'COMMAND_STOP', ok: true });
  appendCommandLog(root, { event: 'COMMAND_RESUME', ok: true });
  const lines = readFileSync(join(root, 'ai-dev-loop', 'control', 'commands.jsonl'), 'utf8').trim().split('\n');
  assert.equal(lines.length, 2);
  assert.equal(JSON.parse(lines[0]).event, 'COMMAND_STOP');
});

test('중단/전환 기록은 세션과 턴 수거 창(cut window)을 잃지 않는다', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gwctl-cut-'));
  const doc = recordState(dir, 'STOPPED', {
    loopId: 'app-dev', reason: 'USER_STOP', sessionId: '20261206_1', sessionReason: 'GATEWAY_SESSION',
    cutTurnPid: 4242, cutUntilMs: Date.now() + 30_000,
  });
  assert.equal(doc.sessionId, '20261206_1');
  assert.equal(doc.cutTurnPid, 4242);
  const running = recordState(dir, 'RUNNING', { loopId: 'app-dev', reason: 'NEW_GOAL' });
  assert.equal(running.cutTurnPid, 4242, '전환 직후에도 수거 창이 유지되어야 한다');
});
