#!/usr/bin/env node
/**
 * ai-dev-watchdog.mjs — 기존 ai-dev-loop 을 "계속 돌게" 만드는 감시자(스케줄러).
 *
 * ROUND 91 조사 결과: run-ai-dev-cycle.mjs 를 호출하는 cron/systemd/PM2 항목이 하나도 없었다.
 * 그래서 작업을 아무리 잘 만들어도 아무도 실행하지 않아 연속 개발이 성립하지 않았다.
 * 보호 cron 해시와 PM2 프로세스 수를 건드리지 않기 위해, 이 감시자는 독립 데몬으로 동작한다.
 *
 * 동작:
 *   - lock 파일(O_EXCL + pid 생존 확인)로 중복 감시자를 차단한다(중복 worker 방지).
 *   - 자식으로 run-ai-dev-cycle.mjs --continuous 를 띄우고, 자식이 끝나면 결과(exitReason)를 읽어
 *     일시정지 사유(피크/쿼터)면 대기, 후보 없음이면 유휴 간격 후 재시도, 예외 종료면 백오프 재시도.
 *   - 1시간 재시작 상한/백오프로 무한 재시작 폭주를 막는다.
 *   - SIGTERM/SIGINT 시 자식을 정리하고 lock 을 지운다.
 *
 * 사용:
 *   node tools/app-audit/ai-dev-watchdog.mjs --status
 *   setsid nohup node tools/app-audit/ai-dev-watchdog.mjs --idle-ms 600000 > log 2>&1 &
 */
import { existsSync, readFileSync, writeFileSync, unlinkSync, openSync, closeSync, mkdirSync, chmodSync, appendFileSync } from 'node:fs';
import { isStopped } from './gateway-control/state-store.mjs';
import { registerWorker, updateWorkerPhase } from './gateway-control/worker-registry.mjs';
import { liveTasks } from './gateway-control/task-control.mjs';
import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';

const REPO = resolve(dirname(new URL(import.meta.url).pathname), '../..');
const argv = process.argv.slice(2);
const argValue = (flag, fallback = null) => { const i = argv.indexOf(flag); return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback; };

const STATE_ROOT = argValue('--state-root', '/var/lib/investment-research-production');
const stateDir = resolve(STATE_ROOT, 'ai-dev-loop');
const lockPath = resolve(stateDir, 'watchdog.lock');
const heartbeatPath = resolve(stateDir, 'watchdog-heartbeat.json');
const logPath = resolve(stateDir, 'watchdog.jsonl');
const QUEUE = argValue('--queue', null);

const idleMs = Math.max(30_000, Number(argValue('--idle-ms', '600000')) || 600_000); // 후보 없음 → 10분 후 재확인
const peakRetryMs = Math.max(60_000, Number(argValue('--peak-retry-ms', '900000')) || 900_000);
const maxRestartsPerHour = Math.max(1, Number(argValue('--max-restarts-per-hour', '6')) || 6);
const minRunGapMs = Math.max(0, Number(argValue('--min-run-gap-ms', '60000')) || 60_000);
const childArgs = [
  resolve(REPO, 'tools/app-audit/run-ai-dev-cycle.mjs'),
  '--continuous',
  '--state-root', STATE_ROOT,
  '--max-tasks', argValue('--max-tasks', '1'),
  '--max-attempts', argValue('--max-attempts', '2'),
  '--max-ai-calls-total', argValue('--max-ai-calls-total', '12'),
  '--max-cycles', argValue('--max-cycles', '20'),
  '--sleep-ms', argValue('--sleep-ms', '1500'),
  '--round', argValue('--round', '91'),
];
if (QUEUE) childArgs.push('--queue', QUEUE);
if (argv.includes('--no-replenish')) childArgs.push('--no-replenish');
if (argv.includes('--live')) childArgs.push('--live');

function log(entry) {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  appendFileSync(logPath, `${JSON.stringify({ atIso: new Date().toISOString(), ...entry })}\n`, { mode: 0o600 });
  chmodSync(logPath, 0o600);
}

function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === 'EPERM'; }
}

function readLock() {
  if (!existsSync(lockPath)) return null;
  try { return JSON.parse(readFileSync(lockPath, 'utf8')); } catch { return null; }
}

function acquireLock() {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const existing = readLock();
  if (existing && pidAlive(Number(existing.pid)) && Number(existing.pid) !== process.pid) {
    return { acquired: false, reason: 'WATCHDOG_ALREADY_RUNNING', holder: existing.pid };
  }
  try { unlinkSync(lockPath); } catch { /* no stale lock */ }
  const fd = openSync(lockPath, 'wx', 0o600);
  writeFileSync(lockPath, `${JSON.stringify({ pid: process.pid, startedAtIso: new Date().toISOString(), queue: QUEUE })} \n`);
  closeSync(fd);
  return { acquired: true };
}

function releaseLock() {
  const current = readLock();
  if (current && Number(current.pid) === process.pid) { try { unlinkSync(lockPath); } catch { /* ignore */ } }
}

function writeHeartbeat(patch) {
  try { writeFileSync(heartbeatPath, `${JSON.stringify({ pid: process.pid, updatedAtIso: new Date().toISOString(), ...patch }, null, 2)}\n`, { mode: 0o600 }); chmodSync(heartbeatPath, 0o600); } catch { /* ignore */ }
}

// --status: 감시자 상태만 읽고 종료(부작용 없음).
if (argv.includes('--status')) {
  const lock = readLock();
  const alive = lock ? pidAlive(Number(lock.pid)) : false;
  let heartbeat = null;
  try { heartbeat = JSON.parse(readFileSync(heartbeatPath, 'utf8')); } catch { heartbeat = null; }
  process.stdout.write(`${JSON.stringify({ running: alive, lock, heartbeat }, null, 2)}\n`);
  process.exit(0);
}

const lock = acquireLock();
if (!lock.acquired) {
  process.stdout.write(`watchdog not started: ${lock.reason} (holder pid ${lock.holder})\n`);
  process.exit(0);
}

// 감시자 자신을 추적 대상으로 등록한다(supervisor=true → /stop 이 죽이지 않는다).
// /stop 후에도 살아 있어야 STOPPED 를 계속 관찰하고, /resume 이후 연속 실행을 이어받는다.
const SUPERVISOR_TASK_ID = `WATCHDOG-${process.pid}`;
registerWorker({
  stateRoot: STATE_ROOT,
  loopId: 'app-dev',
  taskId: SUPERVISOR_TASK_ID,
  role: 'watchdog',
  supervisor: true,
  goal: 'AI 개발 루프 감시자',
  phase: 'WATCHING',
  checkpointPath: null,
});

let stopping = false;
let child = null;
const startedAtMs = Date.now();
const restarts = [];

function sleep(ms) { return new Promise((done) => setTimeout(done, ms)); }

/** 신호를 받으면 즉시 깨어나는 대기(SIGTERM 후 10분을 기다리지 않는다). */
function idle(ms) {
  return new Promise((done) => {
    const timer = setTimeout(finish, ms);
    function finish() { clearTimeout(timer); process.removeListener('SIGTERM', finish); process.removeListener('SIGINT', finish); done(); }
    process.once('SIGTERM', finish);
    process.once('SIGINT', finish);
  });
}

/** 마지막 실행 결과(자식이 남긴 continuous-last-run.json). */
function lastRunResult() {
  const path = resolve(stateDir, 'continuous-last-run.json');
  if (!existsSync(path)) return null;
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; }
}

function runOnce() {
  return new Promise((done) => {
    child = spawn(process.execPath, childArgs, { cwd: REPO, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env } });
    let out = '';
    child.stdout.on('data', (chunk) => { out += String(chunk); if (out.length > 200_000) out = out.slice(-100_000); });
    child.stderr.on('data', (chunk) => { out += String(chunk); if (out.length > 200_000) out = out.slice(-100_000); });
    const startedAtMs = Date.now();
    child.on('exit', (code, signal) => {
      child = null;
      done({ code, signal, ms: Date.now() - startedAtMs, tail: out.slice(-1500) });
    });
  });
}

process.on('SIGTERM', () => { stopping = true; if (child) child.kill('SIGTERM'); });
process.on('SIGINT', () => { stopping = true; if (child) child.kill('SIGINT'); });
process.on('exit', releaseLock);

log({ event: 'WATCHDOG_START', pid: process.pid, queue: QUEUE, idleMs, maxRestartsPerHour, childArgs: childArgs.slice(1) });
writeHeartbeat({ event: 'WATCHDOG_START', queue: QUEUE, runs: 0 });

let runs = 0;
let totalExecuted = 0;
for (;;) {
  if (stopping) { log({ event: 'WATCHDOG_STOP', reason: 'SIGNAL', runs }); break; }

  // 1시간 재시작 상한(폭주 방지)
  const now = Date.now();
  while (restarts.length > 0 && now - restarts[0] > 60 * 60_000) restarts.shift();
  if (restarts.length >= maxRestartsPerHour) {
    log({ event: 'WATCHDOG_BACKOFF', reason: 'RESTART_RATE_LIMIT', restartsLastHour: restarts.length });
    await idle(idleMs);
    continue;
  }

  // 중단 상태(텔레그램 /stop)면 워커를 띄우지 않는다 — Gateway/서버 재시작 후에도 유지된다.
  const stoppedDoc = isStopped(STATE_ROOT, 'app-dev');
  if (stoppedDoc.stopped) {
    log({ event: 'WATCHDOG_STOPPED_IDLE', reason: 'STOPPED_STATE', stopSeq: stoppedDoc.doc?.stopSeq ?? null, idleMs });
    writeHeartbeat({ event: 'WATCHDOG_STOPPED_IDLE', runs, stopSeq: stoppedDoc.doc?.stopSeq ?? null });
    updateWorkerPhase(STATE_ROOT, { taskId: SUPERVISOR_TASK_ID, role: 'watchdog', phase: 'STOPPED_IDLE' });
    await idle(idleMs);
    continue;
  }

  // 이미 살아있는 워커가 있으면 중복 실행하지 않는다(lock/lease 이전의 1차 방어).
  const live = liveTasks(STATE_ROOT, 'app-dev').filter((task) => task.role !== 'watchdog');
  if (live.length > 0) {
    log({ event: 'WATCHDOG_YIELD', reason: 'WORKER_ALREADY_RUNNING', pid: live[0].pid });
    await idle(Math.min(idleMs, 5 * 60_000));
    continue;
  }

  runs += 1;
  updateWorkerPhase(STATE_ROOT, { taskId: SUPERVISOR_TASK_ID, role: 'watchdog', phase: 'DISPATCHING' });
  const outcome = await runOnce();
  const result = lastRunResult();
  const exitReason = String(result?.exitReason ?? 'UNKNOWN');
  const executed = Array.isArray(result?.executedTasks) ? result.executedTasks : [];
  totalExecuted += executed.length;
  log({ event: 'WATCHDOG_RUN', run: runs, exitCode: outcome.code, signal: outcome.signal, exitReason, executed, cycles: result?.cycles ?? null, aiCallsUsed: result?.aiCallsUsed ?? null });
  writeHeartbeat({ event: 'WATCHDOG_RUN', runs, exitReason, executed, totalExecuted, lastExitCode: outcome.code });

  if (stopping) break;

  // 자식이 비정상 종료(SIGKILL/예외)면 백오프 후 재시작한다 — 체크포인트/유령 lease 회수는 자식이 처리한다.
  if (outcome.code !== 0 || outcome.signal) {
    restarts.push(Date.now());
    const backoff = Math.min(10 * 60_000, 15_000 * (2 ** Math.min(5, restarts.length)));
    log({ event: 'WATCHDOG_RESTART', reason: 'ABNORMAL_EXIT', signal: outcome.signal, code: outcome.code, backoffMs: backoff });
    await idle(backoff);
    continue;
  }

  if (exitReason === 'PAUSED_PEAK' || exitReason === 'PAUSED_QUOTA') {
    log({ event: 'WATCHDOG_WAIT', reason: exitReason, waitMs: peakRetryMs });
    await idle(peakRetryMs);
    continue;
  }
  if (exitReason === 'DUPLICATE_WORKER') {
    // 다른 worker 가 lease 를 쥐고 있다 → 경쟁하지 않고 물러난다.
    log({ event: 'WATCHDOG_YIELD', reason: 'DUPLICATE_WORKER' });
    await idle(Math.min(idleMs, 5 * 60_000));
    continue;
  }
  if (exitReason === 'NO_RUNNABLE_TASK' || exitReason === 'NO_VERIFIABLE_TASK' || exitReason === 'PROVIDER_UNAVAILABLE' || exitReason === 'MAX_CYCLES_REACHED' || exitReason === 'AI_CALL_BUDGET_EXHAUSTED') {
    // 실행 가능한 작업이 없다 → 새 작업이 등록될 수 있으므로 유휴 간격 후 다시 확인한다.
    log({ event: 'WATCHDOG_IDLE', reason: exitReason, idleMs });
    await idle(idleMs);
    continue;
  }
  // 그 외(정상 종료 등): 최소 간격만 두고 다음 라운드.
  await idle(minRunGapMs);
}

releaseLock();
process.exit(0);
