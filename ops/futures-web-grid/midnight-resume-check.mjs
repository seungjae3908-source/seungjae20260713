#!/usr/bin/env node
// KST 자정 이후 파이프라인 자동 재개 확인 스크립트(2026-12-21).
// - 파이프라인 일일 상한(251회)이 KST 자정에 리셋되어 첫 실행이 정상 기록되는지
// - watchdog 이 자정 직후 유예(30분) 동안 오탐 재시작을 하지 않았는지
// 를 확인해 /var/lib/stock-app-watchdog/midnight-check.json 에 남긴다(읽기 전용, 재시작·수정 없음).
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';

const STATE_DIR = process.env.STOCK_WATCHDOG_DIR || '/var/lib/stock-app-watchdog';
const PIPELINE_RUNS_FILE = process.env.STOCK_WATCHDOG_PIPELINE_RUNS || '/opt/stock-app/data/futures-web-grid/agent_pipeline_runs.json';
const STATE_FILE = path.join(STATE_DIR, 'state.json');
const OUT_FILE = path.join(STATE_DIR, 'midnight-check.json');

function kstDayStartMs(nowMs) {
  const kstDate = new Date(nowMs + 9 * 60 * 60_000).toISOString().slice(0, 10);
  return Date.parse(`${kstDate}T00:00:00+09:00`);
}

function readJson(file, fallback) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return fallback; }
}

const nowMs = Date.now();
const dayStartMs = kstDayStartMs(nowMs);
const kstDate = new Date(nowMs + 9 * 60 * 60_000).toISOString().slice(0, 10);
const runs = readJson(PIPELINE_RUNS_FILE, []);
const todayRuns = (Array.isArray(runs) ? runs : [])
  .filter((run) => {
    const at = Date.parse(run?.created_at ?? '');
    return Number.isFinite(at) && at >= dayStartMs;
  })
  .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
const state = readJson(STATE_FILE, {});
let restartsSinceMidnight = [];
try {
  restartsSinceMidnight = readFileSync(path.join(STATE_DIR, 'watchdog.log'), 'utf8')
    .split('\n')
    .filter((line) => line.includes('"RESTARTED"'))
    .map((line) => { try { return JSON.parse(line.trim()); } catch { return null; } })
    .filter((entry) => entry && Date.parse(entry.at) >= dayStartMs);
} catch { /* 로그 없음 */ }

const report = {
  checkedAt: new Date(nowMs).toISOString(),
  kstDate,
  minutesSinceKstMidnight: Math.round((nowMs - dayStartMs) / 60_000),
  runsSinceMidnight: todayRuns.length,
  firstRunSinceMidnightAt: todayRuns[0]?.created_at ?? null,
  lastRunSinceMidnightAt: todayRuns.at(-1)?.created_at ?? null,
  lastRunSymbol: todayRuns.at(-1)?.symbol ?? null,
  watchdog: {
    lastRunAt: state.lastRunAt ?? null,
    runs: state.runs ?? null,
    pipelineRunsToday: state.pipelineRunsToday ?? null,
    pipelineDailyCapReached: state.pipelineDailyCapReached ?? null,
    pipelineAgeMs: state.pipelineAgeMs ?? null,
    tickAgeMs: state.tickAgeMs ?? null,
    healthFailures: state.healthFailures ?? null,
  },
  restartsSinceMidnight,
  resumed: todayRuns.length > 0,
  falseRestart: restartsSinceMidnight.some((entry) => String(entry.reason ?? '').startsWith('PIPELINE_STALE')),
};

try {
  mkdirSync(STATE_DIR, { recursive: true });
  writeFileSync(OUT_FILE, JSON.stringify(report, null, 2));
} catch (error) {
  console.error('[midnight-resume-check] write failed', error instanceof Error ? error.message : 'UNKNOWN');
}
console.log('[midnight-resume-check]', JSON.stringify(report));
process.exit(report.resumed && !report.falseRestart ? 0 : 2);
