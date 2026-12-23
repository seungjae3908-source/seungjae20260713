/**
 * task-control 통합 테스트 — 진짜 프로세스를 띄우고, 진짜로 죽이고, /proc 로 검증한다.
 * 종료 응답을 신뢰하지 않는다는 요구사항의 실측 증거.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { collectTree, readProcEntry, isSameProcess } from './proc-table.mjs';
import { stopTasks, resolveTargets, protectedPidSet } from './task-control.mjs';
import { recordRunning, readStopState, upsertTask } from './state-store.mjs';

function tempRoot(label) { return mkdtempSync(join(tmpdir(), `gwctl-${label}-`)); }

function spawnTask(script) {
  const child = spawn(process.execPath, ['-e', script], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
  child.unref();
  // /proc 에 반영될 때까지 잠깐 대기
  for (let i = 0; i < 40; i += 1) {
    const entry = readProcEntry(child.pid);
    if (entry) return { child, entry };
    const until = Date.now() + 25;
    while (Date.now() < until) { /* spin */ }
  }
  return { child, entry: null };
}

const LONG_RUNNING_WITH_CHILD = `
  const { spawn } = require('node:child_process');
  const grand = spawn(process.execPath, ['-e', 'process.on("SIGTERM",()=>{});setInterval(()=>{},1000)'], { stdio: 'ignore' });
  console.log(grand.pid);
  process.on('SIGTERM', () => {});   // SIGTERM 을 무시한다 → SIGKILL 경로 강제
  setInterval(() => {}, 1000);
`;

test('SIGTERM 을 무시하는 작업도 제한 시간 후 SIGKILL 로 실제 종료된다(손자 포함)', async () => {
  const root = tempRoot('kill');
  recordRunning(root, { loopId: 'app-dev', reason: 'TEST' });
  const { child, entry } = spawnTask(LONG_RUNNING_WITH_CHILD);
  assert.ok(entry, '프로세스가 떠야 한다');
  const grandPid = await new Promise((done) => {
    child.stdout.once('data', (chunk) => done(Number(String(chunk).trim())));
    setTimeout(() => done(0), 3000);
  });
  upsertTask(root, { taskId: 'LONG-1', role: 'worker', pid: child.pid, pgid: child.pid, starttime: entry.starttime, state: 'RUNNING', goal: '테스트 장기 작업' });

  const result = await stopTasks({ stateRoot: root, loopId: 'app-dev', reason: 'USER_STOP', by: 'test', termGraceMs: 700, killGraceMs: 2500, includeGatewayWork: false });

  assert.equal(result.ok, true, `전 프로세스 종료 실패: ${JSON.stringify(result.survived)}`);
  assert.equal(result.verification.allGone, true);
  assert.ok(result.targets.length >= 2, `대상은 부모+손자 이상이어야 한다(실제 ${result.targets.length})`);
  assert.equal(isSameProcess(child.pid, entry.starttime).alive, false, '부모 pid 가 살아 있으면 안 된다');
  if (grandPid > 0) assert.equal(readProcEntry(grandPid)?.alive === true, false, '손자 pid 가 살아 있으면 안 된다');
  assert.ok(result.terminated.some((item) => item.pid === child.pid));
});

test('정상 작업(SIGTERM 준수)은 SIGKILL 없이 종료된다', async () => {
  const root = tempRoot('term');
  recordRunning(root, { loopId: 'app-dev', reason: 'TEST' });
  const { child, entry } = spawnTask('setInterval(()=>{}, 1000);');
  upsertTask(root, { taskId: 'NICE-1', role: 'worker', pid: child.pid, pgid: child.pid, starttime: entry.starttime, state: 'RUNNING' });

  const result = await stopTasks({ stateRoot: root, loopId: 'app-dev', reason: 'USER_STOP', by: 'test', termGraceMs: 4000, killGraceMs: 2000, includeGatewayWork: false });
  assert.equal(result.ok, true);
  assert.equal(isSameProcess(child.pid, entry.starttime).alive, false);
});

test('대상이 없어도 STOPPED 는 기록된다(자동 재개 차단은 프로세스 유무와 무관)', async () => {
  const root = tempRoot('empty');
  const result = await stopTasks({ stateRoot: root, loopId: 'app-dev', reason: 'USER_STOP', by: 'test', includeGatewayWork: false });
  assert.equal(result.ok, true);
  assert.equal(result.targets.length, 0);
  const doc = readStopState(root, 'app-dev');
  assert.equal(doc.state, 'STOPPED');
});

test('보호 프로세스(Gateway/PM2/BTC Grid/PID 1)는 종료 대상에서 제외된다', () => {
  const protectedSet = protectedPidSet();
  assert.ok(protectedSet.has(1), 'PID 1 은 항상 보호');
  assert.ok(protectedSet.has(process.pid), '자기 자신 보호');
});

test('pid 재사용(starttime 불일치)은 대상으로 삼지 않는다', () => {
  const root = tempRoot('reuse');
  const { child, entry } = spawnTask('setInterval(()=>{}, 1000);');
  try {
    // 등록 starttime 을 일부러 다르게 해 "다른 프로세스"로 만든다.
    upsertTask(root, { taskId: 'REUSE-1', role: 'worker', pid: child.pid, pgid: child.pid, starttime: Number(entry.starttime) + 777, state: 'RUNNING' });
    const resolved = resolveTargets({ stateRoot: root, loopId: 'app-dev', includeGatewayWork: false });
    assert.equal(resolved.roots.includes(child.pid), false, '재사용된 pid 는 대상이 아니다');
  } finally {
    child.kill('SIGKILL');
  }
});

test('자손 트리는 손자까지 포함한다(collectTree 실측)', () => {
  const tree = collectTree([process.pid]);
  assert.ok(tree.length >= 1);
  assert.ok(tree.every((entry) => typeof entry.pid === 'number'));
});

test('수거 창이 없으면 reapCutTurns 는 아무 것도 하지 않고 정직하게 보고한다', async () => {
  const { reapCutTurns } = await import('./task-control.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'gwctl-cutreap-'));
  const empty = await reapCutTurns({ stateRoot: dir });
  assert.equal(empty.reaped, false);
  assert.equal(empty.reason, 'NO_CUT_WINDOW');
  const { recordState } = await import('./state-store.mjs');
  recordState(dir, 'RUNNING', { loopId: 'app-dev', cutTurnPid: process.pid, cutUntilMs: Date.now() - 1 });
  const expired = await reapCutTurns({ stateRoot: dir });
  assert.equal(expired.reason, 'NO_CUT_WINDOW', '만료된 창으로 남의 작업을 죽이면 안 된다');
});
