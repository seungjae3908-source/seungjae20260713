/**
 * mirror-tap.mjs — 채널 왕복 미러 실행기(양방향).
 *
 *  ① 서버(터미널 세션) → 텔레그램 : 터미널에서 나/사용자가 주고받은 발화를 방으로 중계
 *  ② 텔레그램 → 서버(쉘 창)     : 텔레그램 발화를 접속 중인 TTY(/dev/pts/N)에 **표시만** 한다
 *  ③ 텔레그램 작업 로그 → 쉘 창 : 텔레그램 명령으로 에이전트가 하는 일(도구 호출/발화)을 TTY 로 흘린다
 *  ④ 서버 작업 감지 → 방에 "입력 중…": 서버(쉘)에서 작업 중이면 방에도 타이핑 표시를 띄운다
 *
 * 원칙(2026-12-06 사용자 합의):
 *   - 미러는 **표시**이지 실행이 아니다. Enter 를 누르지 않으므로 셸 명령이 실행되지 않는다.
 *   - 서버 → 텔레그램은 **턴이 끝난 최종 답변만** 보낸다(중간 사고 과정·도구 호출은 보내지 않는다).
 *   - 같은 사건을 두 번 보내지 않는다(message id 워터마크 + 세션별 pending + 전역 커서).
 *   - 시크릿 보호: 토큰/비밀번호 형태는 마스킹한다.
 *   - 게이트웨이(텔레그램) 세션의 기록은 이미 방에 있으므로 **다시 보내지 않는다**(무한 루프 방지).
 *     대신 그 세션의 진행 상황은 셸 창(TTY)으로 흘린다(③).
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { kstClock, readMirror } from './mirror-log.mjs';
import { controlDir, writeJsonAtomic } from './state-store.mjs';
import { formatTelegramText } from './telegram-format.mjs';

export const MIRROR_TAP_CONTRACT = 'goose-gateway-mirror-tap/v1';
export const MIRROR_TAP_FILE = 'mirror-tap.json';
const MAX_USER_CHARS = 400;
const MAX_AGENT_CHARS = 900;
/** 최종 답변 1건의 상한(텔레그램 4096자 제한보다 여유). */
export const MAX_FINAL_CHARS = 3_800;
/** 턴이 끝났다고 보는 조용한 시간(이 시간 동안 새 기록이 없으면 최종 답변을 보낸다). */
export const DEFAULT_SETTLE_MS = 5_000;
/** 서버가 "작업 중"이라고 보는 최근 기록 창. */
export const DEFAULT_ACTIVE_TTL_MS = 30_000;
const GATEWAY_WORKDIR = /\/\.config\/goose\/gateway\//u;

/* ── 마스킹 ─────────────────────────────────────────────────────────────── */

/** 비밀값을 가린다(미러가 방으로 새는 것을 막는다). */
export function maskSecrets(text) {
  let out = String(text ?? '');
  out = out.replace(/(bot\d{6,}:[A-Za-z0-9_-]{20,})/gu, 'bot<MASKED>');
  out = out.replace(/([A-Za-z0-9_-]*(?:TOKEN|PASSWORD|SECRET|API_?KEY)[A-Za-z0-9_]*\s*=\s*)(\S+)/giu, '$1<MASKED>');
  out = out.replace(/(sk-[A-Za-z0-9]{16,})/gu, 'sk-<MASKED>');
  return out;
}

/* ── 세션 DB 행 파싱 ────────────────────────────────────────────────────── */

/**
 * 미러하면 안 되는 시스템 주입문(대화 압축 요약·턴 컨텍스트 안내).
 * 사용자가 쓴 글이 아니므로 방에 보내면 소음이 된다.
 */
export function isSystemNoise(text) {
  const value = String(text ?? '').trimStart();
  if (/^# Conversation Summary/u.test(value)) return true;
  if (/^Your context was compacted/u.test(value)) return true;
  if (/^<turn-context>/u.test(value)) return true;
  return false;
}

function parseParts(contentJson) {
  try {
    const parts = typeof contentJson === 'string' ? JSON.parse(contentJson) : contentJson;
    return Array.isArray(parts) ? parts : [];
  } catch { return []; }
}

/** content_json(배열) 에서 사람이 읽을 텍스트만 뽑는다. */
export function extractText(contentJson) {
  return parseParts(contentJson)
    .filter((part) => part?.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n')
    .trim();
}

/**
 * 미러할 가치가 있는 행인가(사용자 발화 판정).
 * @returns {null | {kind:'user'|'agent', text:string}}
 */
export function classifyRow(row, { gatewaySessionIds = [], maxUser = MAX_USER_CHARS, maxAgent = MAX_AGENT_CHARS } = {}) {
  if (!row) return null;
  const sessionId = String(row.session_id ?? '');
  if (!sessionId) return null;
  // 텔레그램(게이트웨이) 세션은 방에 이미 있으므로 되보내지 않는다.
  if (gatewaySessionIds.map(String).includes(sessionId)) return null;
  const role = String(row.role ?? '');
  if (role !== 'user' && role !== 'assistant') return null;
  const raw = extractText(row.content_json);
  if (!raw) return null;
  if (/^<turn-context>/u.test(raw)) return null;          // 턴 컨텍스트 주입
  if (/^\[MIRROR/u.test(raw)) return null;                 // 우리가 쓴 미러 줄
  if (isSystemNoise(raw)) return null;                     // 컨텍스트 압축 요약 등 시스템 주입문
  if (raw.length < 2) return null;
  const limit = role === 'user' ? maxUser : maxAgent;
  const text = maskSecrets(raw).replace(/\s+/gu, ' ').trim().slice(0, limit);
  return { kind: role === 'user' ? 'user' : 'agent', text };
}

/**
 * **턴이 끝난 최종 답변**인가?
 *
 * goose 는 한 턴에서 여러 행을 남긴다: thinking / toolRequest(=아직 작업 중) / text …
 * 최종 답변은 "도구 호출 없이 텍스트만" 있는 행이다. 진행 중 발화(도구 호출이 뒤따르는 행)는
 * 미러하지 않는다 — 사용자 요구: "턴이 끝난 최종답변만 원해".
 *
 * @returns {string} 최종 답변 텍스트(없으면 빈 문자열)
 */
export function extractFinalText(contentJson, { maxChars = MAX_FINAL_CHARS } = {}) {
  const parts = parseParts(contentJson);
  if (parts.length === 0) return '';
  // 도구 호출/응답이 섞여 있으면 그 턴은 아직 진행 중이다.
  if (parts.some((part) => part?.type === 'toolRequest' || part?.type === 'toolResponse')) return '';
  const text = parts
    .filter((part) => part?.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n')
    .trim();
  if (!text) return '';
  if (/^<turn-context>/u.test(text) || /^\[MIRROR/u.test(text)) return '';
  if (isSystemNoise(text)) return '';
  if (text.length < 2) return '';
  return maskSecrets(text).trim().slice(0, maxChars);
}

function summarizeArgs(args, maxArg) {
  if (!args || typeof args !== 'object') return '';
  for (const key of ['command', 'cmd', 'query', 'path', 'pattern', 'url', 'text', 'prompt']) {
    const value = args[key];
    if (typeof value === 'string' && value.trim()) {
      return maskSecrets(value).replace(/\s+/gu, ' ').trim().slice(0, maxArg);
    }
  }
  try { return maskSecrets(JSON.stringify(args)).slice(0, maxArg); } catch { return ''; }
}

/**
 * 텔레그램 명령으로 에이전트가 하는 일(도구 호출·발화)을 셸 창에 흘릴 줄로 바꾼다.
 * thinking 은 소음이므로 넣지 않는다.
 * @returns {{kind:'tool'|'text', name:string, text:string, atMs:number}[]}
 */
export function describeAssistantRow(row, { maxText = 240, maxArg = 160 } = {}) {
  const parts = parseParts(row?.content_json);
  const atMs = Number(row?.created_timestamp) > 0 ? Number(row.created_timestamp) * 1000 : Date.now();
  const out = [];
  for (const part of parts) {
    if (part?.type === 'text' && typeof part.text === 'string' && part.text.trim()) {
      const text = maskSecrets(part.text).replace(/\s+/gu, ' ').trim().slice(0, maxText);
      if (text) out.push({ kind: 'text', name: '', text, atMs });
    } else if (part?.type === 'toolRequest') {
      const value = part?.toolCall?.value ?? {};
      const name = String(value?.name ?? 'tool');
      out.push({ kind: 'tool', name, text: summarizeArgs(value?.arguments, maxArg), atMs });
    }
  }
  return out;
}

/* ── 상태(커서) ─────────────────────────────────────────────────────────── */

export function tapPath(stateRoot) {
  return join(controlDir(stateRoot), MIRROR_TAP_FILE);
}

export function readTapState(stateRoot) {
  try {
    const doc = JSON.parse(readFileSync(tapPath(stateRoot), 'utf8'));
    return {
      contract: MIRROR_TAP_CONTRACT,
      lastMessageId: Number(doc?.lastMessageId ?? 0) || 0,
      lastMirrorAtMs: Number(doc?.lastMirrorAtMs ?? 0) || 0,
      lastLiveLogId: Number(doc?.lastLiveLogId ?? 0) || 0,
      pending: (doc?.pending && typeof doc.pending === 'object') ? doc.pending : {},
      updatedAtIso: doc?.updatedAtIso ?? null,
    };
  } catch {
    return { contract: MIRROR_TAP_CONTRACT, lastMessageId: 0, lastMirrorAtMs: 0, lastLiveLogId: 0, pending: {}, updatedAtIso: null };
  }
}

export function writeTapState(stateRoot, patch = {}) {
  const previous = readTapState(stateRoot);
  const next = {
    contract: MIRROR_TAP_CONTRACT,
    lastMessageId: Number(patch.lastMessageId ?? previous.lastMessageId) || 0,
    lastMirrorAtMs: Number(patch.lastMirrorAtMs ?? previous.lastMirrorAtMs) || 0,
    lastLiveLogId: Number(patch.lastLiveLogId ?? previous.lastLiveLogId) || 0,
    pending: patch.pending ?? previous.pending ?? {},
    updatedAtIso: new Date().toISOString(),
  };
  writeJsonAtomic(tapPath(stateRoot), next);
  return next;
}

/* ── DB 조회 ────────────────────────────────────────────────────────────── */

function maxMessageId(db) {
  try { return Number(db.prepare('select max(id) as m from messages').get()?.m ?? 0) || 0; }
  catch { return 0; }
}

function selectNewRows(db, fromId, { limit = 200 } = {}) {
  try {
    return db.prepare(
      'select id, session_id, role, content_json, created_timestamp from messages where id > ? order by id asc limit ?',
    ).all(fromId, limit);
  } catch {
    try {
      return db.prepare(
        'select id, session_id, role, content_json, created_timestamp from messages where id > ? order by id asc limit 200',
      ).all(fromId);
    } catch { return []; }
  }
}

/**
 * 서버(쉘) 세션이 지금 작업 중인가 — 최근 창(activeTtlMs) 안에 기록이 있으면 작업 중으로 본다.
 * 게이트웨이(텔레그램) 세션은 제외한다(그쪽은 이미 방에서 진행 중).
 * @returns {{busy:boolean, sessionId:string|null, role:string|null, atMs:number}}
 */
export function detectServerActivity({ db, gatewaySessionIds = [], nowMs = Date.now(), activeTtlMs = DEFAULT_ACTIVE_TTL_MS } = {}) {
  const idle = { busy: false, sessionId: null, role: null, atMs: 0 };
  if (!db) return idle;
  const sinceSec = Math.floor((Number(nowMs) - Number(activeTtlMs)) / 1000);
  let rows = [];
  try {
    rows = db.prepare(
      "select m.id, m.session_id, m.role, m.created_timestamp, s.session_type, s.working_dir from messages m left join sessions s on s.id = m.session_id where m.created_timestamp > ? and m.role in ('user','assistant') order by m.id desc limit 20",
    ).all(sinceSec);
  } catch { return idle; }
  const excluded = new Set(gatewaySessionIds.map(String).filter(Boolean));
  for (const row of rows ?? []) {
    const sessionId = String(row?.session_id ?? '');
    if (!sessionId || excluded.has(sessionId)) continue;
    if (String(row?.session_type ?? '') === 'gateway') continue;
    if (GATEWAY_WORKDIR.test(String(row?.working_dir ?? ''))) continue;
    return { busy: true, sessionId, role: String(row?.role ?? ''), atMs: Number(row?.created_timestamp ?? 0) * 1000 };
  }
  return idle;
}

/* ── TTY 표시(텔레그램 → 셸 창) ─────────────────────────────────────────── */

/** 현재 접속 중인 TTY 목록(예: ['/dev/pts/0','/dev/pts/1']). who 출력을 파싱한다. */
export function listActiveTtys({ whoOutput = null, runWho = null } = {}) {
  let raw = whoOutput;
  if (raw === null) {
    try { raw = (runWho ?? (() => execFileSync('who', ['-s'], { encoding: 'utf8', timeout: 3_000 })))(); }
    catch { raw = ''; }
  }
  const names = new Set();
  for (const line of String(raw ?? '').split('\n')) {
    const match = /^\S+\s+(pts\/\d+)\s/u.exec(line.trim());
    if (match) names.add(`/dev/${match[1]}`);
  }
  return [...names];
}

/** 셸 창에 보여줄 한 줄(ANSI 로 흐리게). */
export function formatTtyLine(record, { width = 100 } = {}) {
  const label = record?.channel === 'telegram' ? 'TG' : String(record?.channel ?? '?').toUpperCase();
  const clock = kstClock(record?.atMs ?? Date.now()).slice(0, 5);
  const who = record?.kind === 'inbound' ? '사용자' : (record?.kind === 'control' ? '제어' : '작업');
  const body = String(record?.text ?? '').replace(/\s+/gu, ' ').trim().slice(0, Math.max(20, width));
  return `\r\n\u001b[2m[${label} ${clock}] ${who}: ${body}\u001b[0m\r\n`;
}

/** 텔레그램 작업의 실시간 로그 한 줄(③). */
export function formatLiveLogLine(entry, { width = 110 } = {}) {
  const clock = kstClock(entry?.atMs ?? Date.now()).slice(0, 5);
  const icon = entry?.kind === 'tool' ? '🔧' : '💬';
  const tag = entry?.name ? `${entry.name}: ` : '';
  const body = String(entry?.text ?? '').replace(/\s+/gu, ' ').trim().slice(0, Math.max(20, width));
  return `\r\n\u001b[2m[TG작업 ${clock}] ${icon} ${tag}${body}\u001b[0m\r\n`;
}

/**
 * 열려 있는 TTY 에 표시만 한다(입력 아님 → 실행되지 않는다).
 * @returns {{written:string[], failed:string[]}}
 */
export function writeToTtys(line, { ttys = null, fs = null } = {}) {
  const targets = ttys ?? listActiveTtys();
  const written = [];
  const failed = [];
  const write = fs?.appendFileSync ?? appendFileSync;
  for (const tty of targets) {
    try { write(tty, line); written.push(tty); }
    catch { failed.push(tty); }
  }
  return { written, failed };
}

/* ── 한 주기 실행 ───────────────────────────────────────────────────────── */

/**
 * 한 번 동기화한다.
 * @param {object} options
 * @param {string} options.stateRoot
 * @param {object} options.db              node:sqlite DatabaseSync(읽기 전용)
 * @param {(text:string)=>Promise<{ok:boolean}>} options.send   텔레그램 전송
 * @param {string[]} [options.gatewaySessionIds]
 * @param {boolean} [options.pushToTty]
 * @param {string[]} [options.ttys]
 * @param {(entry:object)=>Promise<void>} [options.onMirror]
 * @param {number} [options.nowMs]
 * @param {boolean} [options.bootstrap]
 * @param {number} [options.settleMs]      턴 종료 판정(조용한 시간)
 * @param {boolean} [options.liveLog]      텔레그램 작업 로그를 쉘 창에 흘릴지
 * @param {number} [options.maxLiveLines]  한 주기 최대 로그 줄 수
 * @param {(info:object)=>Promise<void>} [options.sendTyping]  "입력 중…" 전송
 * @param {number} [options.activeTtlMs]
 * @param {object} [options.serverBusy]    주입(테스트)
 */
export async function runTapOnce({
  stateRoot,
  db,
  send,
  gatewaySessionIds = [],
  pushToTty = true,
  ttys = null,
  onMirror = null,
  nowMs = Date.now(),
  bootstrap = false,
  settleMs = DEFAULT_SETTLE_MS,
  liveLog = true,
  maxLiveLines = 12,
  sendTyping = null,
  activeTtlMs = DEFAULT_ACTIVE_TTL_MS,
  serverBusy = null,
} = {}) {
  const state = readTapState(stateRoot);
  const maxRow = maxMessageId(db);
  let cursor = state.lastMessageId;
  let liveFrom = state.lastLiveLogId;
  if (cursor === 0 || bootstrap) cursor = maxRow;      // 최초/부트스트랩은 과거를 훑지 않는다
  if (liveFrom === 0 || bootstrap) liveFrom = maxRow;

  const scanFrom = Math.min(cursor, liveFrom);
  const rows = maxRow > scanFrom ? selectNewRows(db, scanFrom, { limit: 200 }) : [];

  const gatewayIds = new Set(gatewaySessionIds.map(String).filter(Boolean));
  const pending = { ...state.pending };
  const lastSeen = {};
  const out = [];      // 텔레그램으로 보낼 것(순서 보존)
  const liveRows = [];
  let newCursor = cursor;
  let newLiveId = liveFrom;

  for (const row of rows) {
    const id = Number(row?.id) || 0;
    if (!id) continue;
    const sessionId = String(row?.session_id ?? '');
    const isGateway = gatewayIds.has(sessionId);
    const rowAtMs = Number(row?.created_timestamp) > 0 ? Number(row.created_timestamp) * 1000 : 0;

    // ③ 텔레그램 작업 로그 → 쉘 창(게이트웨이 세션의 진행만 흘린다)
    if (liveLog && isGateway && id > liveFrom && String(row?.role ?? '') === 'assistant') liveRows.push(row);
    if (id > liveFrom) newLiveId = Math.max(newLiveId, id);

    if (id <= cursor) continue;               // 이미 중계한 행
    newCursor = Math.max(newCursor, id);
    if (isGateway) continue;                  // ①에서 제외(루프 방지)

    lastSeen[sessionId] = Math.max(lastSeen[sessionId] ?? 0, rowAtMs);
    const role = String(row?.role ?? '');

    if (role === 'user') {
      const item = classifyRow(row, { gatewaySessionIds });
      if (!item) continue;
      const held = pending[sessionId];
      if (held) {                             // 새 턴 시작 = 이전 턴 종료 → 최종 답변 먼저 보낸다
        out.push({ id: Number(held.lastId) || id, kind: 'agent', text: held.text });
        delete pending[sessionId];
      }
      out.push({ id, kind: 'user', text: item.text });
      continue;
    }

    if (role !== 'assistant') continue;
    const finalText = extractFinalText(row.content_json);
    if (!finalText) {
      // 아직 진행 중(도구 호출 포함). 최종 답변 후보의 타이머만 늦춘다.
      if (pending[sessionId]) pending[sessionId].lastSeenAtMs = Math.max(Number(pending[sessionId].lastSeenAtMs ?? 0), rowAtMs);
      continue;
    }
    const held = pending[sessionId];
    const merged = held && Number(held.lastId) !== id && held.text !== finalText
      ? `${held.text}\n\n${finalText}`
      : finalText;
    pending[sessionId] = { lastId: id, text: merged.slice(0, MAX_FINAL_CHARS), atMs: rowAtMs, lastSeenAtMs: rowAtMs };
  }

  // 턴 종료 판정: 그 세션이 settleMs 동안 조용하면 최종 답변을 보낸다(다음 턴을 기다리지 않는다).
  for (const [sessionId, held] of Object.entries(pending)) {
    const quietFrom = Math.max(Number(held?.lastSeenAtMs ?? 0), Number(held?.atMs ?? 0), Number(lastSeen[sessionId] ?? 0));
    const idleMs = Number(nowMs) - quietFrom;
    const stale = idleMs > 30 * 60_000;
    if (idleMs >= Number(settleMs) || stale) {
      if (!stale && held?.text) out.push({ id: Number(held.lastId) || 0, kind: 'agent', text: held.text });
      delete pending[sessionId];
    }
  }

  // ① 서버 → 텔레그램(최종 답변 + 사용자 발화만)
  const forwarded = [];
  for (const item of out) {
    const label = item.kind === 'user' ? '🖥 PC(나)' : '🖥 PC(AI)';
    // 사용자 요구(2026-12-07): "줄바꿈. 글씨정렬해서 보내게 해줘".
    // PC(AI) 최종 답변도 게이트웨이 답변과 **같은 규칙**으로 정리해 보낸다(기호 제거·제목/목록 정렬·긴 줄 끊기).
    // 사용자 발화는 한 줄이라 그대로 붙인다(짧은 말에 빈 줄을 넣으면 오히려 어지럽다).
    const text = item.kind === 'user'
      ? `${label}: ${item.text}`
      : `${label}\n\n${formatTelegramText(item.text, { maxChars: MAX_FINAL_CHARS })}`;
    const sent = await send(text);
    forwarded.push({ id: item.id, kind: item.kind, ok: sent?.ok !== false });
    await onMirror?.({ channel: 'cli', kind: item.kind === 'user' ? 'inbound' : 'answer', text });
  }

  // ② 텔레그램 → TTY 표시(표시 전용)
  let pushed = 0;
  let nextMirrorAtMs = Number(state.lastMirrorAtMs);
  if (pushToTty) {
    const fresh = readMirror(stateRoot, { limit: 200 })
      .filter((record) => record.channel === 'telegram')
      .filter((record) => Number(record.atMs) > Number(state.lastMirrorAtMs));
    for (const record of fresh) {
      const { written } = writeToTtys(formatTtyLine(record), { ttys });
      if (written.length > 0) pushed += 1;
      nextMirrorAtMs = Math.max(nextMirrorAtMs, Number(record.atMs));
    }
  }

  // ③ 텔레그램 작업 로그 → TTY
  let livePushed = 0;
  if (pushToTty && liveLog && liveRows.length > 0) {
    const entries = [];
    for (const row of liveRows) {
      for (const entry of describeAssistantRow(row)) {
        if (entries.length >= Number(maxLiveLines)) break;
        entries.push(entry);
      }
      if (entries.length >= Number(maxLiveLines)) break;
    }
    for (const entry of entries) {
      const { written } = writeToTtys(formatLiveLogLine(entry), { ttys });
      if (written.length > 0) livePushed += 1;
    }
  }

  // ④ 서버 작업 감지 → 방에 "입력 중…"
  const activity = serverBusy ?? detectServerActivity({ db, gatewaySessionIds, nowMs, activeTtlMs });
  if (activity?.busy && typeof sendTyping === 'function') {
    try { await sendTyping({ sessionId: activity.sessionId, label: '🖥 서버(PC) 작업 중' }); } catch { /* 표시 실패는 무시 */ }
  }

  writeTapState(stateRoot, {
    lastMessageId: newCursor,
    lastMirrorAtMs: nextMirrorAtMs,
    lastLiveLogId: newLiveId,
    pending,
  });
  return { ok: true, forwarded, pushed, livePushed, cursor: newCursor, liveCursor: newLiveId, scanned: rows.length, serverBusy: activity };
}
