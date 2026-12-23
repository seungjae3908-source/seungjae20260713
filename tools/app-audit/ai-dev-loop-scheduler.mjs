#!/usr/bin/env node
/**
 * ai-dev-loop-scheduler.mjs — 자율 개발 루프를 "주기적으로 한 번씩" 실행하는 스케줄러.
 *
 * 왜 필요한가(P1-1-LOOP-SCHEDULER):
 *   run-ai-dev-cycle --continuous 는 한 번 켜면 계속 도는 구조라, 서버 재부팅/프로세스 종료 후
 *   아무도 다시 켜주지 않으면 개발이 멈춘다(ROUND 91 실측: STOPPED 이후 자동 재개 없음).
 *   시스템 타이머(systemd)가 이 스크립트를 주기적으로 호출하면, 한 번의 실행이 끝나도
 *   다음 주기에 자동으로 이어진다.
 *
 * 동작:
 *   1) 중복 실행 방지 락(살아있는 pid 는 건드리지 않는다).
 *   2) STOPPED 상태면 실행하지 않고 사유를 기록한다(사용자가 /stop 한 작업을 몰래 재개하지 않는다).
 *   3) run-ai-dev-cycle 을 1회분(--max-cycles 1) 실행하고 결과를 상태 파일에 남긴다.
 *   4) 상태 파일은 /status 와 앱에서 읽을 수 있다.
 *
 * 사용:
 *   node tools/app-audit/ai-dev-loop-scheduler.mjs            # 1회 실행
 *   node tools/app-audit/ai-dev-loop-scheduler.mjs --status    # 현재 상태 출력
 *   node tools/app-audit/ai-dev-loop-scheduler.mjs --dry-run    # 실행 없이 판정만
 */
import { readFileSync, writeFileSync, openSync, closeSync, unlinkSync, appendFileSync, mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';

const REPO = resolve(dirname(new URL(import.meta.url).pathname), '../..');
const argv = process.argv.slice(2);
const hasFlag = (flag) => argv.includes(flag);
const argValue = (flag, fallback = null) => { const i = argv.indexOf(flag); return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback; };

const STATE_ROOT = argValue('--state-root', '/var/lib/investment-research-production');
const CONTROL_DIR = join(STATE_ROOT, 'ai-dev-loop', 'control');
const STATUS_PATH = join(CONTROL_DIR, 'scheduler-status.json');
const LOCK_PATH = join(CONTROL_DIR, 'scheduler.lock');
const LOG_PATH = join(CONTROL_DIR, 'scheduler.log');
const INTERVAL_MS = Number(argValue('--interval-ms', String(30 * 60_000)));
const TIMEOUT_MS = Number(argValue('--timeout-ms', String(25 * 60_000)));

function ensureDir() {
  mkdirSync(CONTROL_DIR, { recursive: true, mode: 0o700 });
}

function readJson(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; }
}

function pidAlive(pid) {
  const value = Number(pid);
  if (!Number.isSafeInteger(value) || value <= 0) return false;
  try { process.kill(value, 0); return true; } catch (error) { return error?.code === 'EPERM'; }
}

function acquireLock() {
  const existing = readJson(LOCK_PATH);
  if (existing?.pid && pidAlive(existing.pid) && Number(existing.pid) !== process.pid) {
    return { acquired: false, holder: existing.pid };
  }
  try { unlinkSync(LOCK_PATH); } catch { /* stale */ }
  try {
    writeFileSync(LOCK_PATH, `${JSON.stringify({ pid: process.pid, atIso: new Date().toISOString() })}\n`, { mode: 0o600, flag: 'wx' });
    return { acquired: true };
  } catch { return { acquired: false, holder: null }; }
}

function releaseLock() {
  const current = readJson(LOCK_PATH);
  if (current?.pid === process.pid) { try { unlinkSync(LOCK_PATH); } catch { /* ignore */ } }
}

function writeStatus(patch) {
  const previous = readJson(STATUS_PATH) ?? {};
  const now = Date.now();
  const next = {
    contract: 'ai-dev-loop-scheduler-status/v1',
    updatedAtIso: new Date(now).toISOString(),
    nextRunAtIso: new Date(now + INTERVAL_MS).toISOString(),
    intervalMs: INTERVAL_MS,
    stateRoot: STATE_ROOT,
    ...previous,
    ...patch,
  };
  writeFileSync(STATUS_PATH, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  return next;
}

function log(entry) {
  ensureDir();
  appendFileSync(LOG_PATH, `${JSON.stringify({ atIso: new Date().toISOString(), ...entry })}\n`, { mode: 0o600 });
}

function readStopState() {
  const doc = readJson(join(CONTROL_DIR, 'stop-state.json'));
  return { state: doc?.state ?? 'UNKNOWN', stopSeq: doc?.stopSeq ?? null, reason: doc?.reason ?? null };
}

function main() {
  ensureDir();
  const previous = readJson(STATUS_PATH);
  if (hasFlag('--status')) {
    process.stdout.write(`${JSON.stringify(previous ?? { contract: 'ai-dev-loop-scheduler-status/v1', state: 'NEVER_RUN' }, null, 2)}\n`);
    return;
  }

  const lock = acquireLock();
  if (!lock.acquired) {
    log({ event: 'SCHEDULER_SKIP', reason: 'ALREADY_RUNNING', holder: lock.holder });
    writeStatus({ state: 'SKIPPED_ALREADY_RUNNING', holderPid: lock.holder });
    process.stdout.write(`스케줄러: 이미 실행 중(pid ${lock.holder}) — 건너뜀\n`);
    return;
  }

  try {
    const stop = readStopState();
    // STOPPED(/stop) 와 SUSPENDED/SUSPENDING(우선순위 전환으로 보류) 모두 자동 재개 금지.
    if (['STOPPED', 'SUSPENDED', 'SUSPENDING'].includes(stop.state)) {
      log({ event: 'SCHEDULER_SKIP', reason: 'HELD_STATE', state: stop.state, stopSeq: stop.stopSeq });
      const status = writeStatus({ state: `SKIPPED_${stop.state}`, stopSeq: stop.stopSeq, stopReason: stop.reason, stopState: stop.state });
      process.stdout.write(`스케줄러: ${stop.state} 상태(seq ${stop.stopSeq}) → 실행하지 않음. 재개는 /resume\n`);
      process.stdout.write(`${JSON.stringify(status, null, 2)}\n`);
      return;
    }

    if (hasFlag('--dry-run')) {
      const status = writeStatus({ state: 'DRY_RUN_READY', stopSeq: stop.stopSeq });
      process.stdout.write(`스케줄러(dry-run): 실행 가능 상태. ${JSON.stringify(status)}\n`);
      return;
    }

    const startedAt = Date.now();
    const result = spawnSync(process.execPath, [
      resolve(REPO, 'tools/app-audit/run-ai-dev-cycle.mjs'),
      '--continuous', '--state-root', STATE_ROOT, '--max-cycles', '1', '--round', '93',
    ], { cwd: REPO, timeout: TIMEOUT_MS, encoding: 'utf8', env: { ...process.env, AI_DEV_LOOP_SCHEDULED: '1' } });
    const durationMs = Date.now() - startedAt;
    const stdout = String(result.stdout ?? '').slice(-2000);
    const stderr = String(result.stderr ?? '').slice(-800);
    const cycleExit = /"exitReason"\s*:\s*"([A-Z_]+)"/u.exec(stdout)?.[1] ?? (result.status === 0 ? 'UNKNOWN' : `PROCESS_${result.status}`);

    log({ event: 'SCHEDULER_RUN', exitReason: cycleExit, durationMs, timedOut: result.error?.code === 'ETIMEDOUT' });
    const status = writeStatus({
      state: 'RAN',
      lastRunAtIso: new Date(startedAt).toISOString(),
      lastExitReason: cycleExit,
      lastDurationMs: durationMs,
      lastStdoutTail: stdout,
      lastStderrTail: stderr || null,
    });
    process.stdout.write([
      `스케줄러 실행 완료: ${cycleExit} (${Math.round(durationMs / 1000)}초)`,
      `• 다음 실행 예정: ${status.nextRunAtIso}`,
    ].join('\n'));
  } finally {
    releaseLock();
  }
}

main();
