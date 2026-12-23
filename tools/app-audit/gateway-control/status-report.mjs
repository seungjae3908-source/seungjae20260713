/**
 * status-report.mjs — /status 응답을 "실제 /proc + 실제 기록"으로만 만든다.
 *
 * 금지: 체크포인트 파일만 보고 "실행 중"이라고 표시하는 것.
 * 따라서 상태 판정은 항상 다음 두 가지를 교차 확인한다.
 *   (a) 디스크 기록: stop-state.json / registry.json / checkpoint / queue
 *   (b) 커널 사실: /proc/<pid> 생존 + starttime 일치 + 자손 트리
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { collectTree, isSameProcess, listProcesses } from './proc-table.mjs';
import { readRegistry, readStopState } from './state-store.mjs';
import { instructionStats } from './instruction-queue.mjs';

export const STATUS_CONTRACT = 'goose-gateway-control-status/v1';

function readJsonSafe(path) {
  try {
    if (!existsSync(path)) return null;
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch { return null; }
}

/** checkpoint 는 기존 ai-dev-loop 계약 파일을 그대로 읽는다(중복 정의 금지). */
export function readLoopCheckpoint(stateRoot, loopId = 'app-dev') {
  const path = resolve(String(stateRoot), 'ai-dev-loop', `${loopId}.checkpoint.json`);
  const doc = readJsonSafe(path);
  if (!doc) return { path, found: false, doc: null };
  return { path, found: true, doc };
}

export function readQueueCounts(repoRoot) {
  const path = resolve(String(repoRoot), 'docs/app-audit-next-queue.json');
  const doc = readJsonSafe(path);
  if (!doc) return { path, found: false, counts: null };
  return { path, found: true, counts: doc.counts ?? null, round: doc.round ?? null };
}

/** Gateway 프로세스(죽이면 안 되는 대상)와 watchdog 을 실제 /proc 에서 찾는다. */
/** 자율 루프 스케줄러 상태(있으면) — 주기 실행이 살아있는지 /status 에서 바로 보이게 한다. */
export function readSchedulerStatus(stateRoot) {
  const path = resolve(stateRoot, 'ai-dev-loop', 'control', 'scheduler-status.json');
  if (!existsSync(path)) return null;
  try {
    const doc = JSON.parse(readFileSync(path, 'utf8'));
    return {
      state: doc?.state ?? 'UNKNOWN',
      lastRunAtIso: doc?.lastRunAtIso ?? null,
      lastExitReason: doc?.lastExitReason ?? null,
      nextRunAtIso: doc?.nextRunAtIso ?? null,
      lastDurationMs: doc?.lastDurationMs ?? null,
    };
  } catch { return null; }
}

export function discoverServices({ processes = null } = {}) {
  const table = processes ?? listProcesses();
  const gateway = table.find((entry) => /goose\s+gateway\s+start/u.test(String(entry.cmdline ?? '')));
  // 자체 수신기(2026-12-06~): legacy 게이트웨이 대신 우리가 텔레그램 getUpdates 를 소유한다.
  const ownReceiver = table.find((entry) => /gateway-control[\\/]controller\.mjs/u.test(String(entry.cmdline ?? '')) && /\bown(\s|$)/u.test(String(entry.cmdline ?? '')));
  const watchdog = table.find((entry) => /ai-dev-watchdog\.mjs/u.test(String(entry.cmdline ?? '')));
  const worker = table.find((entry) => /run-ai-dev-cycle\.mjs/u.test(String(entry.cmdline ?? '')));
  return {
    gateway: gateway ? { pid: gateway.pid, starttime: gateway.starttime, cmdline: gateway.cmdline } : null,
    ownReceiver: ownReceiver ? { pid: ownReceiver.pid, starttime: ownReceiver.starttime } : null,
    watchdog: watchdog ? { pid: watchdog.pid, starttime: watchdog.starttime } : null,
    worker: worker ? { pid: worker.pid, starttime: worker.starttime, cmdline: worker.cmdline } : null,
  };
}

/**
 * 상태 판정.
 * RUNNING  = 살아있는 추적 작업이 있다
 * STOPPED  = STOPPED 기록이 있고 살아있는 작업이 없다
 * STOP_PENDING = STOPPED 기록인데 살아있는 작업이 남아 있다(불일치 경고)
 * IDLE     = 기록도 없고 작업도 없다
 */
export function deriveState({ stopDoc, liveTaskList }) {
  const recorded = stopDoc?.state ?? null;
  if (liveTaskList.length > 0) {
    if (recorded === 'STOPPED') return 'STOP_PENDING';
    if (recorded === 'SUSPENDED') return 'SUSPEND_PENDING';
    if (recorded === 'SUSPENDING') return 'SUSPENDING';
    if (recorded === 'RESUMING') return 'RESUMING';
    return 'RUNNING';
  }
  if (recorded === 'STOPPED') return 'STOPPED';
  if (recorded === 'SUSPENDED' || recorded === 'SUSPENDING') return 'SUSPENDED';
  if (recorded === 'RUNNING' || recorded === 'RESUMING') return 'WAITING';
  return 'IDLE';
}

export function buildStatus({
  stateRoot,
  repoRoot,
  loopId = 'app-dev',
  processes = null,
  docker = null,
} = {}) {
  const table = processes ?? listProcesses();
  const registry = readRegistry(stateRoot);
  const stopDoc = readStopState(stateRoot, loopId);
  const checkpoint = readLoopCheckpoint(stateRoot, loopId);
  const queue = readQueueCounts(repoRoot);
  const instructions = instructionStats(stateRoot);
  const services = discoverServices({ processes: table });

  const tracked = registry.tasks.filter((task) => task.loopId === loopId);
  const liveTaskList = tracked
    .map((task) => ({ ...task, liveness: isSameProcess(task.pid, task.starttime) }))
    .filter((task) => task.liveness.alive);

  // 실제 자손 트리(등록 pid 기준). 등록이 없으면 watchdog/worker 를 발견적으로 추적한다.
  const roots = liveTaskList.map((task) => task.pid).filter(Boolean);
  const tree = roots.length > 0 ? collectTree(roots, table) : [];
  const servicesTree = [services.watchdog?.pid, services.worker?.pid].filter(Boolean).flatMap((pid) => collectTree([pid], table))
    .filter((entry, index, all) => all.findIndex((item) => item.pid === entry.pid) === index);

  const state = deriveState({ stopDoc, liveTaskList });
  const activeTask = liveTaskList.slice(-1)[0] ?? null;
  const cp = checkpoint.doc ?? null;

  const summary = {
    contract: STATUS_CONTRACT,
    scheduler: readSchedulerStatus(stateRoot),
    state,
    stateLabel: {
      RUNNING: '실행 중',
      STOPPED: '중단됨',
      STOP_PENDING: '중단 요청됨(잔여 프로세스)',
      SUSPENDING: '보류 처리 중(프로세스 종료 확인 중)',
      SUSPEND_PENDING: '보류 요청됨(잔여 프로세스)',
      SUSPENDED: '보류됨(체크포인트 보존 · /resume 로 재개 가능)',
      RESUMING: '재개 중',
      WAITING: '대기 중',
      IDLE: '유휴',
    }[state] ?? state,
    loopId,
    task: activeTask
      ? { taskId: activeTask.taskId, goal: activeTask.goal, model: activeTask.model, sessionId: activeTask.sessionId, role: activeTask.role, phase: activeTask.phase ?? cp?.phase ?? null }
      : { taskId: stopDoc?.taskId ?? cp?.taskId ?? null, goal: stopDoc?.goal ?? null, model: null, sessionId: null, role: null, phase: stopDoc?.phase ?? cp?.phase ?? null },
    resumedTask: cp?.taskId ?? null,
    processes: {
      taskPids: tree.map((entry) => ({ pid: entry.pid, pgid: entry.pgid, depth: entry.depth, comm: entry.comm, cmdline: String(entry.cmdline ?? '').slice(0, 120) })),
      services: servicesTree.map((entry) => ({ pid: entry.pid, depth: entry.depth, comm: entry.comm })),
      gateway: services.gateway,
      ownReceiver: services.ownReceiver ?? null,
      watchdog: services.watchdog,
      worker: services.worker,
    },
    docker: docker ?? { available: existsSync('/var/run/docker.sock'), containers: tracked.flatMap((task) => task.dockerIds ?? []) },
    checkpoint: {
      found: checkpoint.found,
      path: checkpoint.path,
      taskId: cp?.taskId ?? null,
      phase: cp?.phase ?? null,
      status: cp?.status ?? null,
      attempt: cp?.attempt ?? null,
      updatedAtIso: cp?.updatedAtIso ?? null,
      completedTasks: Array.isArray(cp?.completedTasks) ? cp.completedTasks.length : 0,
      lastErrorCode: cp?.lastErrorCode ?? null,
    },
    stop: stopDoc
      ? { state: stopDoc.state, reason: stopDoc.reason, by: stopDoc.by, atIso: stopDoc.atIso, stopSeq: stopDoc.stopSeq, taskId: stopDoc.taskId, verification: stopDoc.verification }
      : null,
    // 보류/전환 시점에 보존한 작업 스냅샷(요구 4). /status 와 /resume 답변의 근거가 된다.
    work: stopDoc?.work ?? null,
    preservedCheckpointPath: stopDoc?.preservedCheckpointPath ?? null,
    queue: queue.counts,
    queueRound: queue.round,
    instructions: {
      pending: instructions.PENDING, processing: instructions.PROCESSING, done: instructions.DONE,
      blocked: instructions.BLOCKED, superseded: instructions.SUPERSEDED, seq: instructions.seq,
      pendingList: instructions.pendingList, processingList: instructions.processing, recentDone: instructions.recentDone,
    },
    registryTasks: tracked.length,
    atIso: new Date().toISOString(),
  };
  return summary;
}

const LABEL = (summary) => summary.stateLabel;

/** 텔레그램용 평문. 실제 값만 넣고, 값이 없으면 "확인 불가"라고 쓴다. */
export function formatStatusText(summary) {
  const s = summary;
  const p = s.processes;
  const lines = [];
  lines.push(`📊 상태: ${LABEL(s)}`);
  lines.push(`• 작업명: ${s.task.taskId ? `${s.task.taskId}` : '없음'}`);
  if (s.task.goal) lines.push(`• 목표: ${String(s.task.goal).slice(0, 200)}`);
  lines.push(`• 모델/세션: ${s.task.model ?? '기록 없음'}${s.task.sessionId ? ` / ${s.task.sessionId}` : ''}`);
  lines.push(`• 단계: ${s.task.phase ?? s.checkpoint.phase ?? '없음'}`);
  if (p.taskPids.length === 0) {
    lines.push('• 실행 PID: 없음 (살아있는 추적 프로세스 0건)');
  } else {
    lines.push(`• 실행 PID: ${p.taskPids.length}건`);
    for (const entry of p.taskPids.slice(0, 6)) {
      lines.push(`   - pid ${entry.pid}${entry.depth > 0 ? ` (자식 ${entry.depth}단계)` : ''} · ${entry.comm}${entry.cmdline ? ` · ${entry.cmdline}` : ''}`);
    }
    if (p.taskPids.length > 6) lines.push(`   - 외 ${p.taskPids.length - 6}건`);
  }
  if (p.gateway) lines.push(`• Gateway: pid ${p.gateway.pid} (살아 있음 · 죽이지 않음)`);
  else if (p.ownReceiver) lines.push(`• 수신기: 자체(own) pid ${p.ownReceiver.pid} (살아 있음 · 죽이지 않음)`);
  else lines.push('• Gateway: 프로세스 확인 불가');
  // 세션/게이트웨이 안에서 도는 턴(registry 밖). /stop 대상 판정의 근거가 된다.
  if (s.agentTurn) {
    if (!s.agentTurn.found) lines.push('• 세션 턴: 없음');
    else {
      for (const turn of s.agentTurn.turns ?? []) {
        const kids = Array.isArray(turn.workChildren) ? turn.workChildren : [];
        lines.push(`• 세션 턴: pid ${turn.pid} (${turn.kind}) · 작업 프로세스 ${kids.length}건${kids.length > 0 ? ` · ${kids.slice(0, 3).map((k) => `${k.pid}(${k.comm})`).join(', ')}` : ''}`);
      }
    }
  }
  if (s.session?.sessionId) {
    lines.push(`• 대화 세션: ${s.session.sessionId}${s.session.reason ? ` (${s.session.reason})` : ''}`);
  }
  if (p.watchdog) lines.push(`• Watchdog: pid ${p.watchdog.pid}`);
  lines.push(`• Docker: ${s.docker.available ? (s.docker.containers.length > 0 ? s.docker.containers.join(', ') : '컨테이너 없음') : '도커 미설치(컨테이너 추적 불가)'}`);
  lines.push(`• 체크포인트: ${s.checkpoint.found ? `${s.checkpoint.phase ?? '-'} / ${s.checkpoint.status ?? '-'} (${s.checkpoint.updatedAtIso ?? '-'})` : '없음'}`);
  if (s.stop) lines.push(`• 마지막 중단/상태 기록: ${s.stop.atIso} · ${s.stop.state} · ${s.stop.reason} · seq ${s.stop.stopSeq}${s.stop.verification?.allGone === true ? ' · 전 프로세스 종료 확인' : s.stop.verification ? ' · 잔여 프로세스 있음' : ''}`);
  if (s.work) {
    const w = s.work;
    lines.push(`• 보존된 작업: ${w.taskId ?? '-'}${w.goal ? ` — ${String(w.goal).slice(0, 80)}` : ''} (단계 ${w.phase ?? '-'})`);
    lines.push(`   - 완료 단계: ${Array.isArray(w.doneSteps) && w.doneSteps.length > 0 ? `${w.doneSteps.length}건(최근 ${w.doneSteps.slice(-2).join(', ')})` : '기록 없음'}`);
    if (Array.isArray(w.pendingSteps) && w.pendingSteps.length > 0) lines.push(`   - 다음 작업: ${w.pendingSteps.slice(0, 3).join(' | ')}`);
    if (Array.isArray(w.changedFiles)) lines.push(`   - 수정 파일: ${w.changedFiles.length}건${w.changedFiles.length > 0 ? ` (${w.changedFiles.slice(0, 2).join(', ')})` : ''}`);
    if (Array.isArray(w.testResults) && w.testResults.length > 0) lines.push(`   - 테스트/오류: ${w.testResults.join(' · ')}`);
    if (Array.isArray(w.directives) && w.directives.length > 0) lines.push(`   - 사용자 지시: ${w.directives.slice(-2).join(' | ')}`);
    if (s.preservedCheckpointPath) lines.push(`   - 보존 체크포인트: ${String(s.preservedCheckpointPath).replace(/^.*\/preserved\//u, 'preserved/')}`);
  }
  if (s.state === 'SUSPENDED') lines.push('• 재개: /resume (보류 시점 체크포인트부터, 완료 단계는 다시 실행하지 않음)');
  if (s.queue) lines.push(`• 큐: 전체 ${s.queue.total} / OPEN ${s.queue.open} / DONE ${s.queue.done} / BLOCKED ${s.queue.blocked}`);
  if (s.scheduler) {
    const last = s.scheduler.lastRunAtIso ? s.scheduler.lastRunAtIso.replace('T', ' ').slice(0, 19) : '없음';
    lines.push(`• 자율루프 스케줄러: ${s.scheduler.state} · 마지막 ${last}${s.scheduler.lastExitReason ? ` (${s.scheduler.lastExitReason})` : ''} · 다음 ${String(s.scheduler.nextRunAtIso ?? '-').replace('T', ' ').slice(0, 19)}`);
  }
  const ins = s.instructions;
  if (ins) {
    lines.push(`• 지시 대기열: 대기 ${ins.pending} / 처리중 ${ins.processing} / 완료 ${ins.done}${ins.superseded ? ` / 중복정리 ${ins.superseded}` : ''}`);
    for (const item of (ins.pendingList ?? []).slice(0, 5)) lines.push(`   - 대기 seq ${item.seq} (${item.kind}) ${item.text}`);
    for (const item of (ins.processingList ?? []).slice(0, 3)) lines.push(`   - 처리중 seq ${item.seq} ${item.text}`);
    for (const item of (ins.recentDone ?? []).slice(-3)) lines.push(`   - 완료 seq ${item.seq} (${item.kind}) ${item.text}`);
  }
  return lines.join('\n');
}
