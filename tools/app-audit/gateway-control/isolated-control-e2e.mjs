#!/usr/bin/env node
/**
 * isolated-control-e2e.mjs — 승인 범위 내 "실제 동작" 검증 하네스.
 *
 * 목적: 질문 응답 / 우선순위 변경 / stop / status / resume 이 실제 작업 상태를
 *       정확히 제어하는지, 운영과 동일한 코드 경로(runtime + commands + task-control)로 확인한다.
 *
 * 안전 설계:
 *  - stateRoot / repoRoot 를 임시 디렉터리로 격리한다(운영 control 디렉터리 미사용).
 *  - 작업 프로세스는 `sleep 300` 마커와 임시 스텁 사이클만 사용한다(실제 앱 개발·실거래 없음).
 *  - 외부 API 를 호출하지 않는다(대화형 모델 키 미주입 → 결정론적 fallback 응답).
 *  - 보호 프로세스(BTC Grid / Gateway / 제어 3프로세스)에는 어떤 신호도 보내지 않는다.
 */
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { resolve, join } from 'node:path';

import { createRuntime } from './runtime.mjs';
import { handleMessage } from './commands.mjs';
import { formatStatusText } from './status-report.mjs';
import { answerQuestion, buildChatFacts } from './chat-responder.mjs';
import { enqueueInstruction, instructionStats } from './instruction-queue.mjs';
import { hasRealWork, liveTasks } from './task-control.mjs';
import { appendCommandLog, readRegistry, readStopState } from './state-store.mjs';

const UUID = '6174128992';           // DeepSeek 전용 채팅(운영과 동일)
const results = [];
function record(name, pass, detail) {
  results.push({ name, verdict: pass ? 'PASS' : 'FAIL', detail });
  console.log(`${pass ? 'PASS' : 'FAIL'} | ${name} | ${detail}`);
}
const alive = (pid) => {
  if (!pid) return false;
  try { process.kill(pid, 0); } catch { return false; }
  try { return readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1][0] !== 'Z'; } catch { return false; }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeIsolated(nameLabel) {
  const root = mkdtempSync(join(tmpdir(), `gwctl-iso-${nameLabel}-`));
  const stateRoot = join(root, 'state');
  const repoRoot = join(root, 'repo');
  mkdirSync(join(stateRoot, 'ai-dev-loop'), { recursive: true });
  mkdirSync(join(repoRoot, 'tools/app-audit'), { recursive: true });
  // 스텁 사이클: 재개(/resume)가 띄우는 프로세스. 실제 개발 사이클이 아니라 대기만 한다.
  const stub = join(repoRoot, 'tools/app-audit/run-ai-dev-cycle.mjs');
  writeFileSync(stub, 'await new Promise((r) => setTimeout(r, 300000));\n');
  // 체크포인트(보존/복원 검증용)
  writeFileSync(join(stateRoot, 'ai-dev-loop', 'app-dev.checkpoint.json'), JSON.stringify({
    contract: 'ai-dev-loop-checkpoint/v1', loopId: 'app-dev', taskId: 'ISOLATED-CHECKPOINT-TASK',
    phase: 'PLAN', status: 'IN_PROGRESS', doneSteps: ['STEP-ONE', 'STEP-TWO'],
    pendingSteps: ['STEP-THREE'], updatedAtIso: new Date().toISOString(),
  }, null, 2));
  return { root, stateRoot, repoRoot };
}

function buildHarness({ stateRoot, repoRoot }) {
  // 완전 격리: 실제 sessions.db 를 읽거나 호스트의 살아있는 goose 세션을 대상으로 삼지 않는다.
  //   (예전에는 실제 DB 를 조회해 "살아있는 세션에 위임" 판정이 운영 프로세스를 가리켰다)
  const emptyDb = mkdtempSync(join(tmpdir(), 'gwctl-iso-db-'));
  const sessionsDbPath = join(emptyDb, 'sessions.db');
  const db = new DatabaseSync(sessionsDbPath);
  db.exec(`create table sessions (id text primary key, name text, session_type text default 'user', working_dir text, created_at text, updated_at text);
           create table messages (id integer primary key autoincrement, session_id text, role text, content_json text, metadata_json text);`);
  db.close();
  const runtime = createRuntime({ stateRoot, repoRoot, loopId: 'app-dev', sessionsDbPath, discoverTurns: () => [] });
  let log = [];
  const deps = {
    allowedUserIds: ['U-ADMIN'],
    allowedChatIds: [UUID],
    stop: (a) => runtime.stop(a),
    status: () => runtime.status(),
    resume: (a) => runtime.resume(a),
    resumePrevious: (a) => runtime.resumePrevious(a),
    switchGoal: (a) => runtime.switchGoal({ runner: 'local', localCommand: 'sleep', localArgs: ['300'], ...a }),
    isBusy: async () => hasRealWork({ stateRoot, loopId: 'app-dev' }).real,
    goalForOrdinal: async (ordinal) => {
      const pending = instructionStats(stateRoot).pendingList ?? [];
      const t = pending[Number(ordinal) - 1];
      return typeof t === 'string' ? t : (t?.text ?? null);
    },
    enqueue: async ({ text, kind = 'chat', by = 'telegram', transport = 'unknown' }) =>
      enqueueInstruction(stateRoot, { text, kind, by, transport }),
    instructions: async () => instructionStats(stateRoot),
    formatStatus: formatStatusText,
    // 대화 응답: 운영과 같은 chat-responder 경로. apiKey 미주입 → 결정론적 fallback(외부 호출 없음).
    chat: async ({ text }) => {
      const summary = await runtime.status();
      const checkpoint = (() => {
        try { return JSON.parse(readFileSync(join(stateRoot, 'ai-dev-loop', 'app-dev.checkpoint.json'), 'utf8')); } catch { return null; }
      })();
      const facts = buildChatFacts({ summary, checkpoint, directives: [], logTail: [] });
      const answer = await answerQuestion({ question: text, facts, apiKey: null });
      return { ok: true, reply: answer.text, model: answer.model, reason: answer.reason, taskAlive: hasRealWork({ stateRoot, loopId: 'app-dev' }).real };
    },
    log: async (entry) => { log.push(entry); appendCommandLog(stateRoot, entry); },
  };
  const say = (text) => handleMessage({ text, userId: 'U-ADMIN', chatId: UUID, deps, transport: 'isolated' });
  return { runtime, deps, say, getLog: () => log };
}

/* ───────────────────────── 시나리오 A: 질문·긴 인용문·stop·status·resume ───────────────────────── */
async function scenarioA() {
  const iso = makeIsolated('A');
  const h = buildHarness(iso);
  const started = await h.runtime.switchGoal({ goal: 'ISOLATED-WORK-A', runner: 'local', localCommand: 'sleep', localArgs: ['300'] });
  await sleep(300);
  const pid1 = started.pid;
  record('A1 격리 작업 스폰', started.ok === true && alive(pid1), `taskId=${started.taskId} pid=${pid1} alive=${alive(pid1)}`);

  const q = await h.say('지금 작업 상태가 어떻게 되?');
  record('A2 질문 응답(작업 중단 없음)', q.kind === 'chat' && q.ok === true && alive(pid1),
    `kind=${q.kind} model=${q.result?.model} taskAlive=${q.result?.taskAlive} pid_alive=${alive(pid1)} reply1="${String(q.reply).split('\n')[0]}"`);

  // 사고 재현: 코드블록/인용문 안에 /stop 이 들어간 장문 메시지 → 실행 금지
  const incident = [
    '관리자 승인 — P0 텔레그램 제어 시스템 결함 수정.',
    '중요: 이 메시지는 코드 수정 승인이다. 새로운 개발 작업을 시작하지 마라.',
    '```', '/stop', '/resume', '이전 작업 이어서 해', '```',
    '> 실제 운영에서는 "지금 작업 중단하고 차트부터 고쳐" 라고 말할 수 있다.',
    '| 명령 | 의미 |', '| --- | --- |', '| /stop | 중단 |',
  ].join('\n');
  const inc = await h.say(incident);
  // 실행(중단/재개/전환) 금지 + 대기열 적재도 금지(작업 미생성) → 일반 메시지(chat) 여야 한다.
  record('A3 장문·인용문 안의 명령은 실행·적재되지 않음', inc.kind === 'chat' && alive(pid1) && instructionStats(iso.stateRoot).PENDING === 0,
    `kind=${inc.kind} pid_alive=${alive(pid1)} pendingInstructions=${instructionStats(iso.stateRoot).PENDING}`);

  const stop = await h.say('/stop');
  await sleep(400);
  const st1 = await h.runtime.status();
  record('A4 /stop 실제 종료', stop.kind === 'stop' && stop.ok === true && !alive(pid1) && st1.state === 'STOPPED',
    `kind=${stop.kind} ok=${stop.ok} pid_gone=${!alive(pid1)} state=${st1.state} allGone=${stop.result?.verification?.allGone}`);

  const status = await h.say('/status');
  const live0 = liveTasks(iso.stateRoot, 'app-dev');
  record('A5 /status 정직 표시', status.kind === 'status' && status.ok === true && live0.length === 0 && !/실행 PID: \d/.test(status.reply),
    `state=${status.result?.state} livePids=${live0.length} 첫줄="${String(status.reply).split('\n')[0]}"`);

  const resume = await h.say('/resume');
  await sleep(600);
  const st2 = await h.runtime.status();
  const resumedPid = resume.result?.pid;
  record('A6 /resume 실제 재개', resume.kind === 'resume' && resume.ok === true && alive(resumedPid) && st2.state === 'RUNNING',
    `ok=${resume.ok} reason=${resume.result?.reason} pid=${resumedPid} alive=${alive(resumedPid)} state=${st2.state}`);

  // 정리: 재개 프로세스 종료(격리 마커/stub만)
  await h.runtime.stop({ reason: 'TEST_CLEANUP', by: 'isolated-harness' });
  await sleep(300);
  record('A7 정리 후 잔여 0', !alive(resumedPid) && liveTasks(iso.stateRoot, 'app-dev').length === 0, `pid=${resumedPid} alive=${alive(resumedPid)}`);
  return iso.root;
}

/* ───────────────────────── 시나리오 B: 자연어 우선순위 변경 + 체크포인트 재개 ───────────────────────── */
async function scenarioB() {
  const iso = makeIsolated('B');
  const h = buildHarness(iso);
  const started = await h.runtime.switchGoal({ goal: 'ISOLATED-WORK-B-OLD', runner: 'local', localCommand: 'sleep', localArgs: ['300'] });
  await sleep(300);
  const pidOld = started.pid;

  const sw = await h.say('지금 작업 중단하고 차트 기능 먼저 진행해');
  await sleep(500);
  const st = await h.runtime.status();
  record('B1 자연어 우선순위 변경(전환)', sw.kind === 'switch' && sw.ok === true && !alive(pidOld) && st.state === 'RUNNING',
    `kind=${sw.kind} ok=${sw.ok} previousStopped=${sw.result?.previousStopped} old_pid_gone=${!alive(pidOld)} state=${st.state} newPid=${sw.result?.pid}`);

  const doc = readStopState(iso.stateRoot, 'app-dev');
  const preserved = doc?.preservedCheckpointPath ?? sw.result?.preservedCheckpointPath;
  record('B2 전환 시 체크포인트 보존', Boolean(preserved) && existsSync(preserved),
    `preserved=${preserved} exists=${preserved ? existsSync(preserved) : false}`);

  // "작업은 유지하고 차트 기능을 우선순위에 추가" — 진행 중 작업을 죽이지 않아야 한다.
  const keep = await h.say('지금 작업은 유지하고 차트 기능을 우선순위에 추가해 줘');
  await sleep(300);
  const aliveAfterKeep = alive(sw.result?.pid);
  const pending = instructionStats(iso.stateRoot);
  record('B3 "작업은 유지" 지시는 작업을 죽이지 않음', aliveAfterKeep || keep.kind === 'queued',
    `kind=${keep.kind} pid_alive=${aliveAfterKeep} pending=${(pending.pendingList ?? []).length} reply1="${String(keep.reply).split('\n')[0]}"`);

  const stop = await h.say('/stop');
  await sleep(500);
  record('B4 새 작업 /stop', stop.kind === 'stop' && stop.ok === true && !alive(sw.result?.pid), `ok=${stop.ok} pid_gone=${!alive(sw.result?.pid)}`);

  const back = await h.say('이전 작업 이어서 해');
  await sleep(700);
  const restored = back.result?.restoredFrom ?? null;
  const cpNow = (() => { try { return JSON.parse(readFileSync(join(iso.stateRoot, 'ai-dev-loop', 'app-dev.checkpoint.json'), 'utf8')); } catch { return null; } })();
  record('B5 "이전 작업 이어서 해" → 보존 체크포인트 재개', back.ok === true && Boolean(restored) && alive(back.result?.pid) && cpNow?.phase === 'PLAN',
    `ok=${back.ok} pid=${back.result?.pid} alive=${alive(back.result?.pid)} restoredFrom=${restored} cp_phase=${cpNow?.phase} doneSteps=${JSON.stringify(cpNow?.doneSteps)}`);

  await h.runtime.stop({ reason: 'TEST_CLEANUP', by: 'isolated-harness' });
  await sleep(300);
  record('B6 정리 후 잔여 0', liveTasks(iso.stateRoot, 'app-dev').length === 0, `live=${liveTasks(iso.stateRoot, 'app-dev').length}`);

  // 격리 환경의 제어 로그 요약(증거)
  const log = h.getLog();
  const ev = log.map((e) => e.event);
  record('B7 제어 로그 기록', ev.includes('SWITCH_INTENT') || ev.includes('COMMAND_SWITCH'),
    `events=${[...new Set(ev)].filter((x) => /SWITCH|STOP|RESUME|QUEUED|CHAT|GOAL/.test(x)).join(',')}`);
  return iso.root;
}

const rootA = await scenarioA();
const rootB = await scenarioB();
const pass = results.filter((r) => r.verdict === 'PASS').length;
console.log(`\n=== 요약: PASS ${pass}/${results.length} ===`);
writeFileSync('/tmp/gwctl-iso-e2e-result.json', JSON.stringify({ at: new Date().toISOString(), roots: { rootA, rootB }, results }, null, 2));
console.log('결과 파일: /tmp/gwctl-iso-e2e-result.json');
process.exit(pass === results.length ? 0 : 1);
