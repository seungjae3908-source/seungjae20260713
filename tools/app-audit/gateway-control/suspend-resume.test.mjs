/**
 * suspend-resume.test.mjs — 요구 4(상태 모델·체크포인트 보존·중복 없는 재개).
 *
 * 실제 프로세스는 건드리지 않는다(fake /proc 테이블 + noSignal + fake spawn).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  CONTROL_STATES, HOLD_STATES, createStopState, isHeld, readStopState, recordRunning, recordState, recordStopped, upsertTask as upsertTaskStore,
} from './state-store.mjs';
import { stopTasks } from './task-control.mjs';
import { buildStatus, deriveState, formatStatusText } from './status-report.mjs';
import { createRuntime, collectWorkSnapshot } from './runtime.mjs';

const GATEWAY_PID = 900;
const WORK_PID = 902;
const CHILD_PID = 903;

function proc(pid, ppid, pgid, cmdline, { state = 'S', starttime = pid * 10, session = pgid } = {}) {
  return { pid, ppid, pgid, session, starttime, state, comm: String(cmdline).split(' ')[0], cmdline, alive: state !== 'Z' };
}

function fakeTable() {
  return [
    proc(1, 0, 1, '/sbin/init', { starttime: 1 }),
    proc(GATEWAY_PID, 1, GATEWAY_PID, '/root/.local/bin/goose gateway start --bot-token REDACTED telegram', { starttime: 5 }),
    proc(WORK_PID, GATEWAY_PID, WORK_PID, 'bash -c node tools/app-audit/run-ai-dev-cycle.mjs --continuous', { starttime: 600 }),
    proc(CHILD_PID, WORK_PID, WORK_PID, 'node --test tools/app-audit/lib/x.test.mjs', { starttime: 601 }),
  ];
}

function tempState() {
  const dir = mkdtempSync(join(tmpdir(), 'gwctl-suspend-'));
  mkdirSync(join(dir, 'ai-dev-loop'), { recursive: true });
  return dir;
}

test('상태 모델: RUNNING/SUSPENDING/SUSPENDED/STOPPED/RESUMING 을 모두 기록·복원한다', () => {
  for (const state of ['RUNNING', 'SUSPENDING', 'SUSPENDED', 'STOPPED', 'RESUMING']) {
    assert.ok(CONTROL_STATES.includes(state), `${state} 가 상태 모델에 없다`);
  }
  const dir = tempState();
  const doc = createStopState({ state: 'SUSPENDED', loopId: 'app-dev', taskId: 'T1', goal: 'g', work: { taskId: 'T1', doneSteps: ['a'] } });
  assert.equal(doc.state, 'SUSPENDED');
  assert.equal(doc.work.taskId, 'T1');
});

test('보류 기록은 goal/taskId/work 스냅샷을 잃지 않고, RUNNING 으로 덮어써도 이력이 남는다', () => {
  const dir = tempState();
  recordState(dir, 'SUSPENDING', { loopId: 'app-dev', reason: 'NEW_GOAL_SWITCH', taskId: 'T1', goal: 'AI 연구센터', work: { taskId: 'T1', pendingSteps: ['TEST'] } });
  const suspended = recordState(dir, 'SUSPENDED', { loopId: 'app-dev', work: { taskId: 'T1', doneSteps: ['PATCH'] } });
  assert.equal(suspended.state, 'SUSPENDED');
  assert.equal(suspended.goal, 'AI 연구센터');
  assert.equal(suspended.work.taskId, 'T1');
  const running = recordRunning(dir, { loopId: 'app-dev', reason: 'RESUME' });
  assert.equal(running.state, 'RUNNING');
  assert.equal(running.taskId, 'T1', '재개해도 작업 ID 는 유지된다');
  assert.deepEqual(isHeld(dir).held, false);
});

test('SUSPENDED 는 새 작업 시작을 막는 상태로 판정된다(자동 재개 금지)', () => {
  const dir = tempState();
  recordState(dir, 'SUSPENDED', { loopId: 'app-dev', reason: 'NEW_GOAL_SWITCH' });
  const held = isHeld(dir);
  assert.equal(held.held, true);
  assert.ok(HOLD_STATES.includes('SUSPENDED'));
  // STOPPED 도 막는다(기존 동작 유지).
  recordStopped(dir, { loopId: 'app-dev', reason: 'USER_STOP' });
  assert.equal(isHeld(dir).held, true);
  assert.equal(isHeld(dir).state, 'STOPPED');
});

test('stopTasks(finalState=SUSPENDED) 는 SUSPENDED 를 기록하고 work 스냅샷을 보존한다(실제 신호 없음)', async () => {
  const dir = tempState();
  const rows = fakeTable();
  const result = await stopTasks({
    stateRoot: dir, loopId: 'app-dev', reason: 'NEW_GOAL_SWITCH', by: 'test',
    processes: rows, noSignal: true, stopDocker: false, finalState: 'SUSPENDED',
    work: { taskId: 'T1', doneSteps: ['PATCH'], pendingSteps: ['TEST'], changedFiles: ['a.ts'] },
    protectedPids: new Set([1, process.pid]),
  });
  assert.equal(result.state, 'SUSPENDED');
  const doc = readStopState(dir, 'app-dev');
  assert.equal(doc.state, 'SUSPENDED');
  assert.equal(doc.work.taskId, 'T1');
  assert.deepEqual(doc.work.doneSteps, ['PATCH']);
  // Gateway 직계 자식(902)이 실제 추적 대상으로 계산되어야 한다(registry 없이도).
  assert.ok(result.targets.some((entry) => entry.pid === WORK_PID), 'Gateway 자식이 대상에 없으면 /stop 이 아무것도 못 죽인다');
  assert.ok(result.targets.some((entry) => entry.pid === CHILD_PID), '자손이 대상에 없으면 하위 작업이 살아남는다');
});

test('상태 라벨: SUSPENDED/RESUMING/SUSPENDING 이 실제 값으로 표시된다(가짜 "실행 중" 금지)', () => {
  assert.equal(deriveState({ stopDoc: { state: 'SUSPENDED' }, liveTaskList: [] }), 'SUSPENDED');
  assert.equal(deriveState({ stopDoc: { state: 'SUSPENDING' }, liveTaskList: [] }), 'SUSPENDED');
  assert.equal(deriveState({ stopDoc: { state: 'SUSPENDING' }, liveTaskList: [{ taskId: 'T' }] }), 'SUSPENDING');
  assert.equal(deriveState({ stopDoc: { state: 'RESUMING' }, liveTaskList: [{ taskId: 'T' }] }), 'RESUMING');
  assert.equal(deriveState({ stopDoc: { state: 'SUSPENDED' }, liveTaskList: [{ taskId: 'T' }] }), 'SUSPEND_PENDING');

  const dir = tempState();
  recordState(dir, 'SUSPENDED', {
    loopId: 'app-dev', reason: 'NEW_GOAL_SWITCH', taskId: 'T1', goal: 'AI 연구센터',
    work: { taskId: 'T1', goal: 'AI 연구센터', phase: 'TEST', doneSteps: ['PATCH'], pendingSteps: ['TEST'], changedFiles: ['src/a.ts'], testResults: ['checkpoint.status=RUNNING'] },
    preservedCheckpointPath: '/tmp/control/preserved/app-dev.checkpoint.suspend.1.json',
  });
  const summary = buildStatus({ stateRoot: dir, repoRoot: '/root/seungjae20260713', loopId: 'app-dev' });
  assert.equal(summary.state, 'SUSPENDED');
  const text = formatStatusText(summary);
  assert.match(text, /보류됨/);
  assert.match(text, /보존된 작업/);
  assert.match(text, /다음 작업: TEST/);
  assert.match(text, /수정 파일: 1건/);
  assert.match(text, /재개: \/resume/);
});

test('collectWorkSnapshot 은 완료/미완료 단계·수정 파일·테스트 결과·지시를 실제 기록에서 만든다', () => {
  const dir = tempState();
  const checkpoint = {
    taskId: 'P2-BACKTEST-TIMEOUT-UX', phase: 'TEST', phaseIndex: 2, status: 'RUNNING',
    completedTasks: [{ taskId: 'T-A' }, { taskId: 'T-B' }], isolatedFailures: [{ taskId: 'T-C' }], lastErrorCode: 'DEEPSEEK_TIMEOUT',
  };
  const snapshot = collectWorkSnapshot({
    repoRoot: '/root/seungjae20260713',
    summary: { task: { taskId: 'P2-BACKTEST-TIMEOUT-UX', goal: '타임아웃 UX', phase: 'TEST' }, processes: { taskPids: [{ pid: 123, comm: 'node' }] } },
    checkpoint,
    directives: [{ kind: 'priority', text: '차트 먼저', meta: { rank: 1 } }, { kind: 'note', text: '질문' }],
  });
  assert.equal(snapshot.taskId, 'P2-BACKTEST-TIMEOUT-UX');
  assert.deepEqual(snapshot.doneSteps, ['T-A', 'T-B']);
  assert.ok(snapshot.pendingSteps.some((line) => line.includes('TEST')));
  assert.ok(snapshot.testResults.includes('lastErrorCode=DEEPSEEK_TIMEOUT'));
  assert.ok(snapshot.testResults.includes('isolatedFailures=1'));
  assert.equal(snapshot.directives.length, 2);
  assert.equal(snapshot.priority, 1);
  assert.ok(Array.isArray(snapshot.changedFiles));
});

test('/resume 은 보류 시점 체크포인트를 복원하고 같은 작업을 중복 없이 재개한다(SUSPENDED → RESUMING → RUNNING)', async () => {
  const dir = tempState();
  const checkpointPath = resolve(dir, 'ai-dev-loop', 'app-dev.checkpoint.json');
  const preservedPath = resolve(dir, 'ai-dev-loop', 'control', 'preserved', 'app-dev.checkpoint.suspend.1.json');
  mkdirSync(resolve(dir, 'ai-dev-loop', 'control', 'preserved'), { recursive: true });
  writeFileSync(checkpointPath, JSON.stringify({ taskId: 'T1', phase: 'TEST', completedTasks: [{ taskId: 'T-A' }] }));
  writeFileSync(preservedPath, JSON.stringify({ taskId: 'T1', phase: 'PATCH', completedTasks: [{ taskId: 'T-A' }] }));

  recordState(dir, 'SUSPENDED', {
    loopId: 'app-dev', reason: 'NEW_GOAL_SWITCH', by: 'test', taskId: 'T1', goal: 'AI 연구센터', phase: 'PATCH',
    preservedCheckpointPath: preservedPath,
    work: { taskId: 'T1', doneSteps: ['T-A'], pendingSteps: ['PATCH'] },
  });

  let spawned = null;
  const runtime = createRuntime({
    stateRoot: dir,
    repoRoot: dir,
    loopId: 'app-dev',
    spawnImpl: (options) => {
      spawned = options;
      return { pid: 4242, pgid: 4242, starttime: 99, logPath: '/tmp/fake.log', task: { taskId: options.taskId } };
    },
  });

  const result = await runtime.resume({ by: 'test', transport: 'test' });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.reason, 'RESUME_STARTED');
  assert.equal(result.taskId, 'T1', '다른 작업 ID 로 재개하면 중복 작업이 된다');
  assert.equal(result.restoredFrom, preservedPath);
  // 보류 시점 체크포인트(PATCH)로 되돌아가야 한다 — 최신 파일(TEST)을 그대로 쓰면 안 된다.
  assert.equal(JSON.parse(readFileSync(checkpointPath, 'utf8')).phase, 'PATCH');
  assert.equal(spawned.args.includes('--resume'), true);
  assert.equal(spawned.args.includes('--no-replenish'), true);
  const doc = readStopState(dir, 'app-dev');
  assert.equal(doc.state, 'RUNNING');
  assert.equal(doc.taskId, 'T1');
});

test('재개 스폰 실패 시 RESUMING 에 갇히지 않고 원래 상태로 돌아간다', async () => {
  const dir = tempState();
  recordState(dir, 'SUSPENDED', { loopId: 'app-dev', reason: 'NEW_GOAL_SWITCH', taskId: 'T1' });
  const runtime = createRuntime({
    stateRoot: dir, repoRoot: dir, loopId: 'app-dev',
    spawnImpl: () => { throw Object.assign(new Error('boom'), { code: 'SPAWN_FAILED' }); },
  });
  const result = await runtime.resume({ by: 'test' });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'RESUME_SPAWN_FAILED');
  assert.equal(readStopState(dir, 'app-dev').state, 'SUSPENDED');
});

test('"이전 작업 이어서 해"(resumePrevious)는 최신 보존 체크포인트로 재개하고 중복 실행을 막는다', async () => {
  const dir = tempState();
  const checkpointPath = resolve(dir, 'ai-dev-loop', 'app-dev.checkpoint.json');
  const preservedDir = resolve(dir, 'ai-dev-loop', 'control', 'preserved');
  mkdirSync(preservedDir, { recursive: true });
  writeFileSync(checkpointPath, JSON.stringify({ taskId: 'T1', phase: 'TEST' }));
  const older = resolve(preservedDir, 'app-dev.checkpoint.switch.2026-01-01T00-00-00-000Z.json');
  const newer = resolve(preservedDir, 'app-dev.checkpoint.suspend.2026-06-01T00-00-00-000Z.json');
  writeFileSync(older, JSON.stringify({ taskId: 'T0', phase: 'PLAN' }));
  writeFileSync(newer, JSON.stringify({ taskId: 'T1', phase: 'PATCH', completedTasks: [{ taskId: 'T-A' }] }));
  recordRunning(dir, { loopId: 'app-dev', reason: 'NEW_GOAL', taskId: 'T1', work: { taskId: 'T1', doneSteps: ['T-A'] } });

  let spawned = null;
  const runtime = createRuntime({
    stateRoot: dir, repoRoot: dir, loopId: 'app-dev',
    // 호스트에 실제 세션 턴(SSH goose session)이 살아 있으면 "진행 중"으로 판정되어 재개가 거부된다.
    // 이 테스트는 격리 상태를 검증하므로 턴 발견을 비운다(운영 판정은 isolated e2e 가 검증).
    discoverTurns: () => [],
    spawnImpl: (options) => { spawned = options; return { pid: 5151, pgid: 5151, starttime: 1, logPath: '/tmp/x.log', task: {} }; },
  });
  const result = await runtime.resumePrevious({ by: 'test' });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.restoredFrom, newer, '가장 최근 보존본으로 복원해야 한다');
  assert.equal(JSON.parse(readFileSync(checkpointPath, 'utf8')).phase, 'PATCH');
  assert.equal(readStopState(dir, 'app-dev').state, 'RUNNING');
  assert.equal(spawned.args.includes('--resume'), true);

  // 진행 중 작업이 있으면 중복 재개하지 않는다.
  const stateRoot2 = tempState();
  recordState(stateRoot2, 'SUSPENDED', { loopId: 'app-dev', taskId: 'T1' });
  upsertTaskForTest(stateRoot2);
  const runtime2 = createRuntime({ stateRoot: stateRoot2, repoRoot: stateRoot2, loopId: 'app-dev', discoverTurns: () => [], spawnImpl: () => { throw new Error('must not spawn'); } });
  const dup = await runtime2.resumePrevious({ by: 'test' });
  assert.equal(dup.ok, false);
  assert.equal(dup.reason, 'DUPLICATE_RESUME');
});

function upsertTaskForTest(stateRoot) {
  upsertTaskStore(stateRoot, { pid: process.pid, starttime: null, taskId: 'LIVE-1', role: 'worker', loopId: 'app-dev', state: 'RUNNING' });
}

test('"이어서 해"는 그 세션이 지금도 활성(게이트웨이) 세션이면 위임하고, 중복 스폰하지 않는다', async () => {
  const dir = tempState();
  recordState(dir, 'STOPPED', {
    loopId: 'app-dev', reason: 'USER_STOP', by: 'test', taskId: 'T1', goal: 'AI 연구센터',
    sessionId: '20261206_1', sessionReason: 'GATEWAY_SESSION',
    work: { taskId: 'P2-LIVE-STREAM', phase: 'PLAN' },
  });
  // 중단 시점 세션이 지금도 활성 세션인 상황을 실제 sessions.db 형태로 만든다.
  const dbDir = mkdtempSync(join(tmpdir(), 'gwctl-resume-db-'));
  const dbPath = join(dbDir, 'sessions.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    create table sessions (id text primary key, name text, session_type text default 'gateway', working_dir text, created_at text, updated_at text);
    create table messages (id integer primary key autoincrement, session_id text, role text, content_json text, metadata_json text);
  `);
  db.prepare('insert into sessions (id,name,session_type,working_dir,created_at,updated_at) values (?,?,?,?,?,?)')
    .run('20261206_1', 'gw', 'gateway', '/root/.config/goose/gateway/telegram/6174128992', '2026-12-06', '2026-12-06 04:00:00');
  db.prepare('insert into messages (session_id, role, content_json, metadata_json) values (?,?,?,?)')
    .run('20261206_1', 'user', JSON.stringify([{ type: 'text', text: '이어서 해' }]), JSON.stringify({ userVisible: true, agentVisible: true }));
  db.close();
  let spawned = null;
  const runtime = createRuntime({
    stateRoot: dir, repoRoot: dir, loopId: 'app-dev', sessionsDbPath: dbPath,
    // 살아있는 대화 턴(goose session)을 흉내낸다 — 이 턴이 이어받아야 한다.
    discoverTurns: () => [{ pid: 777, pgid: 777, kind: 'session', cmdline: 'goose session', starttime: 1 }],
    spawnImpl: (options) => { spawned = options; return { pid: 8888, pgid: 8888, starttime: 1, logPath: '/tmp/x.log', task: {} }; },
  });

  const result = await runtime.resumePrevious({ by: 'test' });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.reason, 'RESUME_DELEGATED_TO_SESSION', '세션이 살아있는데 별도 goose run 을 띄우면 작업이 중복 실행된다');
  assert.equal(result.delegated, true);
  assert.equal(result.sessionId, '20261206_1', '중단 시점에 기록한 세션으로 이어받아야 한다');
  assert.equal(spawned, null, '중복 실행 금지: 새 프로세스를 스폰하면 안 된다');
  assert.equal(readStopState(dir, 'app-dev').state, 'RUNNING');
});

test('중단 시점 세션이 기록되어 있으면 체크포인트 복원이 아니라 그 세션으로 재개한다', async () => {
  const dir = tempState();
  const preservedDir = resolve(dir, 'ai-dev-loop', 'control', 'preserved');
  mkdirSync(preservedDir, { recursive: true });
  writeFileSync(resolve(preservedDir, 'app-dev.checkpoint.suspend.2026-06-01T00-00-00-000Z.json'), JSON.stringify({ taskId: 'T9', phase: 'PLAN' }));
  recordState(dir, 'STOPPED', { loopId: 'app-dev', reason: 'USER_STOP', by: 'test', taskId: 'T9', sessionId: '20261206_1' });
  let spawned = null;
  const runtime = createRuntime({
    stateRoot: dir, repoRoot: dir, loopId: 'app-dev',
    discoverTurns: () => [],
    spawnImpl: (options) => { spawned = options; return { pid: 9999, pgid: 9999, starttime: 1, logPath: '/tmp/y.log', task: {} }; },
  });
  const result = await runtime.resumePrevious({ by: 'test' });
  assert.equal(result.reason, 'RESUME_STARTED', JSON.stringify(result).slice(0, 200));
  assert.equal(result.sessionId, '20261206_1');
  assert.equal(spawned.args.includes('--session-id'), true, '세션이 없으면 그 세션으로 이어받아야 한다');
  assert.equal(spawned.args[0], 'run');
  assert.equal(readStopState(dir, 'app-dev').state, 'RUNNING');
});
