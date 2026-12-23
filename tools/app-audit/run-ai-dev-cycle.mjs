#!/usr/bin/env node
/**
 * run-ai-dev-cycle.mjs — 무인 개발 사이클 실행기.
 *
 * ROUND 91 변경(중단 원인 제거):
 *   - 기존: 사이클 1회 실행 후 프로세스 종료 → 다음 작업을 아무도 호출하지 않아 연속 개발이 끊겼다.
 *   - 이후: --continuous 로 사이클을 반복한다. 작업 1건이 DONE 이 되면 같은 프로세스가
 *           다음 OPEN 작업을 스스로 선택해 계속 실행한다(사용자 명령 불필요).
 *   - 프로세스가 kill 되어도 다음 시작 시 유령 lease 를 회수하고 체크포인트에서 재개한다.
 *   - 실패는 작업 단위로 격리하고, 후보가 없으면 명시적 종료 사유를 남긴다(조용한 정지 금지).
 *
 * 사용:
 *   node tools/app-audit/run-ai-dev-cycle.mjs                        # 1회(기존 동작)
 *   node tools/app-audit/run-ai-dev-cycle.mjs --continuous           # 연속(다음 작업 자동)
 *   node tools/app-audit/run-ai-dev-cycle.mjs --continuous --queue docs/app-audit-next-queue.round91-rehearsal.json --max-tasks 1
 *
 * 안전:
 *   - 비보호(approvalRequired=false) OPEN 항목만 실행한다.
 *   - DeepSeek 키는 /root/.config/goose/secrets.yaml 에서 읽어 프로세스 env 로만 전달한다(출력 없음).
 *   - Gemini/Groq 키는 /etc/investment-research/research-providers.env 에서 읽는다(출력 없음).
 *   - 기본 알림은 dry-run, --live 일 때만 실발송.
 *   - 유료 모델 전환 금지(paidFallbackAllowed=false).
 */
import { existsSync, readFileSync, mkdirSync, chownSync, chmodSync, writeFileSync, appendFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { readQueueDocSync, queuePathIn, planCompletionV1, planMergeV1, writeJsonAtomicV1 } from './lib/ai-dev-loop/queue-merge-writer.mjs';
import { runAiDevLoopV1, createDeepSeekAdapterV1 } from './lib/ai-dev-loop/loop-runner.mjs';
import { createPatchExecutorV1 } from './lib/ai-dev-loop/patch-executor.mjs';
import { verifiableCommandOf } from './lib/ai-dev-loop/task-verifiability.mjs';
import { reviewReportToTaskSpecsV1 } from './lib/ai-dev-loop/review-to-task.mjs';
import { stageReviewTasksV1 } from './lib/ai-dev-loop/review-task-staging.mjs';
import { createDualReviewer } from './lib/ai-dev-loop/providers.mjs';
import { resolveLoopLimitsV1, LOOP_LIMITS_V1 } from './lib/ai-dev-loop/deepseek-gate.mjs';
import { scanKeyLeaksV1, SAFETY_INVARIANTS_V1, snapshotProtectedFilesV1, compareProtectedSnapshotsV1 } from './lib/ai-dev-loop/safety-guard.mjs';
import { readCheckpointV1, reclaimStaleLeaseV1, writeCheckpointV1 } from './lib/ai-dev-loop/checkpoint-store.mjs';
import { isHeld, isStopped, recordStopped } from './gateway-control/state-store.mjs';
import { registerWorker, updateWorkerPhase } from './gateway-control/worker-registry.mjs';
import { readPendingDirectives, acknowledgeDirectives, priorityOverrides } from './gateway-control/directive-inbox.mjs';

const REPO = resolve(dirname(new URL(import.meta.url).pathname), '../..');
const argv = process.argv.slice(2);
const argValue = (flag, fallback = null) => {
  const index = argv.indexOf(flag);
  return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback;
};
const hasFlag = (flag) => argv.includes(flag);

function parseEnvFile(path) {
  if (!existsSync(path)) return {};
  const out = {};
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/u)) {
    const match = /^([A-Z0-9_]+)=(.*)$/u.exec(line.trim());
    if (match) out[match[1]] = match[2].replace(/^"|"$/gu, '');
  }
  return out;
}

/** DeepSeek 키는 goose secrets 에서 읽는다. 값은 절대 출력하지 않는다. */
function loadDeepSeekKey() {
  const path = '/root/.config/goose/secrets.yaml';
  if (!existsSync(path)) return null;
  const keys = {};
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/u)) {
    const match = /^\s*([A-Z0-9_]+)\s*:\s*(.+?)\s*$/u.exec(line);
    if (match && match[1].includes('DEEPSEEK')) keys[match[1]] = match[2].replace(/^["']|["']$/gu, '');
  }
  return keys.DEEPSEEK_API_KEY || keys.CUSTOM_DEEPSEEK_API_KEY || null;
}

const STATE_ROOT = argValue('--state-root', '/var/lib/investment-research-production');
const QUEUE_PATH = resolve(REPO, argValue('--queue', queuePathIn(REPO)));
// AI 검토 지적 → 작업 명세는 큐에 직접 쓰지 않고 승인 대기 파일로 스테이징한다.
const REVIEW_TASK_STAGING_PATH = resolve(REPO, 'docs/app-audit-review-tasks.pending.json');
const peakOverrideReason = argValue('--peak-override', null);
const taskId = argValue('--task');
const liveNotify = hasFlag('--live');
const continuous = hasFlag('--continuous');
const maxCycles = Math.max(1, Number(argValue('--max-cycles', '20')) || 20);
const cycleSleepMs = Math.max(0, Number(argValue('--sleep-ms', '1500')) || 0);
const maxAiCallsTotal = Math.max(1, Number(argValue('--max-ai-calls-total', '18')) || 18);
const replenishEnabled = !hasFlag('--no-replenish');
const completionRound = Number(argValue('--round', '91'));
const maxChangedLines = Number(argValue('--max-lines', '80'));
const maxTasksPerCycle = Number(argValue('--max-tasks', String(LOOP_LIMITS_V1.maxTasksPerRun)));

const stateDir = resolve(STATE_ROOT, 'ai-dev-loop');
mkdirSync(stateDir, { recursive: true, mode: 0o700 });
try { chownSync(stateDir, 997, 997); chmodSync(stateDir, 0o700); } catch { /* root only */ }

const continuousLogPath = resolve(stateDir, 'continuous.jsonl');
const owner = `${continuous ? 'continuous' : 'manual-cycle'}:${process.pid}`;

function appendContinuous(entry) {
  try {
    appendFileSync(continuousLogPath, `${JSON.stringify({ atIso: new Date().toISOString(), owner, ...entry })}\n`, { mode: 0o600 });
    chmodSync(continuousLogPath, 0o600);
  } catch { /* 로그 실패가 루프를 죽이지 않는다 */ }
}

/* ── 제어 평면 연동(ROUND 92-GW): 자기 등록 · 중단 요청 · 신호 처리 ──────────
 * 이 워커는 텔레그램 Gateway 와 분리된 프로세스다. /stop 은 이 프로세스와 자손만 죽이고,
 * 죽기 전에 STOPPED 를 디스크에 남겨 재시작 후 자동 재개를 막는다. */
const WORKER_TASK_ID = `WORKER-${process.pid}`;
const CHECKPOINT_STATE_PATH = resolve(stateDir, 'app-dev.checkpoint.json');
let stopRequestedBySignal = false;

registerWorker({
  stateRoot: STATE_ROOT,
  loopId: 'app-dev',
  taskId: WORKER_TASK_ID,
  role: 'worker',
  supervisor: false,
  goal: 'AI 개발 루프(연속 실행)',
  model: 'deepseek-flash',
  phase: 'STARTING',
  checkpointPath: CHECKPOINT_STATE_PATH,
});

/** 중단 확정: 체크포인트는 보존하고 상태만 STOPPED 로 남긴다(코드/큐/깃 삭제 없음). */
function finalizeStop(exitReason, extra = {}) {
  const cp = readCheckpointV1(STATE_ROOT, 'app-dev');
  try {
    if (cp && cp.status !== 'DONE') writeCheckpointV1(STATE_ROOT, { ...cp, status: 'STOPPED' });
  } catch { /* 체크포인트 쓰기 실패가 종료를 막지 않는다 */ }
  try {
    recordStopped(STATE_ROOT, {
      loopId: 'app-dev',
      reason: exitReason,
      by: `worker:${process.pid}`,
      taskId: cp?.taskId ?? null,
      phase: cp?.phase ?? null,
      checkpointPath: CHECKPOINT_STATE_PATH,
    });
  } catch { /* ignore */ }
  try { updateWorkerPhase(STATE_ROOT, { taskId: WORKER_TASK_ID, phase: cp?.phase ?? 'STOPPED', currentTaskId: cp?.taskId ?? null }); } catch { /* ignore */ }
  appendContinuous({ event: 'WORKER_STOPPED', exitReason, workerPid: process.pid, taskId: cp?.taskId ?? null, phase: cp?.phase ?? null, ...extra });
  try {
    writeJsonAtomic(resolve(stateDir, 'continuous-last-run.json'), {
      contract: 'ai-dev-loop-continuous-run/v1',
      continuous,
      exitReason,
      workerPid: process.pid,
      stoppedAtIso: new Date().toISOString(),
      checkpointTaskId: cp?.taskId ?? null,
      checkpointPhase: cp?.phase ?? null,
      stateDir,
      ...extra,
    }, { mode: 0o600 });
  } catch { /* ignore */ }
}

/** SIGTERM/SIGINT = 사용자 중단. 진행 중인 DeepSeek HTTP 요청은 프로세스 종료와 함께 취소된다. */
function handleStopSignal(signal) {
  if (stopRequestedBySignal) return;
  stopRequestedBySignal = true;
  try { finalizeStop(`SIGNAL_${signal}`, { signal }); } catch { /* ignore */ }
  process.exit(0);
}
process.on('SIGTERM', () => handleStopSignal('SIGTERM'));
process.on('SIGINT', () => handleStopSignal('SIGINT'));

/** 실발송 경로. RESEARCH_OPS_TELEGRAM_* 설정이 무효일 때를 대비한 주입 sender. */
function createInjectedSender() {
  const apiEnv = parseEnvFile(resolve(REPO, 'api-server/.env'));
  const token = String(apiEnv.TELEGRAM_BOT_TOKEN ?? '').trim();
  const chatId = String(apiEnv.TELEGRAM_RESEARCH_CHAT_ID ?? '').trim();
  if (!token || !chatId) return null;
  const threadId = String(apiEnv.TELEGRAM_RESEARCH_THREAD_ID ?? '1635').trim();
  const post = async (body) => {
    const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    const json = await response.json().catch(() => null);
    return { ok: response.ok && json?.ok === true, status: response.status, description: String(json?.description ?? '').slice(0, 120) };
  };
  return async (text) => {
    const base = { chat_id: chatId, text, disable_web_page_preview: true };
    let result = await post({ ...base, ...(threadId && Number(threadId) > 0 ? { message_thread_id: Number(threadId) } : {}) });
    if (!result.ok && /thread|topic/iu.test(result.description)) result = await post(base);
    if (!result.ok) {
      const error = new Error(`TELEGRAM_SEND_FAILED:${result.status}${result.description ? `:${result.description}` : ''}`);
      error.code = 'TELEGRAM_SEND_FAILED';
      throw error;
    }
    return true;
  };
}

const researchProviders = parseEnvFile('/etc/investment-research/research-providers.env');
const researchOps = parseEnvFile('/etc/investment-research/research-production.env');
const deepseekKey = loadDeepSeekKey();

const env = {
  ...process.env,
  ...researchProviders,
  ...researchOps,
  DEEPSEEK_MODEL: 'deepseek-flash',
  DEEPSEEK_BILLING_ACK: 'USER_FUNDED',
  AI_DEV_LOOP_DEEPSEEK_ENABLED: 'true',
  AI_DEV_LOOP_NOTIFY_MODE: liveNotify ? 'LIVE' : 'DRY_RUN',
};
if (deepseekKey) env.DEEPSEEK_API_KEY = deepseekKey;

const baseLimits = resolveLoopLimitsV1(env);
const limits = {
  ...baseLimits,
  maxTasksPerRun: Number.isSafeInteger(maxTasksPerCycle) && maxTasksPerCycle > 0 ? maxTasksPerCycle : baseLimits.maxTasksPerRun,
  maxAttemptsPerTask: Number(argValue('--max-attempts', String(baseLimits.maxAttemptsPerTask))),
  maxFilesPerTask: Number(argValue('--max-files', String(baseLimits.maxFilesPerTask))),
  maxChangedLinesPerTask: maxChangedLines,
  maxAiCallsPerRun: Number(argValue('--max-ai-calls', '6')),
};

const adapter = createDeepSeekAdapterV1({ env, repoRoot: REPO });
const executor = createPatchExecutorV1({ repoRoot: REPO, limits, env });
const reviewer = createDualReviewer({ env });
const sender = liveNotify ? createInjectedSender() : null;

/** 작업별 대상 파일 세트(존재하는 파일만, 경로 이스케이프 없음). */
function filesFor(taskArg) {
  const seen = new Set();
  const files = [];
  for (const ref of taskArg?.evidenceRefs ?? []) {
    const path = String(ref).split('#')[0];
    if (!path || seen.has(path)) continue;
    const absolute = resolve(REPO, path);
    if (!absolute.startsWith(REPO) || !existsSync(absolute)) continue;
    seen.add(path);
    files.push({ path, content: readFileSync(absolute, 'utf8') });
  }
  return files;
}

function loadQueueDoc() {
  return readQueueDocSync(QUEUE_PATH).doc;
}

/**
 * "지금 실행 가능한" 작업 수. 완료/시도소진/쿨다운 대기 작업은 제외한다
 * — 이 계산이 틀리면 연속 루프가 같은 실패 작업을 무한 재시도한다.
 */
function countRunnableTasks(doc, checkpoint, nowMs = Date.now()) {
  const done = new Set((checkpoint?.completedTasks ?? []).map((entry) => (typeof entry === 'string' ? entry : entry?.taskId)));
  const attempts = checkpoint?.taskAttempts ?? {};
  const lastAttempt = checkpoint?.taskLastAttemptAtMs ?? {};
  const runnable = [];
  for (const item of doc.nextQueue ?? []) {
    if (item?.status !== 'OPEN' || item?.approvalRequired !== false) continue;
    // 검증 명령이 없는 작업은 실행기가 AI 를 호출해도 통과 판정이 불가능하다(시도/비용만 소모).
    if (!verifiableCommandOf(item).ok) continue;
    if (done.has(item.id)) continue;
    if (Number(attempts[item.id] ?? 0) >= Number(limits.maxAttemptsPerTask)) continue;
    const last = Number(lastAttempt[item.id] ?? 0);
    if (last > 0 && nowMs - last < Number(baseLimits.minResumeGapMs)) continue;
    runnable.push(item.id);
  }
  return runnable;
}

/**
 * OPEN 실행 가능 작업이 0건일 때 앱 전체 미완성 항목을 조사해 큐에 새 작업을 만든다.
 * 여기서 만드는 작업은 approvalRequired=true(사람 검토 필요)로 넣어, 위험한 자동 실행을 막는다.
 */
function replenishQueue() {
  const checkpointPath = resolve(REPO, 'docs/app-audit-checkpoint.json');
  if (!existsSync(checkpointPath)) return { added: 0, reason: 'CHECKPOINT_MISSING' };
  let checkpoint = null;
  try { checkpoint = JSON.parse(readFileSync(checkpointPath, 'utf8')); } catch { return { added: 0, reason: 'CHECKPOINT_UNREADABLE' }; }
  const remaining = Array.isArray(checkpoint?.remainingTasks) ? checkpoint.remainingTasks : [];
  if (remaining.length === 0) return { added: 0, reason: 'NO_REMAINING_TASKS' };
  const doc = loadQueueDoc();
  const known = new Set((doc.nextQueue ?? []).map((item) => String(item.title).trim().toLowerCase()));
  const incoming = [];
  for (const raw of remaining) {
    const title = typeof raw === 'string' ? raw : String(raw?.title ?? '');
    if (!title.trim() || known.has(title.trim().toLowerCase())) continue;
    incoming.push({
      id: `AUTO-R91-${String(incoming.length + 1).padStart(2, '0')}-${title.replace(/[^0-9A-Za-z가-힣]+/gu, '-').slice(0, 28).replace(/^-|-$/gu, '')}`,
      title: title.slice(0, 160),
      priority: 'P3',
      status: 'OPEN',
      approvalRequired: true,
      approvalReason: '연속 실행기가 앱 미완성 목록에서 자동 등록한 항목 — 범위/위험 검토 후 실행',
      acceptance: ['자동 등록 항목: 실행 전에 수용 기준을 구체화한다'],
      evidenceRefs: ['docs/app-audit-checkpoint.json'],
      addedRound: completionRound,
    });
    if (incoming.length >= 3) break;
  }
  if (incoming.length === 0) return { added: 0, reason: 'ALL_ALREADY_QUEUED' };
  const plan = planMergeV1({ doc, incoming, round: completionRound, source: 'continuous-replenish' });
  if (!plan.allowed) return { added: 0, reason: `PLAN_REFUSED:${(plan.errors ?? []).join(',')}` };
  writeJsonAtomicV1(QUEUE_PATH, plan.newDoc);
  return { added: plan.added?.length ?? 0, reason: 'ADDED', ids: (plan.added ?? []).map((item) => item.id) };
}

/** 사이클 1회. 실패해도 던지지 않고 상태로 보고한다. */
async function runCycle(cycleIndex, aiCallsRemaining) {
  // 프로세스가 죽어 남은 유령 lease 를 회수한다(재시작 복구). 살아있는 소유자는 건드리지 않는다.
  const reclaim = reclaimStaleLeaseV1({ stateRoot: STATE_ROOT, loopId: 'app-dev' });
  if (reclaim.reclaimed) appendContinuous({ event: 'LEASE_RECLAIMED', cycle: cycleIndex, ...reclaim });

  const doc = loadQueueDoc();
  // --task 미지정 = 큐의 비보호 OPEN 항목 전체를 후보로 넘긴다(실행기가 우선순위로 고른다).
  const openRunnable = doc.nextQueue.filter((item) => item.status === 'OPEN' && item.approvalRequired === false);
  const unverifiable = openRunnable.filter((item) => !verifiableCommandOf(item).ok).map((item) => ({ id: item.id, reason: verifiableCommandOf(item).reason }));
  let queueItems = openRunnable.filter((item) => verifiableCommandOf(item).ok);
  // 대화 흐름이 남긴 우선순위 지시를 실제 작업 선택에 반영한다(큐 문서는 건드리지 않는다).
  const overrides = priorityOverrides(STATE_ROOT);
  if (overrides.size > 0) {
    queueItems = [...queueItems].sort((a, b) => {
      const ra = overrides.has(a.id) ? overrides.get(a.id) : 999;
      const rb = overrides.has(b.id) ? overrides.get(b.id) : 999;
      if (ra !== rb) return ra - rb;
      return 0;
    });
  }
  if (unverifiable.length > 0) appendContinuous({ event: 'TASKS_NOT_VERIFIABLE', cycle: cycleIndex, tasks: unverifiable });
  let singleTask = null;
  if (taskId) {
    singleTask = doc.nextQueue.find((item) => item.id === taskId) ?? null;
    if (!singleTask) return { status: 'TASK_NOT_FOUND', tasksExecuted: [], tasksIsolated: [], aiCalls: 0 };
    queueItems = [singleTask];
  }

  const cycleLimits = { ...limits, maxAiCallsPerRun: Math.max(1, Math.min(limits.maxAiCallsPerRun, aiCallsRemaining)) };
  const before = snapshotProtectedFilesV1({ repoRoot: REPO });
  let result;
  try {
    result = await runAiDevLoopV1({
      repoRoot: REPO,
      stateRoot: STATE_ROOT,
      loopId: 'app-dev',
      owner,
      queueItems,
      limits: cycleLimits,
      env,
      deps: {
        deepseek: {
          ...adapter,
          proposePatch: (args) => adapter.proposePatch({ ...args, files: filesFor(args?.task ?? singleTask) }),
        },
        applyPatch: (args) => executor.applyPatch(args),
        runTests: (args) => executor.runTests({ ...args, task: { ...args.task, runCommand: args?.task?.runCommand ?? singleTask?.runCommand ?? null } }),
        reReview: async ({ task: taskArg, patch, testResult, diffPreview }) => {
          const review = await reviewer.reReview({ task: taskArg, patch, testResult, diffPreview });
          // 검토 단계 실패는 조용히 넘기지 않는다 — 어느 leg 가 왜 실패했는지 원장에 남긴다.
          appendContinuous({
            event: 'CROSS_REVIEW',
            taskId: taskArg?.id ?? null,
            gemini: { ok: review?.gemini?.ok === true, decision: review?.gemini?.decision ?? null, errorCode: review?.gemini?.errorCode ?? null, model: review?.gemini?.model ?? null },
            groq: { ok: review?.groq?.ok === true, decision: review?.groq?.decision ?? null, errorCode: review?.groq?.errorCode ?? null, model: review?.groq?.model ?? null },
          });
          // 지적(REJECT/NEEDS_FIX/PILOT/leg 실패)을 승인 대기 작업으로 변환한다.
          // 큐 직접 쓰기 금지: 오퍼레이터가 승인해야 실행 후보가 된다.
          try {
            const specs = reviewReportToTaskSpecsV1({
              taskId: taskArg?.id ?? null,
              review: { ...review, files: (patch?.files ?? []).map((file) => file.path) },
            });
            if (specs.tasks.length > 0) {
              const queueDoc = loadQueueDoc();
              const queueKeys = queueDoc.nextQueue.map((item) => item?.dedupeKey).filter(Boolean);
              const staged = await stageReviewTasksV1({ filePath: REVIEW_TASK_STAGING_PATH, specs: specs.tasks, queueKeys });
              appendContinuous({
                event: 'REVIEW_TASKS_STAGED',
                taskId: taskArg?.id ?? null,
                added: staged.added.map((spec) => spec.id),
                skipped: staged.skipped.length,
                file: REVIEW_TASK_STAGING_PATH.replace(`${REPO}/`, ''),
              });
            }
          } catch (error) {
            appendContinuous({ event: 'REVIEW_TASKS_STAGING_FAILED', taskId: taskArg?.id ?? null, errorCode: String(error?.message ?? 'UNKNOWN').slice(0, 160) });
          }
          return review;
        },
      },
      notify: true,
      notifyDryRun: !liveNotify,
      sender,
      peakOverride: peakOverrideReason ? { reason: peakOverrideReason, by: owner } : null,
    });
  } catch (error) {
    // 루프 자체 예외(파일 손상·예상외)도 프로세스를 죽이지 않는다 — 다음 사이클에서 재시도.
    appendContinuous({ event: 'CYCLE_THREW', cycle: cycleIndex, errorCode: String(error?.code ?? 'UNKNOWN'), message: String(error?.message ?? '').slice(0, 200) });
    return { status: 'CYCLE_THREW', errorCode: String(error?.code ?? 'UNKNOWN'), tasksExecuted: [], tasksIsolated: [], aiCalls: 0 };
  }
  const after = snapshotProtectedFilesV1({ repoRoot: REPO });
  const protection = compareProtectedSnapshotsV1({ before, after });

  // 완료 작업은 승인된 큐 병합 경로(planCompletionV1)로만 DONE 으로 바꾼다.
  for (const entry of result.tasksExecuted ?? []) {
    let currentDoc = loadQueueDoc();
    const plan = planCompletionV1({
      doc: currentDoc,
      id: entry.taskId,
      status: 'DONE',
      completionRound,
      resolution: `DeepSeek unified diff 패치 적용 → 테스트 통과 → Gemini+Groq 교차검토 ${entry.crossReview ?? 'UNKNOWN'} → 체크포인트/원장 기록(라운드 ${completionRound}).`,
      completionEvidence: [`run-ai-dev-cycle:${new Date().toISOString()}`, `crossReview:${entry.crossReview ?? 'UNKNOWN'}`, `continuousCycle:${cycleIndex}`],
    });
    if (plan.allowed) {
      writeJsonAtomicV1(QUEUE_PATH, plan.newDoc);
      appendContinuous({ event: 'QUEUE_COMPLETION', cycle: cycleIndex, taskId: entry.taskId, counts: plan.newDoc.counts });
    } else {
      appendContinuous({ event: 'QUEUE_COMPLETION_SKIPPED', cycle: cycleIndex, taskId: entry.taskId, errors: plan.errors });
    }
  }

  const summary = {
    contract: 'ai-dev-loop-cycle-run/v1',
    cycle: cycleIndex,
    atKst: new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Seoul' }),
    queue: QUEUE_PATH.replace(`${REPO}/`, ''),
    task: singleTask ? { id: singleTask.id, title: singleTask.title } : null,
    taskCandidates: queueItems.map((item) => item.id),
    status: result.status,
    executed: (result.tasksExecuted ?? []).map((entry) => ({ taskId: entry.taskId, crossReview: entry.crossReview })),
    isolated: (result.tasksIsolated ?? []).map((entry) => ({ taskId: entry.taskId, code: entry.errorCode ?? entry.reason ?? 'UNKNOWN' })),
    deferred: (result.tasksDeferred ?? []).map((entry) => ({ taskId: entry.taskId, reason: entry.reason })),
    aiCalls: result.aiCalls ?? 0,
    notifyMode: liveNotify ? 'LIVE' : 'DRY_RUN',
    deepseek: { available: adapter.available, reason: adapter.reason, model: adapter.model, tier: adapter.tier, paidFallbackAllowed: false },
    reviewers: { gemini: reviewer.geminiModel, groq: reviewer.groqModel },
    protection: { ok: protection.ok, changed: protection.changed },
    keyLeakScan: scanKeyLeaksV1(JSON.stringify(result)),
    safety: SAFETY_INVARIANTS_V1,
  };
  try {
    writeFileSync(resolve(stateDir, `cycle-${String(cycleIndex).padStart(3, '0')}.json`), `${JSON.stringify(summary, null, 2)}\n`, { mode: 0o600 });
    chmodSync(resolve(stateDir, `cycle-${String(cycleIndex).padStart(3, '0')}.json`), 0o600);
  } catch { /* 기록 실패는 치명 아님 */ }
  return summary;
}

/** 다음 사이클을 돌릴지, 어떤 사유로 멈출지 결정한다(순수 판정 + 이벤트 기록). */
function decideNext({ summary, cyclesDone, aiCallsUsed }) {
  const status = String(summary?.status ?? 'UNKNOWN');
  const executed = (summary?.executed ?? []).length;
  if (aiCallsUsed >= maxAiCallsTotal) return { action: 'STOP', reason: 'AI_CALL_BUDGET_EXHAUSTED', exitCode: 0 };
  if (cyclesDone >= maxCycles) return { action: 'STOP', reason: 'MAX_CYCLES_REACHED', exitCode: 0 };
  if (executed > 0) return { action: 'CONTINUE', reason: 'AUTO_NEXT_TASK' };
  switch (status) {
    case 'COMPLETED':
    case 'TASK_BUDGET_EXHAUSTED':
      return { action: 'CHECK_QUEUE', reason: status };
    case 'NO_CANDIDATE_TASK':
      return { action: 'CHECK_QUEUE', reason: 'NO_CANDIDATE_TASK' };
    case 'LEASE_HELD':
      return { action: 'STOP', reason: 'DUPLICATE_WORKER', exitCode: 0 };
    case 'PAUSED_PEAK':
      return { action: 'STOP', reason: 'PAUSED_PEAK', exitCode: 0 };
    case 'PAUSED_QUOTA':
      return { action: 'STOP', reason: 'PAUSED_QUOTA', exitCode: 0 };
    case 'DEEPSEEK_NOT_ENABLED':
      return { action: 'STOP', reason: 'PROVIDER_UNAVAILABLE', exitCode: 0 };
    case 'BLOCKED_SAFETY':
      return { action: 'STOP', reason: 'GATE_BLOCKED', exitCode: 0 };
    case 'DUPLICATE_RESUME':
    case 'ALREADY_DONE':
      return { action: 'CHECK_QUEUE', reason: status };
    case 'CYCLE_THREW':
      return { action: 'BACKOFF', reason: 'CYCLE_THREW' };
    default:
      return { action: 'CHECK_QUEUE', reason: status };
  }
}

const sleep = (ms) => new Promise((done) => { setTimeout(done, ms); });

async function main() {
  // 중단 상태면 어떤 작업도 시작하지 않는다(재시작 후 자동 재개 차단).
  const bootStop = isStopped(STATE_ROOT, 'app-dev');
  if (bootStop.stopped) {
    appendContinuous({ event: 'REFUSED_STOPPED_STATE', state: bootStop.state, stopSeq: bootStop.doc?.stopSeq ?? null, workerPid: process.pid });
    try {
      writeJsonAtomic(resolve(stateDir, 'continuous-last-run.json'), {
        contract: 'ai-dev-loop-continuous-run/v1',
        continuous,
        exitReason: 'STOPPED',
        workerPid: process.pid,
        atIso: new Date().toISOString(),
        stopSeq: bootStop.doc?.stopSeq ?? null,
        stateDir,
      }, { mode: 0o600 });
    } catch { /* ignore */ }
    process.stdout.write(`final: ${JSON.stringify({ exitReason: 'STOPPED', workerPid: process.pid })}\n`);
    process.exit(0);
  }

  // pre-flight: single task validation (기존 계약 유지)
  const initialDoc = loadQueueDoc();
  if (taskId) {
    const found = initialDoc.nextQueue.find((item) => item.id === taskId);
    if (!found) { console.error(`task not found: ${taskId}`); process.exit(2); }
    if (found.status !== 'OPEN' || found.approvalRequired !== false) {
      console.error(`task not runnable (status=${found.status}, approvalRequired=${found.approvalRequired})`);
      process.exit(2);
    }
  }

  const startedAtIso = new Date().toISOString();
  appendContinuous({ event: 'CONTINUOUS_START', continuous, queue: QUEUE_PATH.replace(`${REPO}/`, ''), limits, maxCycles, maxAiCallsTotal });

  /**
   * 사용자 지시를 "안전한 작업 경계"에서 실제 작업에 반영한다(요구 5).
   *
   * - 여기(사이클 경계)와 도구 실행이 끝난 뒤(태스크 경계)에서만 읽는다.
   *   진행 중인 패치를 중간에 뒤집지 않는다(위험한 변경 방지).
   * - 우선순위/새 목표 지시는 "현재 계획의 추가 실행을 차단"한다: 다음 사이클을 시작하지 않고
   *   제어 평면(/new 또는 자연어 전환)이 새 작업을 시작하게 넘긴다.
   * - 반영 여부는 continuous.jsonl 에 DIRECTIVE_APPLIED(ids) 로 남는다(추적 가능).
   */
  function applyDirectivesAtBoundary(cycle, boundaryName) {
    const pending = readPendingDirectives(STATE_ROOT);
    if (pending.length === 0) return { applied: 0, ids: [], priorityChange: false };
    const ids = pending.map((entry) => entry.id);
    const priorityChange = pending.some((entry) => entry.kind === 'priority' || entry.kind === 'new-goal');
    appendContinuous({
      event: 'DIRECTIVE_APPLIED', cycle, boundary: boundaryName, ids,
      kinds: [...new Set(pending.map((entry) => entry.kind))], priorityChange,
      directives: pending.map((entry) => ({ kind: entry.kind, text: String(entry.text).slice(0, 120) })),
    });
    try { acknowledgeDirectives(STATE_ROOT, ids); } catch { /* ignore */ }
    return { applied: pending.length, ids, priorityChange };
  }

  let cycleIndex = 0;
  let aiCallsUsed = 0;
  let exitReason = 'NOT_STARTED';
  let lastSummary = null;
  const allExecuted = [];

  for (;;) {
    // 사이클 경계에서 중단/보류 요청 확인(신호를 놓쳐도 다음 사이클을 시작하지 않는다).
    // 대화 흐름이 남긴 사용자 지시 확인(작업 중에도 대화가 가능하도록 분리된 경로).
    const boundary = applyDirectivesAtBoundary(cycleIndex, 'cycle-start');
    if (boundary.priorityChange) {
      exitReason = 'USER_PRIORITY_CHANGE';
      appendContinuous({ event: 'BOUNDARY_EXIT', cycle: cycleIndex, reason: exitReason, directives: boundary.ids });
      process.stdout.write(`final: ${JSON.stringify({ exitReason, workerPid: process.pid, directives: boundary.ids })}\n`);
      break;
    }

    const preCycleStop = isHeld(STATE_ROOT, 'app-dev');
    if (preCycleStop.held) { exitReason = preCycleStop.state; break; }
    cycleIndex += 1;
    lastSummary = await runCycle(cycleIndex, maxAiCallsTotal - aiCallsUsed);
    aiCallsUsed += Number(lastSummary?.aiCalls ?? 0);
    for (const entry of lastSummary?.executed ?? []) allExecuted.push(entry.taskId);

    // 한 사이클 = 한 줄. 연속 실행 증거 로그.
    process.stdout.write(`${JSON.stringify({
      cycle: cycleIndex,
      atKst: lastSummary?.atKst ?? new Date().toISOString(),
      status: lastSummary?.status,
      executed: lastSummary?.executed ?? [],
      isolated: lastSummary?.isolated ?? [],
      deferred: lastSummary?.deferred ?? [],
      aiCalls: lastSummary?.aiCalls ?? 0,
      aiCallsUsed,
      protection: lastSummary?.protection ?? null,
    })}\n`);
    updateWorkerPhase(STATE_ROOT, {
      taskId: WORKER_TASK_ID,
      phase: String(lastSummary?.status ?? 'UNKNOWN'),
      currentTaskId: lastSummary?.executed?.[0]?.taskId ?? lastSummary?.task?.id ?? null,
    });
    appendContinuous({
      event: 'CYCLE_RESULT',
      cycle: cycleIndex,
      status: lastSummary?.status,
      executed: (lastSummary?.executed ?? []).map((entry) => entry.taskId),
      isolated: lastSummary?.isolated ?? [],
      deferred: lastSummary?.deferred ?? [],
      aiCalls: lastSummary?.aiCalls ?? 0,
    });

    if (!continuous) { exitReason = 'SINGLE_CYCLE'; break; }

    const decision = decideNext({ summary: lastSummary, cyclesDone: cycleIndex, aiCallsUsed });
    appendContinuous({ event: 'CONTINUOUS_DECISION', cycle: cycleIndex, ...decision });
    if (decision.action === 'STOP') { exitReason = decision.reason; break; }

    if (decision.action === 'CHECK_QUEUE' || decision.action === 'BACKOFF') {
      const checkpoint = readCheckpointV1(STATE_ROOT, 'app-dev');
      const doc = loadQueueDoc();
      let runnable = countRunnableTasks(doc, checkpoint);
      if (runnable.length === 0 && replenishEnabled && !taskId) {
        const replenished = replenishQueue();
        appendContinuous({ event: 'CONTINUOUS_REPLENISH', cycle: cycleIndex, ...replenished });
        runnable = countRunnableTasks(loadQueueDoc(), readCheckpointV1(STATE_ROOT, 'app-dev'));
      }
      if (runnable.length === 0) {
        const openButUnverifiable = (loadQueueDoc().nextQueue ?? []).filter((item) => item.status === 'OPEN' && item.approvalRequired === false);
        exitReason = openButUnverifiable.length > 0 ? 'NO_VERIFIABLE_TASK' : 'NO_RUNNABLE_TASK';
        break;
      }
      // 실패 직후에는 과열 방지 백오프를 둔다(다른 작업은 다음 사이클에서 실행된다).
      await sleep(decision.action === 'BACKOFF' ? Math.max(cycleSleepMs, 5_000) : cycleSleepMs);
      continue;
    }
    await sleep(cycleSleepMs);
  }

  const finalResult = {
    contract: 'ai-dev-loop-continuous-run/v1',
    continuous,
    startedAtIso,
    finishedAtIso: new Date().toISOString(),
    exitReason,
    cycles: cycleIndex,
    aiCallsUsed,
    executedTasks: allExecuted,
    lastStatus: lastSummary?.status ?? null,
    lastProtection: lastSummary?.protection ?? null,
    deepseek: lastSummary?.deepseek ?? null,
    reviewers: lastSummary?.reviewers ?? null,
    safety: SAFETY_INVARIANTS_V1,
    stateDir,
  };
  process.stdout.write(`final: ${JSON.stringify(finalResult)}\n`);
  appendContinuous({ event: 'CONTINUOUS_STOP', exitReason, cycles: cycleIndex, aiCallsUsed, executedTasks: allExecuted });
  if (exitReason === 'STOPPED') {
    const cp = readCheckpointV1(STATE_ROOT, 'app-dev');
    try { if (cp && cp.status !== 'DONE') writeCheckpointV1(STATE_ROOT, { ...cp, status: 'STOPPED' }); } catch { /* ignore */ }
    try { updateWorkerPhase(STATE_ROOT, { taskId: WORKER_TASK_ID, phase: 'STOPPED', currentTaskId: cp?.taskId ?? null }); } catch { /* ignore */ }
  }
  try { writeJsonAtomicV1(resolve(stateDir, 'continuous-last-run.json'), finalResult, { mode: 0o600 }); chmodSync(resolve(stateDir, 'continuous-last-run.json'), 0o600); } catch { /* ignore */ }
  try {
    for (const name of ['app-dev.checkpoint.json', 'ledger.jsonl', 'notify-ledger.json', 'continuous.jsonl', 'continuous-last-run.json']) {
      const path = resolve(stateDir, name);
      if (existsSync(path)) { chownSync(path, 997, 997); chmodSync(path, 0o600); }
    }
    chownSync(stateDir, 997, 997); chmodSync(stateDir, 0o700);
  } catch { /* root only */ }
  return finalResult;
}

await main();
