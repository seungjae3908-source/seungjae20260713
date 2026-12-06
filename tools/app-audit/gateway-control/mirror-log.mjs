/**
 * mirror-log.mjs — 채널 왕복 이력(터미널 ↔ 텔레그램)을 **한 파일**로 모은다.
 *
 * 왜 필요한가(2026-12-06 사용자 요청):
 *   "PC에서 작업하다 외출해서 폰으로 하고, 돌아와서 PC에서 보면 외출 중에 무슨 일이 있었는지
 *    전부 남아 있어야 한다. 그래야 한쪽에서 작업 중인 걸 깜빡하고 또 보내지 않는다."
 *
 * 계약:
 *   - 이 모듈은 **기록만** 한다(실행하지 않는다). 미러는 표시이지 실행이 아니다.
 *   - 한 줄 = 한 사건. JSONL(mirror.jsonl)이 정본이고, tail 로 보기 좋은 평문(mirror.log)을 함께 쓴다.
 *   - activity.json 은 "지금 누가 무엇을 실행 중인가"의 단일 출처다(배너·중복 방지의 근거).
 *
 * 채널 표기:
 *   telegram(폰/PC 텔레그램) · cli(서버 쉘) · agent(에이전트가 실행한 작업) · system(스케줄러·피크)
 */
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { controlDir, writeJsonAtomic } from './state-store.mjs';

export const MIRROR_CONTRACT = 'goose-gateway-mirror/v1';

const CHANNEL_LABEL = Object.freeze({ telegram: 'TG', cli: 'PC', agent: 'AI', system: 'SYS' });
const MAX_TEXT = 4_000;

export function mirrorPaths(stateRoot) {
  const dir = controlDir(stateRoot);
  return {
    dir,
    jsonl: join(dir, 'mirror.jsonl'),
    log: join(dir, 'mirror.log'),
    activity: join(dir, 'activity.json'),
    banner: join(dir, 'banner.json'),
  };
}

/** KST 시각(HH:MM:SS) — 사용자가 보는 시계와 맞춘다. */
export function kstClock(nowMs = Date.now()) {
  const shifted = new Date(Number(nowMs) + 9 * 3_600_000).toISOString();
  return shifted.slice(11, 19);
}

function oneLine(text) {
  return String(text ?? '').replace(/\s+/gu, ' ').trim().slice(0, 400);
}

/**
 * 미러 한 줄 기록.
 * @param {string} stateRoot
 * @param {{channel?:string, kind?:string, text?:string, meta?:object, atMs?:number}} entry
 */
export function appendMirror(stateRoot, entry = {}) {
  const atMs = Number(entry.atMs ?? Date.now());
  const channel = String(entry.channel ?? 'system');
  const kind = String(entry.kind ?? 'note');
  const record = {
    contract: MIRROR_CONTRACT,
    atMs,
    atIso: new Date(atMs).toISOString(),
    channel,
    kind,
    text: String(entry.text ?? '').slice(0, MAX_TEXT),
    ...(entry.meta && typeof entry.meta === 'object' ? { meta: entry.meta } : {}),
  };
  const paths = mirrorPaths(stateRoot);
  mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
  appendFileSync(paths.jsonl, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  const label = CHANNEL_LABEL[channel] ?? channel.toUpperCase().slice(0, 4);
  appendFileSync(paths.log, `${kstClock(atMs)} [${label}/${kind}] ${oneLine(record.text)}\n`, { mode: 0o600 });
  try { chmodSync(paths.log, 0o600); } catch { /* ignore */ }
  return record;
}

/** 최근 이력(오래된 → 최신 순서로 반환). */
export function readMirror(stateRoot, { limit = 50, sinceMs = null } = {}) {
  const paths = mirrorPaths(stateRoot);
  if (!existsSync(paths.jsonl)) return [];
  let lines = [];
  try { lines = readFileSync(paths.jsonl, 'utf8').split('\n').filter(Boolean); } catch { return []; }
  const out = [];
  for (const line of lines) {
    let record = null;
    try { record = JSON.parse(line); } catch { continue; }
    if (!record || typeof record !== 'object') continue;
    if (sinceMs !== null && Number(record.atMs ?? 0) < Number(sinceMs)) continue;
    out.push(record);
  }
  return out.slice(-Math.max(1, Number(limit) || 50));
}

/** tail 로 보기 좋은 평문 형태. */
export function formatMirror(records = []) {
  return records.map((record) => {
    const label = CHANNEL_LABEL[record.channel] ?? String(record.channel ?? '?').toUpperCase();
    return `${kstClock(record.atMs)} [${label}/${record.kind}] ${oneLine(record.text)}`;
  });
}

/* ── 지금 무엇이 실행 중인가(단일 출처) ─────────────────────────────────── */

export function readActivity(stateRoot) {
  const paths = mirrorPaths(stateRoot);
  try { return JSON.parse(readFileSync(paths.activity, 'utf8')); } catch { return null; }
}

/**
 * 활동 상태 갱신(병합). running 이면 label/채널/시작시각을 남기고, idle 이면 마지막 작업을 보존한다.
 * @param {string} stateRoot
 * @param {{status:'running'|'idle', label?:string, channel?:string, startedAtMs?:number, endedAtMs?:number, owner?:string|null}} patch
 */
export function setActivity(stateRoot, patch = {}) {
  const previous = readActivity(stateRoot) ?? {};
  const status = patch.status === 'running' ? 'running' : 'idle';
  const next = {
    contract: MIRROR_CONTRACT,
    status,
    ...(status === 'running'
      ? {
        label: String(patch.label ?? previous.label ?? '').slice(0, 200),
        channel: String(patch.channel ?? previous.channel ?? 'unknown'),
        startedAtMs: Number(patch.startedAtMs ?? previous.startedAtMs ?? Date.now()),
        owner: patch.owner ?? previous.owner ?? null,
      }
      : {
        lastLabel: String(previous.label ?? previous.lastLabel ?? '').slice(0, 200),
        lastChannel: String(previous.channel ?? previous.lastChannel ?? 'unknown'),
        endedAtMs: Number(patch.endedAtMs ?? Date.now()),
        owner: null,
      }),
    updatedAtIso: new Date().toISOString(),
  };
  writeJsonAtomic(mirrorPaths(stateRoot).activity, next);
  return next;
}

/** 배너/쉘 한 줄 요약. */
export function formatActivity(activity, { nowMs = Date.now() } = {}) {
  if (!activity || typeof activity !== 'object') return '⚪ 대기 중';
  if (activity.status === 'running') {
    const elapsedSec = Math.max(0, Math.round((Number(nowMs) - Number(activity.startedAtMs ?? nowMs)) / 1000));
    const minutes = Math.floor(elapsedSec / 60);
    const elapsed = minutes > 0 ? `${minutes}분` : `${elapsedSec}초`;
    const channel = CHANNEL_LABEL[activity.channel] ?? activity.channel ?? '?';
    return `🟢 진행 중 | ${activity.label || '작업'} | ${channel} 시작 ${kstClock(activity.startedAtMs).slice(0, 5)} (경과 ${elapsed})`;
  }
  if (activity.lastLabel) {
    return `⚪ 대기 중 | 마지막: ${activity.lastLabel} (${kstClock(activity.endedAtMs).slice(0, 5)} 완료)`;
  }
  return '⚪ 대기 중';
}
