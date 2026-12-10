/**
 * AI_DEV_LOOP_DEEPSEEK_GATE_V1 — DeepSeek 호출 게이트(피크 선제 정지 + 무료 한도 + 상한).
 *
 * 지시(2항)와의 대응:
 *   - 피크 구간(평일 10–13, 15–19 KST + 경계 버퍼) 선제 일시정지 → PEAK_WINDOW_ACTIVE
 *   - 무료 한도/429 시 중단, 유료 전환 금지               → QUOTA_PAUSED / RATE_LIMITED_STOP, paidFallbackAllowed:false
 *   - 변경량/재시도 상한                                  → LOOP_LIMITS_V1
 *   - 작업별 실패 격리                                    → 실패는 그 작업만 EXHAUSTED, 다음 작업은 계속(loop-runner)
 *
 * 게이트는 "실행해도 되는가"만 판단하고 부작용이 없다. 상태 저장은 checkpoint-store 가 맡는다.
 * 재사용: research-production 의 free-ai-quota-gate-v1 (일일 리셋/백오프 규칙) 과
 *         research-dual-ai-model-policy-v1 (무료 모델 allowlist) 을 그대로 쓴다.
 */
import { evaluatePeakWindowV1, resolvePeakPolicyV1, kstIsoV1, DEFAULT_PEAK_WINDOWS_KST_V1, DEFAULT_BOUNDARY_BUFFER_MINUTES_V1 } from './peak-window.mjs';
import { resolveModelTier, resolveDualAiModelPolicy, APPROVED_USER_FUNDED_DEEPSEEK_MODELS } from '../../../../research-production/src/research-dual-ai-model-policy-v1.mjs';
import { nextFreeAiDailyResetV1 } from '../../../../research-production/src/free-ai-quota-gate-v1.mjs';

export const DEEPSEEK_GATE_CONTRACT_V1 = 'ai-dev-loop-deepseek-gate/v1';

export const LOOP_LIMITS_V1 = Object.freeze({
  maxTasksPerRun: 3,
  maxAttemptsPerTask: 2,
  maxAiCallsPerRun: 6,
  maxFilesPerTask: 3,
  maxChangedLinesPerTask: 40,
  minResumeGapMs: 5 * 60_000,
});

export function resolveLoopLimitsV1(env = process.env) {
  const pick = (key, fallback, min, max) => {
    const raw = Number(env?.[key] ?? fallback);
    if (!Number.isSafeInteger(raw) || raw < min || raw > max) return fallback;
    return raw;
  };
  return Object.freeze({
    ...LOOP_LIMITS_V1,
    maxTasksPerRun: pick('AI_DEV_LOOP_MAX_TASKS', LOOP_LIMITS_V1.maxTasksPerRun, 1, 10),
    maxAttemptsPerTask: pick('AI_DEV_LOOP_MAX_ATTEMPTS', LOOP_LIMITS_V1.maxAttemptsPerTask, 1, 3),
    maxAiCallsPerRun: pick('AI_DEV_LOOP_MAX_AI_CALLS', LOOP_LIMITS_V1.maxAiCallsPerRun, 0, 20),
    maxFilesPerTask: pick('AI_DEV_LOOP_MAX_FILES', LOOP_LIMITS_V1.maxFilesPerTask, 1, 10),
    maxChangedLinesPerTask: pick('AI_DEV_LOOP_MAX_CHANGED_LINES', LOOP_LIMITS_V1.maxChangedLinesPerTask, 1, 400),
  });
}

const RATE_LIMIT_PATTERN = /RATE_LIMITED|HTTP_429|RESOURCE_EXHAUSTED|QUOTA_|DAILY_EXHAUSTED|TOO_MANY_REQUESTS/iu;

export function isRateLimitSignalV1(value) {
  return RATE_LIMIT_PATTERN.test(String(value ?? ''));
}

/**
 * 게이트 상태(영속) 형태. free-ai-quota-gate-v1 의 pausedUntil/백오프 필드를 그대로 승계하고,
 * 피크/한도 사유를 명시적으로 남긴다. paidFallbackAllowed 는 항상 false(불변식).
 */
export function createGateStateV1({ nowMs = Date.now() } = {}) {
  return Object.freeze({
    schemaVersion: 1,
    contract: DEEPSEEK_GATE_CONTRACT_V1,
    createdAtIso: new Date(nowMs).toISOString(),
    lastRunAtMs: null,
    lastRunAtKst: null,
    consecutiveRateLimits: 0,
    pausedUntilMs: null,
    pauseReason: null,
    pauseKind: null, // PEAK | QUOTA
    totalRuns: 0,
    totalRateLimited: 0,
    paidFallbackAllowed: false,
    peakPauseNotifiedFor: null,
    updatedAtIso: new Date(nowMs).toISOString(),
  });
}

/**
 * 실행 여부 판정(순수). 우선순위:
 *   1) 하드 스톱(유료 전환 금지·모델 미승인)      → run:false / hardStop
 *   2) 무료 한도 일시정지(429 누적)               → run:false / QUOTA_PAUSED_UNTIL_RESET
 *   3) 피크 창(버퍼 포함) 선제 일시정지            → run:false / PEAK_WINDOW_ACTIVE
 *   4) 실행 가능
 */
export function decideDeepSeekRunV1({
  nowMs = Date.now(),
  gate = null,
  windows = DEFAULT_PEAK_WINDOWS_KST_V1,
  bufferMinutes = DEFAULT_BOUNDARY_BUFFER_MINUTES_V1,
  model = null,
  provider = 'deepseek',
  remainingAiCalls = null,
  env = {},
} = {}) {
  const peak = evaluatePeakWindowV1({ nowMs, windows, bufferMinutes });
  const base = {
    contract: DEEPSEEK_GATE_CONTRACT_V1,
    provider,
    model,
    nowKst: kstIsoV1(nowMs),
    peak: peak.peak,
    peakWindowId: peak.windowId ?? null,
    peakResumeAtMs: peak.resumeAtMs ?? null,
    paidFallbackAllowed: false,
    safety: Object.freeze({ executionAuthority: 'NONE', liveTrading: false, paidFallback: false }),
  };

  if (model) {
    const tier = resolveModelTier(provider, model);
    if (!tier) {
      return Object.freeze({ ...base, run: false, reason: 'MODEL_NOT_APPROVED', tier: null, hardStop: true, resumeAtMs: null });
    }
    base.tier = tier;
    // 사용자 충전 등급은 "자동 폴백"이 아니라 명시적 동의가 있어야 호출한다.
    if (tier === 'USER_FUNDED' && String(env?.DEEPSEEK_BILLING_ACK ?? '').trim() !== 'USER_FUNDED') {
      return Object.freeze({ ...base, run: false, reason: 'MODEL_REQUIRES_USER_FUNDED_ACK', tier, hardStop: true, resumeAtMs: null });
    }
  }
  if (Number(remainingAiCalls ?? 1) <= 0) {
    return Object.freeze({ ...base, run: false, reason: 'RUN_AI_CALL_BUDGET_EXHAUSTED', hardStop: true, resumeAtMs: null });
  }
  const pausedUntil = Number(gate?.pausedUntilMs ?? 0);
  // 피크로 인한 일시정지는 피크 창 판정이 권위를 갖는다(중복 사유 표기 방지).
  if (pausedUntil > nowMs && gate?.pauseKind !== 'PEAK') {
    return Object.freeze({ ...base, run: false, reason: 'QUOTA_PAUSED_UNTIL_RESET', hardStop: false, resumeAtMs: pausedUntil, pauseKind: gate?.pauseKind ?? 'QUOTA' });
  }
  if (peak.peak) {
    return Object.freeze({ ...base, run: false, reason: 'PEAK_WINDOW_ACTIVE', hardStop: false, resumeAtMs: peak.resumeAtMs, pauseKind: 'PEAK' });
  }
  return Object.freeze({ ...base, run: true, reason: 'RUN_ALLOWED', hardStop: false, resumeAtMs: null });
}

/**
 * 실행 결과를 게이트 상태에 반영(순수: 새 객체 반환).
 * 429/한도 → 즉시 중단 + 백오프(20분 → 60분 → 무료 일일 리셋+5분). 유료 전환 없음.
 */
export function recordDeepSeekOutcomeV1({ gate, nowMs = Date.now(), outcome = 'OK', rateLimited = false, errorCode = null } = {}) {
  const previous = gate ?? createGateStateV1({ nowMs });
  const limited = rateLimited === true || isRateLimitSignalV1(errorCode) || isRateLimitSignalV1(outcome);
  const consecutive = limited ? Number(previous.consecutiveRateLimits ?? 0) + 1 : 0;
  let pausedUntilMs = null;
  let pauseReason = null;
  if (limited) {
    if (consecutive === 1) { pausedUntilMs = nowMs + (20 * 60_000); pauseReason = 'RATE_LIMITED_SHORT_BACKOFF'; }
    else if (consecutive === 2) { pausedUntilMs = nowMs + (60 * 60_000); pauseReason = 'RATE_LIMITED_REPEATED'; }
    else {
      pausedUntilMs = Math.max(nowMs + (60 * 60_000), nextFreeAiDailyResetV1('deepseek', nowMs) + (5 * 60_000));
      pauseReason = 'FREE_DAILY_QUOTA_LIKELY_EXHAUSTED_WAIT_FOR_RESET';
    }
  }
  return Object.freeze({
    ...previous,
    lastRunAtMs: nowMs,
    lastRunAtKst: kstIsoV1(nowMs),
    consecutiveRateLimits: consecutive,
    pausedUntilMs,
    pausedUntilKst: pausedUntilMs ? kstIsoV1(pausedUntilMs) : null,
    pauseReason,
    pauseKind: limited ? 'QUOTA' : null,
    totalRuns: Number(previous.totalRuns ?? 0) + (limited ? 0 : 1),
    totalRateLimited: Number(previous.totalRateLimited ?? 0) + (limited ? 1 : 0),
    paidFallbackAllowed: false,
    updatedAtIso: new Date(nowMs).toISOString(),
  });
}

/** 피크 선제 정지 상태를 게이트에 남긴다(알림 dedupe 용 1회성 키 포함). */
export function recordPeakPauseV1({ gate, nowMs = Date.now(), peak, limits = LOOP_LIMITS_V1 } = {}) {
  const previous = gate ?? createGateStateV1({ nowMs });
  const windowId = peak?.windowId ?? 'UNKNOWN';
  const already = previous.peakPauseNotifiedFor === windowId;
  return Object.freeze({
    ...previous,
    pausedUntilMs: Math.max(Number(previous.pausedUntilMs ?? 0), Number(peak?.resumeAtMs ?? 0)) || null,
    pauseReason: 'PEAK_WINDOW_ACTIVE',
    pauseKind: 'PEAK',
    peakPauseNotifiedFor: windowId,
    peakPauseNotifiedAtIso: already ? previous.peakPauseNotifiedAtIso : new Date(nowMs).toISOString(),
    peakPauseNewNotification: !already,
    paidFallbackAllowed: false,
    updatedAtIso: new Date(nowMs).toISOString(),
    limits,
  });
}

/** DeepSeek 자격증명/승인 여부 — 값은 절대 출력하지 않고 존재와 승인 상태만 본다. */
export function inspectDeepSeekConfigV1(env = process.env) {
  const key = String(env?.DEEPSEEK_API_KEY ?? '').trim();
  const keyPresent = key.length > 0;
  const policy = resolveDualAiModelPolicy({ env: {} });
  const model = String(env?.DEEPSEEK_MODEL ?? '').trim() || APPROVED_USER_FUNDED_DEEPSEEK_MODELS[0];
  const tier = resolveModelTier('deepseek', model);
  const billingAck = String(env?.DEEPSEEK_BILLING_ACK ?? '').trim() === 'USER_FUNDED';
  return Object.freeze({
    provider: 'deepseek',
    keyPresent,
    model,
    tier,
    approvedModels: Object.freeze([...APPROVED_USER_FUNDED_DEEPSEEK_MODELS]),
    billingAckPresent: billingAck,
    endpointConfigured: Boolean(String(env?.DEEPSEEK_BASE_URL ?? '').trim()),
    registeredInFreeAllowlist: false, // 무료 등급 아님 — USER_FUNDED 등급으로 승인
    approvedAsUserFunded: tier === 'USER_FUNDED',
    approvalRequiredToEnable: !(keyPresent && tier === 'USER_FUNDED' && billingAck),
    geminiApproved: policy.geminiModelApproved,
    groqApproved: policy.groqModelApproved,
    paidFallbackAllowed: false,
  });
}
