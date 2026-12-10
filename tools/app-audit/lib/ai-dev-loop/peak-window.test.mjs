import test from 'node:test';
import assert from 'node:assert/strict';

import {
  kstWallClockMsV1, evaluatePeakWindowV1, kstPartsV1, resolvePeakPolicyV1, bufferedWindowV1,
  DEFAULT_PEAK_WINDOWS_KST_V1, DEFAULT_BOUNDARY_BUFFER_MINUTES_V1, kstIsoV1,
} from './peak-window.mjs';
import { decideDeepSeekRunV1, recordDeepSeekOutcomeV1, recordPeakPauseV1, createGateStateV1, resolveLoopLimitsV1, LOOP_LIMITS_V1, inspectDeepSeekConfigV1 } from './deepseek-gate.mjs';

// 2026-12-07 은 월요일.
const MON = (hour, minute = 0, second = 0) => kstWallClockMsV1({ year: 2026, month: 12, day: 7, hour, minute, second });
const SAT = (hour, minute = 0) => kstWallClockMsV1({ year: 2026, month: 12, day: 5, hour, minute });

test('KST 계산은 고정 오프셋(+09:00)으로 결정적이다', () => {
  const parts = kstPartsV1(MON(10, 0));
  assert.equal(parts.hour, 10);
  assert.equal(parts.minuteOfDay, 600);
  assert.equal(parts.weekday, true);
  assert.equal(kstIsoV1(MON(10, 0)), '2026-12-07T10:00:00+09:00');
  assert.equal(kstPartsV1(SAT(11)).isWeekend, true);
});

test('평일 피크 창: 10:00–13:00, 15:00–19:00 (+ 경계 버퍼 10분)', () => {
  const inside = [
    [9, 50], [9, 55], [10, 0], [11, 30], [12, 59], [13, 0], [13, 9],
    [14, 50], [15, 0], [18, 59], [19, 0], [19, 9],
  ];
  const outside = [[9, 49], [13, 10], [14, 49], [19, 10], [20, 0], [8, 0], [0, 0]];

  for (const [hour, minute] of inside) {
    const result = evaluatePeakWindowV1({ nowMs: MON(hour, minute) });
    assert.equal(result.peak, true, `${hour}:${String(minute).padStart(2, '0')} KST 는 피크`);
  }
  for (const [hour, minute] of outside) {
    const result = evaluatePeakWindowV1({ nowMs: MON(hour, minute) });
    assert.equal(result.peak, false, `${hour}:${String(minute).padStart(2, '0')} KST 는 피크 아님`);
  }
  // 창 식별
  assert.equal(evaluatePeakWindowV1({ nowMs: MON(11) }).windowId, 'MORNING_PEAK');
  assert.equal(evaluatePeakWindowV1({ nowMs: MON(16) }).windowId, 'EVENING_PEAK');
});

test('피크 재개 시각은 버퍼 종료 지점(13:10 / 19:10 KST)이다', () => {
  const morning = evaluatePeakWindowV1({ nowMs: MON(12, 30) });
  assert.equal(kstIsoV1(morning.resumeAtMs), '2026-12-07T13:10:00+09:00');
  const evening = evaluatePeakWindowV1({ nowMs: MON(18, 45) });
  assert.equal(kstIsoV1(evening.resumeAtMs), '2026-12-07T19:10:00+09:00');
});

test('주말은 피크가 아니다(선제 정지 없음)', () => {
  const sat = evaluatePeakWindowV1({ nowMs: SAT(11) });
  assert.equal(sat.peak, false);
  assert.equal(sat.reason, 'WEEKEND_NO_PEAK');
  const sun = evaluatePeakWindowV1({ nowMs: kstWallClockMsV1({ year: 2026, month: 12, day: 6, hour: 16 }) });
  assert.equal(sun.peak, false);
});

test('버퍼 0분이면 10:00/13:00 경계가 그대로 적용된다', () => {
  assert.equal(evaluatePeakWindowV1({ nowMs: MON(9, 59), bufferMinutes: 0 }).peak, false);
  assert.equal(evaluatePeakWindowV1({ nowMs: MON(10, 0), bufferMinutes: 0 }).peak, true);
  assert.equal(evaluatePeakWindowV1({ nowMs: MON(13, 0), bufferMinutes: 0 }).peak, false);
  const window = bufferedWindowV1(DEFAULT_PEAK_WINDOWS_KST_V1[0], 0);
  assert.equal(window.bufferedStartMinute, 600);
  assert.equal(window.bufferedEndMinute, 780);
});

test('게이트: 피크면 실행하지 않고 유료 전환은 항상 금지', () => {
  const decision = decideDeepSeekRunV1({ nowMs: MON(11), gate: createGateStateV1({ nowMs: MON(11) }) });
  assert.equal(decision.run, false);
  assert.equal(decision.reason, 'PEAK_WINDOW_ACTIVE');
  assert.equal(decision.pauseKind, 'PEAK');
  assert.equal(decision.paidFallbackAllowed, false);
  assert.equal(kstIsoV1(decision.resumeAtMs), '2026-12-07T13:10:00+09:00');
  assert.equal(decision.safety.paidFallback, false);
  assert.equal(decision.safety.executionAuthority, 'NONE');
});

test('게이트: 피크 밖+한도 정상이면 실행 허용', () => {
  const decision = decideDeepSeekRunV1({ nowMs: MON(20, 30), gate: createGateStateV1({ nowMs: MON(20, 30) }) });
  assert.equal(decision.run, true);
  assert.equal(decision.reason, 'RUN_ALLOWED');
  assert.equal(decision.peak, false);
});

test('429/한도는 20분 → 60분 → 무료 일일 리셋 순으로 백오프하고 유료로 넘어가지 않는다', () => {
  const t0 = MON(20, 0);
  const first = recordDeepSeekOutcomeV1({ gate: createGateStateV1({ nowMs: t0 }), nowMs: t0, outcome: 'HTTP_429', rateLimited: true });
  assert.equal(first.consecutiveRateLimits, 1);
  assert.equal(first.pausedUntilMs - t0, 20 * 60_000);
  assert.equal(first.pauseReason, 'RATE_LIMITED_SHORT_BACKOFF');
  assert.equal(first.paidFallbackAllowed, false);

  const second = recordDeepSeekOutcomeV1({ gate: first, nowMs: t0 + 21 * 60_000, rateLimited: true });
  assert.equal(second.consecutiveRateLimits, 2);
  assert.equal(second.pauseReason, 'RATE_LIMITED_REPEATED');
  assert.equal(second.pausedUntilMs - (t0 + 21 * 60_000), 60 * 60_000);

  const third = recordDeepSeekOutcomeV1({ gate: second, nowMs: t0 + 2 * 60 * 60_000, rateLimited: true });
  assert.equal(third.consecutiveRateLimits, 3);
  assert.equal(third.pauseReason, 'FREE_DAILY_QUOTA_LIKELY_EXHAUSTED_WAIT_FOR_RESET');
  assert.ok(third.pausedUntilMs > t0 + 2 * 60 * 60_000 + 60 * 60_000);
  assert.equal(third.paidFallbackAllowed, false);

  // 정상 결과는 연속 카운트를 리셋한다
  const reset = recordDeepSeekOutcomeV1({ gate: third, nowMs: t0 + 5 * 60 * 60_000, outcome: 'OK' });
  assert.equal(reset.consecutiveRateLimits, 0);
  assert.equal(reset.pausedUntilMs, null);
});

test('한도 일시정지 중에는 피크보다 한도 사유가 우선한다', () => {
  const t0 = MON(9, 0);
  const gate = recordDeepSeekOutcomeV1({ gate: createGateStateV1({ nowMs: t0 }), nowMs: t0, rateLimited: true });
  const decision = decideDeepSeekRunV1({ nowMs: t0 + 60_000, gate });
  assert.equal(decision.run, false);
  assert.equal(decision.reason, 'QUOTA_PAUSED_UNTIL_RESET');
  assert.equal(decision.pauseKind, 'QUOTA');
});

test('피크 일시정지는 창당 1회만 새 알림으로 표시한다', () => {
  const peak = evaluatePeakWindowV1({ nowMs: MON(11) });
  const first = recordPeakPauseV1({ gate: createGateStateV1({ nowMs: MON(11) }), nowMs: MON(11), peak });
  assert.equal(first.peakPauseNewNotification, true);
  const second = recordPeakPauseV1({ gate: first, nowMs: MON(11, 30), peak });
  assert.equal(second.peakPauseNewNotification, false);
});

test('승인되지 않은 모델·AI 호출 예산 0은 하드 스톱', () => {
  // 유료 마커(pro) / 미승인 모델은 즉시 하드 스톱
  for (const model of ['deepseek-v4-pro', 'deepseek-reasoner', 'gemini-3.5-pro']) {
    const paid = decideDeepSeekRunV1({ nowMs: MON(20), model, provider: model.startsWith('gemini') ? 'gemini' : 'deepseek' });
    assert.equal(paid.run, false, model);
    assert.equal(paid.reason, 'MODEL_NOT_APPROVED', model);
    assert.equal(paid.hardStop, true);
    assert.equal(paid.paidFallbackAllowed, false);
  }

  // 승인된 USER_FUNDED 모델이라도 명시 동의가 없으면 호출하지 않는다
  const noAck = decideDeepSeekRunV1({ nowMs: MON(20), model: 'deepseek-flash', env: {} });
  assert.equal(noAck.reason, 'MODEL_REQUIRES_USER_FUNDED_ACK');
  assert.equal(noAck.hardStop, true);
  const withAck = decideDeepSeekRunV1({ nowMs: MON(20), model: 'deepseek-flash', env: { DEEPSEEK_BILLING_ACK: 'USER_FUNDED' } });
  assert.equal(withAck.run, true);
  assert.equal(withAck.tier, 'USER_FUNDED');
  assert.equal(withAck.paidFallbackAllowed, false);

  const noBudget = decideDeepSeekRunV1({ nowMs: MON(20), remainingAiCalls: 0 });
  assert.equal(noBudget.run, false);
  assert.equal(noBudget.reason, 'RUN_AI_CALL_BUDGET_EXHAUSTED');
});

test('상한값은 환경변수로 조정되지만 범위를 벗어나면 기본값으로 fail-closed', () => {
  assert.deepEqual({ ...LOOP_LIMITS_V1 }, { maxTasksPerRun: 3, maxAttemptsPerTask: 2, maxAiCallsPerRun: 6, maxFilesPerTask: 3, maxChangedLinesPerTask: 40, minResumeGapMs: 5 * 60_000 });
  const loose = resolveLoopLimitsV1({ AI_DEV_LOOP_MAX_CHANGED_LINES: '999', AI_DEV_LOOP_MAX_ATTEMPTS: '9' });
  assert.equal(loose.maxChangedLinesPerTask, LOOP_LIMITS_V1.maxChangedLinesPerTask);
  assert.equal(loose.maxAttemptsPerTask, LOOP_LIMITS_V1.maxAttemptsPerTask);
  const tuned = resolveLoopLimitsV1({ AI_DEV_LOOP_MAX_CHANGED_LINES: '120', AI_DEV_LOOP_MAX_ATTEMPTS: '1' });
  assert.equal(tuned.maxChangedLinesPerTask, 120);
  assert.equal(tuned.maxAttemptsPerTask, 1);
  assert.equal(resolvePeakPolicyV1({ AI_DEV_LOOP_PEAK_BUFFER_MINUTES: '120' }).bufferMinutes, DEFAULT_BOUNDARY_BUFFER_MINUTES_V1);
});

test('DeepSeek 설정 점검은 값 없이 존재/승인 상태만 노출한다', () => {
  const absent = inspectDeepSeekConfigV1({});
  assert.equal(absent.keyPresent, false);
  assert.equal(absent.registeredInFreeAllowlist, false, 'DeepSeek 는 무료 등급이 아니다');
  assert.equal(absent.approvalRequiredToEnable, true);
  assert.equal(absent.paidFallbackAllowed, false);

  const present = inspectDeepSeekConfigV1({ DEEPSEEK_API_KEY: 'x'.repeat(40), DEEPSEEK_BILLING_ACK: 'USER_FUNDED' });
  assert.equal(present.keyPresent, true);
  assert.equal(present.model, 'deepseek-flash');
  assert.equal(present.tier, 'USER_FUNDED');
  assert.equal(present.approvedAsUserFunded, true);
  assert.equal(present.billingAckPresent, true);
  assert.deepEqual(Object.keys(present).sort(), ['approvalRequiredToEnable', 'approvedAsUserFunded', 'approvedModels', 'billingAckPresent', 'endpointConfigured', 'geminiApproved', 'groqApproved', 'keyPresent', 'model', 'paidFallbackAllowed', 'provider', 'registeredInFreeAllowlist', 'tier']);
  assert.equal(JSON.stringify(present).includes('x'.repeat(40)), false, '키 값은 어디에도 남지 않는다');
  assert.equal(JSON.stringify(present).includes('keyLength'), false, '길이도 노출하지 않는다');
});
