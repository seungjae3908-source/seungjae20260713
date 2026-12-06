/**
 * peak-control.test.mjs — 피크타임 자동 일시정지/자동 재개 회귀 테스트.
 *
 * 사용자 요구(2026-12-06):
 *   "피크타임 전에 하던 일 잠깐 멈췄다가, 피크타임 끝나면 자동으로 알림 주고 다시 작업"
 *
 * 지켜야 하는 계약:
 *   1) 평일 피크 창(10–13, 15–19 KST + 10분 버퍼)에서만 멈춘다.
 *   2) 실제 작업이 없으면 멈추지 않는다(빈 정지 → 자동 재개 시 무단 스폰 방지).
 *   3) 사용자가 "멈춰" 한 STOPPED / USER_SUSPEND 는 절대 자동 재개하지 않는다.
 *   4) 실행 실패를 성공으로 보고하지 않는다(알림에 실패 사실을 명시).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { kstWallClockMsV1 } from '../lib/ai-dev-loop/peak-window.mjs';
import { PEAK_CONTROL_CONTRACT, PEAK_PAUSE_REASON, PEAK_RESUME_REASON, currentPeakWindowId, executePeakAction, isPeakHold, planPeakAction } from './peak-control.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CONTROLLER = resolve(HERE, 'controller.mjs');

/** 월요일 2026-12-07 의 KST 벽시계. */
const MON = { year: 2026, month: 12, day: 7 };
const mon = (hour, minute, second = 0) => kstWallClockMsV1({ ...MON, hour, minute, second });
/** 토요일 2026-12-05. */
const sat = (hour, minute) => kstWallClockMsV1({ year: 2026, month: 12, day: 5, hour, minute });

test('피크 창 안 + 실행 중 작업 → PAUSE + 자동 재개 예정 시각 안내', () => {
  const plan = planPeakAction({ nowMs: mon(10, 30), state: 'RUNNING', liveWork: true });
  assert.equal(plan.contract, PEAK_CONTROL_CONTRACT);
  assert.equal(plan.action, 'PAUSE');
  assert.equal(plan.reason, 'PEAK_WINDOW_ACTIVE');
  assert.equal(plan.peak.peak, true);
  assert.match(plan.notifyText, /피크 구간 진입/u);
  assert.match(plan.notifyText, /자동 재개 예정/u, '사용자는 언제 다시 도는지 알아야 한다');
  // 13:00 + 10분 버퍼 = 13:10 KST
  assert.equal(new Date(plan.peak.resumeAtMs).toISOString(), '2026-12-07T04:10:00.000Z');
});

test('실제 작업이 없으면 멈추지 않는다(빈 SUSPENDED → 자동 재개 무단 스폰 방지)', () => {
  const plan = planPeakAction({ nowMs: mon(10, 30), state: 'RUNNING', liveWork: false });
  assert.equal(plan.action, 'NONE');
  assert.equal(plan.reason, 'NO_LIVE_WORK');
  assert.equal(plan.notifyText, null);
});

test('사용자가 멈춘 상태(/stop → STOPPED)는 피크 구간이어도 건드리지 않는다', () => {
  const plan = planPeakAction({ nowMs: mon(11, 0), state: 'STOPPED', reason: 'USER_STOP', liveWork: false });
  assert.equal(plan.action, 'NONE');
  assert.equal(plan.reason, 'USER_STOPPED');
});

test('이미 보류 중이면 반복해서 멈추지 않는다(중복 알림 금지)', () => {
  const plan = planPeakAction({ nowMs: mon(11, 0), state: 'SUSPENDED', reason: PEAK_PAUSE_REASON, liveWork: false });
  assert.equal(plan.action, 'NONE');
  assert.equal(plan.reason, 'ALREADY_SUSPENDED');
});

test('피크로 멈춘 작업은 피크가 끝나면 RESUME + 알림 문구를 만든다', () => {
  const plan = planPeakAction({ nowMs: mon(13, 20), state: 'SUSPENDED', reason: PEAK_PAUSE_REASON });
  assert.equal(plan.action, 'RESUME');
  assert.equal(plan.reason, 'PEAK_WINDOW_ENDED');
  assert.equal(plan.peak.peak, false);
  assert.match(plan.notifyText, /피크 구간이 끝났습니다/u);
  assert.match(plan.notifyText, /보존된 지점부터/u);
});

test('사용자가 보류시킨 작업(USER_SUSPEND)은 피크 종료로 자동 재개하지 않는다', () => {
  const plan = planPeakAction({ nowMs: mon(13, 20), state: 'SUSPENDED', reason: 'USER_SUSPEND' });
  assert.equal(plan.action, 'NONE');
  assert.equal(plan.reason, 'HOLD_NOT_BY_PEAK');
  assert.equal(isPeakHold('USER_SUSPEND'), false);
  assert.equal(isPeakHold(PEAK_PAUSE_REASON), true);
});

test('경계 버퍼: 09:49 는 아직, 09:50 은 이미 피크 / 19:09 는 피크, 19:10 은 종료', () => {
  assert.equal(planPeakAction({ nowMs: mon(9, 49), state: 'RUNNING', liveWork: true }).peak.peak, false);
  assert.equal(planPeakAction({ nowMs: mon(9, 50), state: 'RUNNING', liveWork: true }).action, 'PAUSE');
  assert.equal(planPeakAction({ nowMs: mon(19, 9), state: 'RUNNING', liveWork: true }).action, 'PAUSE');
  assert.equal(planPeakAction({ nowMs: mon(19, 10), state: 'RUNNING', liveWork: true }).action, 'NONE');
});

test('주말은 피크가 아니다(토요일 11:00 → 멈추지도 재개하지도 않는다)', () => {
  const plan = planPeakAction({ nowMs: sat(11, 0), state: 'RUNNING', liveWork: true });
  assert.equal(plan.peak.reason, 'WEEKEND_NO_PEAK');
  assert.equal(plan.action, 'NONE');
});

test('자동 정지/재개를 끄면 판정만 하고 아무 것도 하지 않는다', () => {
  assert.equal(planPeakAction({ nowMs: mon(10, 30), state: 'RUNNING', liveWork: true, autoPause: false }).reason, 'AUTO_PAUSE_DISABLED');
  assert.equal(planPeakAction({ nowMs: mon(13, 20), state: 'SUSPENDED', reason: PEAK_PAUSE_REASON, autoResume: false }).reason, 'AUTO_RESUME_DISABLED');
});

test('사용자가 이 피크 창에서 직접 재개했으면 자동 정지가 이를 되돌리지 않는다', () => {
  const override = currentPeakWindowId({ nowMs: mon(10, 30) });
  assert.equal(override, 'MORNING_PEAK@2026-12-07', '창 인스턴스 키는 날짜까지 포함해야 한다');
  const plan = planPeakAction({ nowMs: mon(10, 30), state: 'RUNNING', liveWork: true, overrideWindowId: override });
  assert.equal(plan.action, 'NONE');
  assert.equal(plan.reason, 'PEAK_OVERRIDE_BY_USER');
});

test('재개 표시는 같은 창 인스턴스에서만 유효하다(다른 날·다른 창은 다시 자동 정지)', () => {
  const yesterday = currentPeakWindowId({ nowMs: kstWallClockMsV1({ year: 2026, month: 12, day: 4, hour: 10, minute: 30 }) });
  assert.equal(planPeakAction({ nowMs: mon(10, 30), state: 'RUNNING', liveWork: true, overrideWindowId: yesterday }).action, 'PAUSE');
  const morningOverride = currentPeakWindowId({ nowMs: mon(10, 30) });
  assert.equal(planPeakAction({ nowMs: mon(15, 30), state: 'RUNNING', liveWork: true, overrideWindowId: morningOverride }).action, 'PAUSE', '저녁 창은 아침 창의 재개 표시에 영향받지 않는다');
  assert.equal(currentPeakWindowId({ nowMs: sat(11, 0) }), null);
});

test('PAUSE 실행: suspend 에 PEAK_PREP 을 넘기고, 알림·로그를 남긴다', async () => {
  const calls = { suspend: [], resume: [], notify: [], log: [] };
  const plan = planPeakAction({ nowMs: mon(10, 30), state: 'RUNNING', liveWork: true });
  const result = await executePeakAction({
    plan,
    suspend: async (args) => { calls.suspend.push(args); return { ok: true, state: 'SUSPENDED' }; },
    resume: async (args) => { calls.resume.push(args); return { ok: true }; },
    notify: async (text) => { calls.notify.push(text); },
    log: async (entry) => { calls.log.push(entry); },
  });
  assert.equal(result.ok, true);
  assert.equal(result.action, 'PAUSE');
  assert.equal(calls.suspend.length, 1);
  assert.equal(calls.suspend[0].reason, PEAK_PAUSE_REASON, '사유가 PEAK_* 이어야 자동 재개 대상이 된다');
  assert.equal(calls.resume.length, 0);
  assert.equal(calls.notify.length, 1);
  assert.equal(calls.log[0].event, 'PEAK_PAUSE');
  assert.equal(calls.log[0].ok, true);
});

test('RESUME 실행: resume 사유가 PEAK_RESUME 이고 로그는 PEAK_RESUME 이다', async () => {
  const calls = { suspend: [], resume: [], notify: [] };
  const plan = planPeakAction({ nowMs: mon(13, 20), state: 'SUSPENDED', reason: PEAK_PAUSE_REASON });
  const result = await executePeakAction({
    plan,
    suspend: async (args) => { calls.suspend.push(args); return { ok: true }; },
    resume: async (args) => { calls.resume.push(args); return { ok: true, pid: 1234 }; },
    notify: async (text) => { calls.notify.push(text); },
    log: async () => {},
  });
  assert.equal(result.ok, true);
  assert.equal(calls.suspend.length, 0);
  assert.equal(calls.resume[0].reason, PEAK_RESUME_REASON);
  assert.match(calls.notify[0], /피크 구간이 끝났습니다/u);
});

test('실행 수단이 없으면 실패를 정직하게 보고한다(성공으로 포장 금지)', async () => {
  const notified = [];
  const plan = planPeakAction({ nowMs: mon(10, 30), state: 'RUNNING', liveWork: true });
  const result = await executePeakAction({ plan, notify: async (text) => { notified.push(text); }, log: async () => {} });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'SUSPEND_UNAVAILABLE');
  assert.equal(notified.length, 1);
  assert.match(notified[0], /⚠️ 실행 실패/u, '사용자는 멈추지 못했다는 사실을 알아야 한다');
});

test('NONE 판정이면 suspend/resume/notify 를 전혀 호출하지 않는다', async () => {
  let touched = false;
  const plan = planPeakAction({ nowMs: sat(11, 0), state: 'RUNNING', liveWork: true });
  const result = await executePeakAction({
    plan,
    suspend: async () => { touched = true; },
    resume: async () => { touched = true; },
    notify: async () => { touched = true; },
  });
  assert.equal(result.ok, true);
  assert.equal(result.action, 'NONE');
  assert.equal(touched, false);
});

test('controller.mjs peak --dry-run 은 상태를 바꾸지 않고 판정만 출력한다', () => {
  const stateRoot = mkdtempSync(join(tmpdir(), 'gwctl-peak-'));
  try {
    const result = spawnSync(process.execPath, [CONTROLLER, 'peak', '--dry-run', '--state-root', stateRoot, '--json'], { encoding: 'utf8', timeout: 30_000 });
    assert.equal(result.status, 0, result.stderr);
    const plan = JSON.parse(result.stdout);
    assert.equal(plan.contract, PEAK_CONTROL_CONTRACT);
    assert.ok(['NONE', 'PAUSE', 'RESUME'].includes(plan.action), `예상 밖 action: ${plan.action}`);
    assert.equal(existsSync(join(stateRoot, 'ai-dev-loop', 'control', 'stop-state.json')), false, 'dry-run 은 상태 파일을 만들지 않는다');
  } finally {
    rmSync(stateRoot, { recursive: true, force: true });
  }
});
