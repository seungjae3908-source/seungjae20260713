/**
 * AI_DEV_LOOP_RUNNER_V1 — 위험도 분리형 무인 개발 루프 오케스트레이터(부작용은 주입된 deps 로만).
 *
 * 흐름(지시 2항):
 *   lease 획득 → 체크포인트/재개 판정 → (작업 선택) → 게이트(피크/한도) →
 *   위험도 분류 → [자동수정 가능] PLAN → PATCH(예산 상한) → TEST → REVIEW(Gemini+Groq) → RECORD → 다음 작업
 *                [승인 필요]   실행하지 않고 APPROVAL_WAITING 알림만
 *                [하드 블록]   실행 금지(위반 기록)
 *
 * 실패는 "작업 단위로만" 격리한다. 한 작업이 실패해도 루프는 남은 안전한 작업을 계속한다.
 * 429/한도 신호가 오면 즉시 멈추고 게이트에 백오프를 기록한다(유료 전환 절대 없음).
 *
 * 이 파일은 실제 셸/AI 를 직접 호출하지 않는다. 모든 실행은 deps 로 주입되며,
 * 기본 deps 는 "미구성"을 정직하게 반환한다(루프가 도는 것처럼 보이게 하지 않는다).
 */
import { classifyRiskV1, assertAutoFixAllowedV1, loadProtectedPathsV1 } from './risk-classifier.mjs';
import { decideDeepSeekRunV1, recordDeepSeekOutcomeV1, recordPeakPauseV1, inspectDeepSeekConfigV1, isRateLimitSignalV1, resolveLoopLimitsV1, LOOP_LIMITS_V1 } from './deepseek-gate.mjs';
import { evaluatePeakWindowV1, resolvePeakPolicyV1, kstIsoV1 } from './peak-window.mjs';
import {
  createCheckpointV1, readCheckpointV1, writeCheckpointV1, acquireLeaseV1, releaseLeaseV1,
  resumeDecisionV1, markResumedV1, advancePhaseV1, isolateTaskFailureV1, createLoopLedgerWriterV1,
} from './checkpoint-store.mjs';
import { evaluatePatchBudgetV1, scanHardGuardViolationsV1, assertSafetyInvariantsV1, SAFETY_INVARIANTS_V1 } from './safety-guard.mjs';
import { notifyV1, buildCrossReviewSummaryV1 } from './telegram-notify.mjs';
import { createDeepSeekPatchProvider, createDualReviewer } from './providers.mjs';
import { buildDiffPreviewV1, restoreOriginalsV1 } from './patch-executor.mjs';

export const LOOP_RUNNER_CONTRACT_V1 = 'ai-dev-loop-runner/v1';
export const RUN_STATUS_V1 = Object.freeze([
  'COMPLETED', 'PAUSED_PEAK', 'PAUSED_QUOTA', 'LEASE_HELD', 'DEEPSEEK_NOT_ENABLED',
  'APPROVAL_ONLY', 'FAILED_ISOLATED', 'BLOCKED_SAFETY', 'TASK_BUDGET_EXHAUSTED', 'TASK_EXHAUSTED',
  'ALREADY_DONE', 'DUPLICATE_RESUME', 'NO_CANDIDATE_TASK',
]);

/**
 * DeepSeek 어댑터. 키/모델 allowlist 확인만 하고, 실제 호출은 승인 전까지 비활성.
 * available=false 인 이유를 숨기지 않는다.
 */
export function createDeepSeekAdapterV1({ env = process.env, fetchImpl = globalThis.fetch, repoRoot = process.cwd() } = {}) {
  const provider = createDeepSeekPatchProvider({ env, fetchImpl, repoRoot });
  const config = inspectDeepSeekConfigV1(env);
  return Object.freeze({
    provider: 'deepseek',
    model: provider.model,
    tier: provider.tier,
    available: provider.available,
    reason: provider.reason,
    paidFallbackAllowed: false,
    config,
    proposePatch: (args) => provider.proposePatch(args),
  });
}

/** 기본 deps: 아무 것도 하지 않음을 명시적으로 반환한다(가짜 성공 금지). */
export function createUnavailableDepsV1({ reason = 'DEPS_NOT_INJECTED' } = {}) {
  const fail = async () => { const error = new Error(reason); error.code = reason; throw error; };
  return Object.freeze({
    deepseek: createDeepSeekAdapterV1({ env: {} }),
    applyPatch: fail,
    runTests: fail,
    reReview: async () => ({ gemini: { ok: false, errorCode: reason }, groq: { ok: false, errorCode: reason } }),
  });
}

function nowIso(ms) { return new Date(ms).toISOString(); }

function selectCandidateTasksV1({ queueItems = [], alreadyDone = [] }) {
  const doneIds = new Set(alreadyDone.map((entry) => (typeof entry === 'string' ? entry : entry?.taskId)));
  // 승인 필요 항목도 "후보"로 남긴다 — 후보에서 빼버리면 APPROVAL_WAITING 알림이 사라진다.
  // 실제 실행 차단은 아래 위험도 분류(approvalRequired) 단계에서 한다.
  return queueItems.filter((item) => item?.status === 'OPEN' && !doneIds.has(item?.id));
}

function priorityRank(priority) { return ({ P0: 0, P1: 1, P2: 2, P3: 3 })[priority] ?? 9; }

/**
 * 메인 실행.
 * @returns 루프 1회 실행 결과(체크포인트/원장/알림 결과 포함)
 */
export async function runAiDevLoopV1({
  repoRoot,
  stateRoot,
  nowMs = Date.now(),
  loopId = 'app-dev',
  owner = `ai-dev-loop:${process.pid}`,
  queueItems = [],
  limits = resolveLoopLimitsV1(),
  env = process.env,
  deps = createUnavailableDepsV1(),
  notify = true,
  notifyDryRun = true,
  leaseTtlMs = 30 * 60_000,
  maxTasksThisRun = null,
  // 피크 선제 정지는 기본 차단이지만, 운영자가 명시한 1회 예외는 사유와 함께 기록하고 진행한다.
  peakOverride = null,
  sender = null,
} = {}) {
  if (!stateRoot) throw new Error('STATE_ROOT_REQUIRED');
  assertSafetyInvariantsV1(SAFETY_INVARIANTS_V1);
  const ledgerWriter = createLoopLedgerWriterV1(stateRoot);
  const notifications = [];
  const notifyOnce = async (type, payload, crossReview = null) => {
    if (!notify) return null;
    const result = await notifyV1({ stateRoot, type, payload, nowMs, crossReview, env, dryRun: notifyDryRun, sender });
    notifications.push({ type, reason: result.reason, dedupeKey: result.message?.dedupeKey ?? null, sent: result.sent === true, deferred: result.deferred === true, errorCode: result.errorCode ?? null, channel: result.channel ?? null });
    return result;
  };

  // 1) lease — 동시 실행 차단
  const lease = acquireLeaseV1({ stateRoot, loopId, owner, ttlMs: leaseTtlMs, nowMs });
  if (!lease.acquired) {
    ledgerWriter.append({ event: 'LEASE_HELD', loopId, holder: lease.holder ?? null });
    return Object.freeze({
      contract: LOOP_RUNNER_CONTRACT_V1, status: 'LEASE_HELD', reason: lease.reason,
      holder: lease.holder ?? null, leaseUntilMs: lease.leaseUntilMs ?? null,
      tasksExecuted: [], tasksIsolated: [], notifications: Object.freeze(notifications),
      safety: SAFETY_INVARIANTS_V1,
    });
  }

  let checkpoint = readCheckpointV1(stateRoot, loopId) ?? createCheckpointV1({ loopId, nowMs });
  // 다음 후보 작업을 먼저 정해 재개 판정에 넘긴다(시도 소진은 같은 작업에만 적용).
  const candidateTasks = selectCandidateTasksV1({ queueItems, alreadyDone: checkpoint.completedTasks })
    .sort((a, b) => priorityRank(a.priority) - priorityRank(b.priority));
  // 후보 0건이면 실행할 안전한 작업이 없다는 사실을 명시 사유로 남긴다(조용한 COMPLETED 금지).
  if (candidateTasks.length === 0) {
    ledgerWriter.append({ event: 'NO_CANDIDATE_TASK', loopId, reason: 'NO_OPEN_CANDIDATE_TASK' });
    releaseLeaseV1({ stateRoot, loopId, owner });
    return Object.freeze({
      contract: LOOP_RUNNER_CONTRACT_V1, status: 'NO_CANDIDATE_TASK', loopId, nowKst: kstIsoV1(nowMs),
      tasksExecuted: [], tasksIsolated: [], tasksDeferred: [], aiCalls: 0, limits,
      deepseek: Object.freeze({ available: deps.deepseek?.available === true, reason: deps.deepseek?.reason ?? 'UNKNOWN' }),
      notifications: Object.freeze(notifications), safety: SAFETY_INVARIANTS_V1,
    });
  }

  const resume = resumeDecisionV1({ checkpoint, nowMs, owner, lease: lease.lease, limits, taskId: candidateTasks[0]?.id ?? null });
  ledgerWriter.append({ event: 'RESUME_DECISION', loopId, reason: resume.reason, phase: resume.phase });
  if (resume.reason === 'DUPLICATE_RESUME' || resume.reason === 'ALREADY_DONE' || resume.reason === 'EXHAUSTED') {
    releaseLeaseV1({ stateRoot, loopId, owner });
    const status = resume.reason === 'EXHAUSTED' ? 'TASK_EXHAUSTED' : resume.reason;
    return Object.freeze({
      contract: LOOP_RUNNER_CONTRACT_V1,
      status,
      reason: resume.reason, tasksExecuted: [], tasksIsolated: [],
      notifications: Object.freeze(notifications), safety: SAFETY_INVARIANTS_V1,
    });
  }
  if (resume.resume) checkpoint = markResumedV1({ checkpoint, nowMs, phase: resume.phase });
  writeCheckpointV1(stateRoot, checkpoint);

  const tasks = candidateTasks;
  const budget = Number(maxTasksThisRun ?? limits.maxTasksPerRun);
  const protectedSet = loadProtectedPathsV1({ repoRoot }).paths;

  await notifyOnce('LOOP_START', {
    detail: `대상 ${tasks.length}건 / 이번 실행 상한 ${budget}건`,
    dedupeKey: `LOOP_START:${nowIso(nowMs).slice(0, 13)}:${loopId}`,
  });

  const executed = [];
  const isolated = [];
  const deferred = [];
  let aiCalls = 0;
  let status = 'COMPLETED';
  const peakPolicy = resolvePeakPolicyV1(env);

  for (const task of tasks) {
    if (executed.length + isolated.length >= budget) { status = 'TASK_BUDGET_EXHAUSTED'; break; }

    // 1) 공급자 가용성 — 사용할 패치 생성기가 없으면 게이트를 논하지 않고 정직하게 멈춘다.
    //    (모델 승인/동의 문제는 게이트가, 공급자 자체가 없으면 여기서 구분한다.)
    if (!deps.deepseek?.available) {
      ledgerWriter.append({ event: 'DEEPSEEK_NOT_ENABLED', taskId: task.id, reason: deps.deepseek?.reason ?? 'UNKNOWN' });
      status = 'DEEPSEEK_NOT_ENABLED';
      break;
    }

    // 2) 게이트 — 피크/한도/모델
    const gateDecision = decideDeepSeekRunV1({
      nowMs, gate: checkpoint.gate ?? null, windows: peakPolicy.windows,
      bufferMinutes: peakPolicy.bufferMinutes, model: deps.deepseek?.model ?? null,
      remainingAiCalls: limits.maxAiCallsPerRun - aiCalls, env,
    });
    if (!gateDecision.run) {
      if (gateDecision.reason === 'PEAK_WINDOW_ACTIVE' && peakOverride && String(peakOverride.reason ?? '').trim()) {
        // 1회 예외: 사유가 있어야만 통과시키고, 원장/결과에 남긴다.
        // 기록만 하고 아래 차단 분기로 흘러가면 예외가 무효가 되므로, 사유가 있으면 게이트를 통과시킨다.
        ledgerWriter.append({ event: 'PEAK_OVERRIDE', windowId: gateDecision.peakWindowId, reason: String(peakOverride.reason).slice(0, 200), by: peakOverride.by ?? 'manual' });
        notifications.push({ type: 'PEAK_OVERRIDE', reason: 'PEAK_WINDOW_ACTIVE_OVERRIDDEN', windowId: gateDecision.peakWindowId });
        checkpoint = { ...checkpoint, status: 'PEAK_OVERRIDDEN', pausedUntilKst: null };
      } else if (gateDecision.reason === 'PEAK_WINDOW_ACTIVE') {
        const paused = recordPeakPauseV1({ gate: checkpoint.gate ?? null, nowMs, peak: evaluatePeakWindowV1({ nowMs, windows: peakPolicy.windows, bufferMinutes: peakPolicy.bufferMinutes }) });
        checkpoint = { ...checkpoint, gate: paused, status: 'PAUSED_PEAK', pausedUntilKst: gateDecision.resumeAtMs ? kstIsoV1(gateDecision.resumeAtMs) : null };
        writeCheckpointV1(stateRoot, checkpoint);
        await notifyOnce('PEAK_PAUSE', {
          reason: `피크 구간 선제 일시정지 (${gateDecision.peakWindowId})`,
          resumeAtKst: gateDecision.resumeAtMs ? kstIsoV1(gateDecision.resumeAtMs) : null,
          dedupeKey: `PEAK_PAUSE:${gateDecision.peakWindowId}:${nowIso(nowMs).slice(0, 10)}`,
        });
        ledgerWriter.append({ event: 'PEAK_PAUSE', windowId: gateDecision.peakWindowId, resumeAtMs: gateDecision.resumeAtMs });
        status = 'PAUSED_PEAK';
        break;
      } else {
      if (gateDecision.reason === 'QUOTA_PAUSED_UNTIL_RESET') {
        checkpoint = { ...checkpoint, status: 'PAUSED_QUOTA' };
        writeCheckpointV1(stateRoot, checkpoint);
        ledgerWriter.append({ event: 'QUOTA_PAUSE', resumeAtMs: gateDecision.resumeAtMs });
        await notifyOnce('FAILURE', {
          reason: `무료 한도 일시정지 (${gateDecision.resumeAtMs ? kstIsoV1(gateDecision.resumeAtMs) : 'UNKNOWN'} 재개)`,
          detail: '유료 전환 없음(paidFallbackAllowed=false)',
          dedupeKey: `QUOTA_PAUSE:${nowIso(nowMs).slice(0, 10)}`,
        });
        status = 'PAUSED_QUOTA';
        break;
      }
      status = 'BLOCKED_SAFETY';
      ledgerWriter.append({ event: 'GATE_BLOCKED', reason: gateDecision.reason, taskId: task.id });
      break;
      }
    }

    // 3) 위험도 분류 — 승인/하드블록은 실행하지 않는다
    const classification = classifyRiskV1({
      text: `${task.title ?? ''} ${(task.acceptance ?? []).join(' ')}`,
      files: task.evidenceRefs ?? [],
      symbols: task.symbols ?? [],
      categoryHint: task.riskClass ?? null,
      protectedSet,
    });
    if (classification.hardBlock) {
      isolated.push({ taskId: task.id, reason: 'HARD_BLOCK', detail: classification.reasons.filter((r) => r.startsWith('HARD_BLOCK')) });
      ledgerWriter.append({ event: 'TASK_HARD_BLOCKED', taskId: task.id, reasons: classification.reasons });
      await notifyOnce('FAILURE', { taskId: task.id, reason: '하드 블록 — 자동 실행 금지', dedupeKey: `HARD_BLOCK:${task.id}` });
      continue;
    }
    if (classification.approvalRequired) {
      ledgerWriter.append({ event: 'TASK_APPROVAL_WAITING', taskId: task.id, riskClasses: classification.riskClasses });
      await notifyOnce('APPROVAL_WAITING', {
        taskId: task.id,
        reason: `승인 필요(${classification.riskClasses.join(',')})`,
        dedupeKey: `APPROVAL_WAITING:${task.id}:${nowIso(nowMs).slice(0, 10)}`,
      });
      continue;
    }
    // 4) 작업 실행(단계별 체크포인트, 실패는 이 작업만)
    const attemptsCap = limits.maxAttemptsPerTask;
    const already = Number(checkpoint.taskAttempts?.[task.id] ?? 0);
    if (already >= attemptsCap) {
      isolated.push({ taskId: task.id, reason: 'ATTEMPTS_EXHAUSTED' });
      ledgerWriter.append({ event: 'TASK_EXHAUSTED', taskId: task.id, attempts: already });
      continue;
    }
    // 같은 작업을 짧은 간격으로 다시 집어들지 않는다(재시도 폭주 방지). 다른 작업은 계속한다.
    const lastAttemptAt = Number(checkpoint.taskLastAttemptAtMs?.[task.id] ?? 0);
    if (lastAttemptAt > 0 && nowMs - lastAttemptAt < limits.minResumeGapMs) {
      deferred.push({ taskId: task.id, reason: 'RETRY_TOO_SOON', lastAttemptAtMs: lastAttemptAt });
      ledgerWriter.append({ event: 'TASK_RETRY_TOO_SOON', taskId: task.id, lastAttemptAtMs: lastAttemptAt, gapMs: nowMs - lastAttemptAt });
      continue;
    }

    let taskFailure = null;
    let appliedPatchResult = null;
    try {
      assertAutoFixAllowedV1({ finding: { text: `${task.title ?? ''}`, files: task.evidenceRefs ?? [], symbols: task.symbols ?? [], classification } });
      checkpoint = { ...advancePhaseV1({ checkpoint, phase: 'PLAN', nowMs }), taskId: task.id, attempt: already + 1, startedAtIso: checkpoint.startedAtIso ?? nowIso(nowMs) };
      writeCheckpointV1(stateRoot, checkpoint);

      const patch = await deps.deepseek.proposePatch({ task, limits });
      aiCalls += 1;
      checkpoint = { ...checkpoint, aiCalls: Number(checkpoint.aiCalls ?? 0) + 1 };
      const guard = scanHardGuardViolationsV1({ texts: [patch?.diffText ?? '', ...(patch?.commands ?? [])] });
      if (!guard.allowed) throw Object.assign(new Error(`HARD_GUARD_VIOLATION:${guard.violations.map((v) => v.id).join(',')}`), { code: 'HARD_GUARD_VIOLATION' });
      const patchBudget = evaluatePatchBudgetV1({ files: patch?.files ?? [], changedLines: patch?.changedLines ?? 0, limits });
      if (!patchBudget.allowed) {
        throw Object.assign(new Error(`PATCH_BUDGET_EXCEEDED:${patchBudget.violations.map((v) => v.id).join(',')}`), { code: 'PATCH_BUDGET_EXCEEDED' });
      }
      checkpoint = advancePhaseV1({ checkpoint, phase: 'PATCH', nowMs });
      writeCheckpointV1(stateRoot, checkpoint);
      const applied = await deps.applyPatch({ task, patch, repoRoot });
      appliedPatchResult = applied ?? null;
      const diffPreview = (applied?.originals ?? []).map((entry) => {
        const next = (patch.files ?? []).find((file) => file.path === entry.path)?.content ?? '';
        return buildDiffPreviewV1({ before: entry.before, after: next, path: entry.path });
      }).join('\n');

      checkpoint = advancePhaseV1({ checkpoint, phase: 'TEST', nowMs });
      writeCheckpointV1(stateRoot, checkpoint);
      const testResult = await deps.runTests({ task, repoRoot });
      if (testResult?.ok !== true) throw Object.assign(new Error(`TEST_FAILED:${testResult?.reason ?? 'UNKNOWN'}`), { code: 'TEST_FAILED', rateLimited: isRateLimitSignalV1(testResult?.reason) });

      checkpoint = advancePhaseV1({ checkpoint, phase: 'REVIEW', nowMs });
      writeCheckpointV1(stateRoot, checkpoint);
      const review = await deps.reReview({ task, patch, testResult, diffPreview });
      const reviewAiCalls = Number(review?.aiCallCount ?? 0);
      aiCalls += reviewAiCalls;
      checkpoint = { ...checkpoint, aiCalls: Number(checkpoint.aiCalls ?? 0) + reviewAiCalls };
      // DeepSeek 자기 승인 금지: 검토 leg 는 반드시 gemini/groq 여야 한다(패치 생성자와 분리).
      for (const [legName, leg] of [['gemini', review?.gemini], ['groq', review?.groq]]) {
        const vendor = `${leg?.provider ?? ''} ${leg?.model ?? ''}`;
        if (/deepseek/iu.test(vendor)) {
          throw Object.assign(new Error(`SELF_REVIEW_FORBIDDEN:${legName}:${String(leg?.model ?? '').slice(0, 40)}`), { code: 'SELF_REVIEW_FORBIDDEN' });
        }
      }
      const summary = buildCrossReviewSummaryV1({ gemini: review?.gemini ?? null, groq: review?.groq ?? null, taskId: task.id });
      // 엄격 계약: AGREED 만 자동 완료. CONFLICTING 은 양측 의견을 남기고 완료 금지.
      if (summary.verdict === 'CONFLICTING') {
        throw Object.assign(new Error(`CROSS_REVIEW_CONFLICTING:${summary.conflictDetail ?? ''}`), {
          code: 'CROSS_REVIEW_CONFLICTING',
          opinions: summary.opinions,
          conflictDetail: summary.conflictDetail,
        });
      }
      if (summary.verdict !== 'AGREED') {
        // 검토 누락·실패는 "통과"가 아니다. 작업을 완료로 기록하지 않는다.
        throw Object.assign(new Error(`REVIEW_INCOMPLETE:${summary.label}`), { code: 'REVIEW_INCOMPLETE' });
      }

      checkpoint = advancePhaseV1({ checkpoint, phase: 'RECORD', nowMs });
      const nextCheckpoint = {
        ...checkpoint,
        phase: 'DONE',
        phaseIndex: 4,
        status: 'RUNNING',
        completedTasks: [...(checkpoint.completedTasks ?? []), { taskId: task.id, atIso: nowIso(nowMs), crossReview: summary.agreement }],
        taskAttempts: { ...(checkpoint.taskAttempts ?? {}), [task.id]: already + 1 },
        taskLastAttemptAtMs: { ...(checkpoint.taskLastAttemptAtMs ?? {}), [task.id]: nowMs },
        gate: recordDeepSeekOutcomeV1({ gate: checkpoint.gate ?? null, nowMs, outcome: 'OK', rateLimited: false }),
      };
      checkpoint = nextCheckpoint;
      writeCheckpointV1(stateRoot, checkpoint);
      ledgerWriter.append({ event: 'TASK_DONE', taskId: task.id, crossReview: summary.agreement });
      executed.push({ taskId: task.id, crossReview: summary.agreement, label: summary.label });
      await notifyOnce('STAGE_COMPLETE', { taskId: task.id, reason: '테스트 통과 + 교차검토 확인' }, summary);
    } catch (error) {
      taskFailure = { taskId: task.id, errorCode: String(error?.code ?? 'UNKNOWN'), message: String(error?.message ?? '').slice(0, 200) };
      // 교차검토 충돌은 양측 의견을 실패 기록에 남긴다(조용한 완료 금지).
      if (error?.conflictDetail) taskFailure.conflictDetail = String(error.conflictDetail).slice(0, 300);
      if (error?.opinions) taskFailure.opinions = error.opinions;
      const rateLimited = error?.rateLimited === true || isRateLimitSignalV1(error?.message) || isRateLimitSignalV1(error?.code);
      // 패치가 이미 적용된 뒤 실패(테스트/검토/명령 거부)했다면 원본으로 되돌린다 — 미검증 코드를 작업 트리에 남기지 않는다.
      let rollback = null;
      // 적용 호출 자체가 중간에 실패(문법검사/부분 쓰기)한 경우에도 실행기가 실어 보낸 원본으로 복원한다.
      const patchOriginals = Array.isArray(appliedPatchResult?.originals) && appliedPatchResult.originals.length > 0
        ? appliedPatchResult.originals
        : (Array.isArray(error?.originals) ? error.originals : []);
      if (patchOriginals.length > 0) {
        try {
          rollback = typeof deps.restorePatch === 'function'
            ? await deps.restorePatch({ task, applied: appliedPatchResult ?? { originals: patchOriginals }, repoRoot })
            : restoreOriginalsV1({ originals: patchOriginals });
        } catch (restoreError) {
          rollback = { attempted: patchOriginals.length, restored: [], failed: [{ path: '*', reason: String(restoreError?.code ?? restoreError?.message ?? 'RESTORE_FAILED').slice(0, 120) }] };
        }
        rollback = { ...(rollback ?? {}), atIso: nowIso(nowMs), errorCode: taskFailure.errorCode, restoredOk: (rollback?.failed ?? []).length === 0 };
      }
      checkpoint = isolateTaskFailureV1({ checkpoint, taskId: task.id, errorCode: taskFailure.errorCode, errorMessage: taskFailure.message, nowMs });
      checkpoint = {
        ...checkpoint,
        ...(rollback ? { patchRollbacks: { ...(checkpoint.patchRollbacks ?? {}), [task.id]: rollback } } : {}),
        taskAttempts: { ...(checkpoint.taskAttempts ?? {}), [task.id]: already + 1 },
        taskLastAttemptAtMs: { ...(checkpoint.taskLastAttemptAtMs ?? {}), [task.id]: nowMs },
        gate: recordDeepSeekOutcomeV1({ gate: checkpoint.gate ?? null, nowMs, outcome: taskFailure.errorCode, rateLimited }),
      };
      writeCheckpointV1(stateRoot, checkpoint);
      isolated.push(taskFailure);
      if (rollback) {
        ledgerWriter.append({ event: rollback.restoredOk ? 'TASK_PATCH_ROLLED_BACK' : 'TASK_PATCH_ROLLBACK_FAILED', taskId: task.id, errorCode: taskFailure.errorCode, restored: rollback.restored, failed: rollback.failed });
      }
      ledgerWriter.append({ event: 'TASK_ISOLATED_FAILURE', ...taskFailure, rateLimited });
      await notifyOnce(rateLimited ? 'FAILURE' : 'FAILURE', {
        taskId: task.id,
        reason: `${taskFailure.errorCode}${rateLimited ? ' (무료 한도/429 — 즉시 중단, 유료 전환 없음)' : ''}`,
        dedupeKey: `FAILURE:${task.id}:${taskFailure.errorCode}:${nowIso(nowMs).slice(0, 10)}`,
      });
      if (rateLimited) {
        status = 'PAUSED_QUOTA';
        break;
      }
      // 실패 격리: 다음 작업은 계속 진행한다.
      continue;
    }
  }

  checkpoint = { ...checkpoint, status: checkpoint.status === 'FAILED_ISOLATED' && executed.length > 0 ? checkpoint.status : checkpoint.status };
  writeCheckpointV1(stateRoot, checkpoint);
  releaseLeaseV1({ stateRoot, loopId, owner });

  return Object.freeze({
    contract: LOOP_RUNNER_CONTRACT_V1,
    status,
    loopId,
    nowKst: kstIsoV1(nowMs),
    tasksExecuted: Object.freeze(executed),
    tasksIsolated: Object.freeze(isolated),
    tasksDeferred: Object.freeze(deferred),
    aiCalls,
    limits,
    deepseek: Object.freeze({ available: deps.deepseek?.available === true, reason: deps.deepseek?.reason ?? 'UNKNOWN' }),
    notifications: Object.freeze(notifications),
    safety: SAFETY_INVARIANTS_V1,
  });
}

export { LOOP_LIMITS_V1 };
