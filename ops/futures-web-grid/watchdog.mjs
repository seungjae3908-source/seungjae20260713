#!/usr/bin/env node
/**
 * stock-app 24시간 감시자 — 30초마다 실행(systemd timer).
 *
 * 감시:
 *  - pm2 `stock-app` 프로세스 생존(online)
 *  - /api/health 200 응답
 *  - 코인선물 거미줄 틱 갱신(live_positions.json mtime < 180초)
 *  - 로그에서 신규 오류(체결 실패·tick 실패·pipeline 실패·AI 관리 실패 등) 수집
 * 자동복구:
 *  - 프로세스 다운 / 헬스 2회 연속 실패 / 틱 180초 정체 / 파이프라인 15분 정체 → `pm2 restart stock-app --update-env` (쿨다운 2~15분)
 *  - 파이프라인 정체 재시작은 엔진이 일시정지(paused) 상태일 때는 하지 않는다.
 * 원칙:
 *  - 실거래 스위치(.env·플래그)·DB·포지션 파일은 건드리지 않는다.
 *  - 복구 폭주 방지: 재시작 간 최소 간격, 사유별 중복 기록 억제.
 */
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync, writeFileSync, appendFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

const STATE_DIR = process.env.STOCK_WATCHDOG_DIR || '/var/lib/stock-app-watchdog';
const STATE_FILE = path.join(STATE_DIR, 'state.json');
const INCIDENT_LOG = path.join(STATE_DIR, 'incidents.jsonl');
const RUN_LOG = path.join(STATE_DIR, 'watchdog.log');
const POSITIONS_FILE = process.env.STOCK_WATCHDOG_POSITIONS || '/opt/stock-app/data/futures-web-grid/live_positions.json';
const PIPELINE_RUNS_FILE = process.env.STOCK_WATCHDOG_PIPELINE_RUNS || '/opt/stock-app/data/futures-web-grid/agent_pipeline_runs.json';
const ENGINE_STATE_FILE = process.env.STOCK_WATCHDOG_ENGINE_STATE || '/opt/stock-app/data/futures-web-grid/engine_state.json';
const HEALTH_URL = process.env.STOCK_WATCHDOG_HEALTH_URL || 'http://127.0.0.1:8080/api/health';
const LOGS = [
  '/root/.pm2/logs/stock-app-out.log',
  '/root/.pm2/logs/stock-app-error.log',
];
const RESTART_MIN_INTERVAL_MS = 2 * 60_000;
const HEALTH_RESTART_INTERVAL_MS = 5 * 60_000;
const TICK_STALE_MS = 240_000;
const TICK_STALE_CONFIRM_RUNS = 2;
const PIPELINE_STALE_RESTART_MS = 15 * 60_000;
const PIPELINE_RESTART_INTERVAL_MS = 15 * 60_000;
const INCIDENT_DEDUPE_MS = 10 * 60_000;
// 앱의 일일 파이프라인 상한: floor(PIPELINE_MAX_RUNS_PER_DAY(360) * 0.7) = 251회(KST 자정 리셋).
// 상한에 도달하면 파이프라인은 다음 날까지 정상적으로 멈춰 있으므로 정체로 오인해 재시작하지 않는다.
const PIPELINE_DAILY_CAP = (() => {
  const parsed = Number(process.env.STOCK_WATCHDOG_PIPELINE_DAILY_CAP);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : Math.floor(360 * 0.7);
})();

function kstDayStartMs(nowMs = Date.now()) {
  const kstDate = new Date(nowMs + 9 * 60 * 60_000).toISOString().slice(0, 10);
  return Date.parse(`${kstDate}T00:00:00+09:00`);
}

function pipelineRunsTodayKst(nowMs = Date.now()) {
  try {
    const parsed = JSON.parse(readFileSync(PIPELINE_RUNS_FILE, 'utf8'));
    const runs = Array.isArray(parsed) ? parsed : [];
    const startMs = kstDayStartMs(nowMs);
    return runs.filter((run) => {
      const at = Date.parse(run?.created_at ?? '');
      return Number.isFinite(at) && at >= startMs;
    }).length;
  } catch {
    return 0;
  }
}

// 앱 자체 오류로 볼 패턴(상위 데이터 소스의 정상 폴백 로그는 제외).
const INCIDENT_PATTERNS = [
  { name: 'TICK_FAILED', re: /\[futures-web-grid\] tick failed/i, severity: 'critical' },
  { name: 'LIVE_CLOSE_FAILED', re: /live:close_failed/, severity: 'critical' },
  { name: 'LIVE_OPEN_FAILED', re: /live:open_failed/, severity: 'critical' },
  { name: 'LIVE_ADD_FAILED', re: /live:add_failed/, severity: 'critical' },
  { name: 'LIVE_PROTECT_FAILED', re: /live:protect_place_failed|PROTECT_CALL_FAILED/, severity: 'high' },
  { name: 'PIPELINE_FAILED', re: /\[futures-web-grid\] pipeline failed/i, severity: 'high' },
  { name: 'PIPELINE_WATCHDOG_RESET', re: /pipeline watchdog reset/i, severity: 'high' },
  { name: 'AI_MANAGE_ERROR', re: /\[futures-web-grid\] ai-manage error/i, severity: 'high' },
  { name: 'AI_MANAGE_FAILED', re: /\[futures-web-grid\] ai-manage failed/i, severity: 'warn' },
  { name: 'AI_PROVIDERS_FAILED', re: /\[web-grid-ai\] all providers failed/i, severity: 'warn' },
  { name: 'AI_BUDGET_WARN', re: /\[web-grid-ai\] daily call budget/i, severity: 'warn' },
  { name: 'MARKET_REGIME_FAILED', re: /\[futures-web-grid\] market-regime failed/i, severity: 'warn' },
  { name: 'UNHANDLED', re: /UnhandledPromiseRejection|uncaughtException|ERR_UNHANDLED_REJECTION/i, severity: 'critical' },
  { name: 'HTTP_502', re: /\b502\b/, severity: 'high' },
];

function nowIso() { return new Date().toISOString(); }

function logLine(message, extra = {}) {
  try {
    mkdirSync(STATE_DIR, { recursive: true });
    appendFileSync(RUN_LOG, `${JSON.stringify({ at: nowIso(), message, ...extra })}\n`);
  } catch { /* best-effort */ }
}

function readState() {
  try { return JSON.parse(readFileSync(STATE_FILE, 'utf8')); } catch { return {}; }
}

function writeState(state) {
  try {
    mkdirSync(STATE_DIR, { recursive: true });
    writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
  } catch { /* best-effort */ }
}

function recordIncident(incident) {
  try {
    mkdirSync(STATE_DIR, { recursive: true });
    appendFileSync(INCIDENT_LOG, `${JSON.stringify(incident)}\n`);
  } catch { /* best-effort */ }
}

function isEnginePaused() {
  try {
    const parsed = JSON.parse(readFileSync(ENGINE_STATE_FILE, 'utf8'));
    return Boolean(parsed && parsed.paused);
  } catch { return false; }
}

function pm2Status(name = 'stock-app') {
  try {
    const out = execFileSync('pm2', ['jlist'], { encoding: 'utf8', timeout: 10_000 });
    const list = JSON.parse(out);
    const app = Array.isArray(list) ? list.find((row) => row?.name === name) : null;
    return app ? String(app?.pm2_env?.status ?? 'unknown') : 'missing';
  } catch {
    return 'unknown';
  }
}

function restartStockApp(reason, state) {
  const last = Number(state.lastRestartAt ?? 0);
  if (Date.now() - last < RESTART_MIN_INTERVAL_MS) {
    logLine('RESTART_THROTTLED', { reason, sinceLastMs: Date.now() - last });
    return false;
  }
  try {
    execFileSync('pm2', ['restart', 'stock-app', '--update-env'], { encoding: 'utf8', timeout: 60_000 });
  } catch (error) {
    logLine('RESTART_FAILED', { reason, error: error instanceof Error ? error.message.slice(0, 200) : 'UNKNOWN' });
    return false;
  }
  state.lastRestartAt = Date.now();
  state.healthFailures = 0;
  logLine('RESTARTED', { reason });
  recordIncident({ at: nowIso(), type: 'AUTO_RESTART', severity: 'critical', detail: reason });
  return true;
}

async function checkHealth() {
  try {
    const res = await fetch(HEALTH_URL, { signal: AbortSignal.timeout(8_000) });
    return res.status === 200;
  } catch {
    return false;
  }
}

function scanLogs(state) {
  const cursors = state.logCursors && typeof state.logCursors === 'object' ? state.logCursors : {};
  const seen = state.incidentSeenAt && typeof state.incidentSeenAt === 'object' ? state.incidentSeenAt : {};
  for (const file of LOGS) {
    try {
      if (!existsSync(file)) continue;
      const st = statSync(file);
      const cursor = cursors[file];
      const start = cursor && cursor.ino === st.ino && cursor.offset <= st.size
        ? cursor.offset
        : st.size; // 최초 실행 또는 로테이션 시 현재 끝부터 감시(과거 오류 폭주 방지)
      if (start >= st.size) { cursors[file] = { ino: st.ino, offset: st.size }; continue; }
      const readLen = Math.min(st.size - start, 512 * 1024);
      cursors[file] = { ino: st.ino, offset: start + readLen };
      const fd = openSync(file, 'r');
      let chunk = '';
      try {
        const buf = Buffer.alloc(readLen);
        readSync(fd, buf, 0, readLen, start);
        chunk = buf.toString('utf8');
      } finally {
        closeSync(fd);
      }
      for (const line of chunk.split('\n')) {
        if (!line.trim()) continue;
        for (const pattern of INCIDENT_PATTERNS) {
          if (!pattern.re.test(line)) continue;
          const last = Number(seen[pattern.name] ?? 0);
          if (Date.now() - last < INCIDENT_DEDUPE_MS) continue;
          seen[pattern.name] = Date.now();
          const detail = line.replace(/\s+/g, ' ').slice(0, 300);
          recordIncident({ at: nowIso(), type: pattern.name, severity: pattern.severity, detail });
          logLine('INCIDENT', { type: pattern.name, severity: pattern.severity, detail });
        }
      }
    } catch (error) {
      logLine('LOG_SCAN_ERROR', { file, error: error instanceof Error ? error.message.slice(0, 160) : 'UNKNOWN' });
    }
  }
  state.logCursors = cursors;
  state.incidentSeenAt = seen;
}

async function main() {
  const state = readState();
  state.lastRunAt = nowIso();
  state.lastRunMs = Date.now();
  state.runs = Number(state.runs ?? 0) + 1;
  scanLogs(state);

  // 1) 프로세스 생존
  const status = pm2Status('stock-app');
  state.lastPm2Status = status;
  // pm2 CLI 가 CPU 기아 등으로 응답하지 못해 'unknown' 이 나온 경우, 헬스가 정상이면
  // 곧바로 재시작하지 않고 2회 연속 unknown 일 때만 재시작한다(오탐 재시작 방지).
  if (status === 'unknown') {
    state.pm2UnknownCount = Number(state.pm2UnknownCount ?? 0) + 1;
    const healthy = await checkHealth();
    logLine('PM2_STATUS_UNKNOWN', { count: state.pm2UnknownCount, healthy });
    if (state.pm2UnknownCount >= 2 || !healthy) {
      recordIncident({ at: nowIso(), type: 'PROCESS_NOT_ONLINE', severity: 'critical', detail: `pm2 status=${status} count=${state.pm2UnknownCount} healthy=${healthy}` });
      restartStockApp(`PROCESS_NOT_ONLINE:${status}`, state);
      state.pm2UnknownCount = 0;
    }
  } else if (status !== 'online') {
    state.pm2UnknownCount = 0;
    recordIncident({ at: nowIso(), type: 'PROCESS_NOT_ONLINE', severity: 'critical', detail: `pm2 status=${status}` });
    restartStockApp(`PROCESS_NOT_ONLINE:${status}`, state);
  } else {
    state.pm2UnknownCount = 0;
    // 2) 헬스 엔드포인트
    const healthy = await checkHealth();
    if (!healthy) {
      state.healthFailures = Number(state.healthFailures ?? 0) + 1;
      logLine('HEALTH_FAIL', { failures: state.healthFailures });
      if (state.healthFailures >= 2 && Date.now() - Number(state.lastHealthRestartAt ?? 0) >= HEALTH_RESTART_INTERVAL_MS) {
        state.lastHealthRestartAt = Date.now();
        restartStockApp('HEALTH_ENDPOINT_FAILED', state);
      }
    } else {
      state.healthFailures = 0;
    }
    // 3) 거미줄 틱 신선도
    try {
      if (existsSync(POSITIONS_FILE)) {
        const ageMs = Date.now() - statSync(POSITIONS_FILE).mtimeMs;
        state.tickAgeMs = ageMs;
        // 240초 초과가 2회 연속(약 30초 간격) 관측될 때만 재시작한다 — 일시적 지연으로 인한 오탐 방지.
        if (ageMs > TICK_STALE_MS) {
          state.tickStaleCount = Number(state.tickStaleCount ?? 0) + 1;
        } else {
          state.tickStaleCount = 0;
        }
        if (ageMs > TICK_STALE_MS && state.tickStaleCount >= TICK_STALE_CONFIRM_RUNS
          && Date.now() - Number(state.lastTickRestartAt ?? 0) >= HEALTH_RESTART_INTERVAL_MS) {
          state.lastTickRestartAt = Date.now();
          state.tickStaleCount = 0;
          recordIncident({ at: nowIso(), type: 'TICK_STALE', severity: 'critical', detail: `ageMs=${ageMs}` });
          restartStockApp(`TICK_STALE:${Math.round(ageMs / 1000)}s`, state);
        }
      }
      // 4) AI 파이프라인 정체 감시 — 15분 이상 신규 분석이 없으면 경고하고,
      //    일시정지 상태가 아니면 프로세스를 자동 재시작한다(과거 7시간 고착 재발 방지, 15분 쿨다운).
      if (existsSync(PIPELINE_RUNS_FILE)) {
        const ageMs = Date.now() - statSync(PIPELINE_RUNS_FILE).mtimeMs;
        state.pipelineAgeMs = ageMs;
        const nowMsForCap = Date.now();
        const runsToday = pipelineRunsTodayKst(nowMsForCap);
        const dailyCapReached = runsToday >= PIPELINE_DAILY_CAP;
        // 자정 직후 30분은 전날 파일이 아직 갱신되지 않은 정상 구간이므로 정체로 보지 않는다.
        const midnightGrace = runsToday === 0 && nowMsForCap - kstDayStartMs(nowMsForCap) < 30 * 60_000;
        const pipelineStaleSuppressed = dailyCapReached || midnightGrace;
        state.pipelineRunsToday = runsToday;
        state.pipelineDailyCapReached = dailyCapReached;
        if (!pipelineStaleSuppressed && ageMs > 15 * 60_000 && Date.now() - Number(state.lastPipelineWarnAt ?? 0) >= 30 * 60_000) {
          state.lastPipelineWarnAt = Date.now();
          recordIncident({ at: nowIso(), type: 'PIPELINE_STALE', severity: 'warn', detail: `ageMs=${ageMs}` });
          logLine('INCIDENT', { type: 'PIPELINE_STALE', severity: 'warn', detail: `ageMs=${ageMs}` });
        }
        if (!pipelineStaleSuppressed && ageMs > PIPELINE_STALE_RESTART_MS && !isEnginePaused()
          && Date.now() - Number(state.lastPipelineRestartAt ?? 0) >= PIPELINE_RESTART_INTERVAL_MS) {
          state.lastPipelineRestartAt = Date.now();
          recordIncident({ at: nowIso(), type: 'PIPELINE_STALE_AUTO_RESTART', severity: 'critical', detail: `ageMs=${ageMs}` });
          restartStockApp(`PIPELINE_STALE:${Math.round(ageMs / 1000)}s`, state);
        }
      }
    } catch { /* ignore */ }
  }

  writeState(state);
}

main().catch((error) => {
  logLine('WATCHDOG_ERROR', { error: error instanceof Error ? error.message.slice(0, 200) : 'UNKNOWN' });
  process.exitCode = 1;
});
