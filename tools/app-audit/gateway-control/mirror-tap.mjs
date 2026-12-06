/**
 * mirror-tap.mjs — 채널 왕복 미러 실행기(양방향).
 *
 *  ① 서버(터미널 세션) → 텔레그램 : 터미널에서 나/사용자가 주고받은 발화를 방으로 중계
 *  ② 텔레그램 → 서버(쉘 창)     : 텔레그램 발화를 접속 중인 TTY(/dev/pts/N)에 **표시만** 한다
 *
 * 원칙(2026-12-06 사용자 합의):
 *   - 미러는 **표시**이지 실행이 아니다. Enter 를 누르지 않으므로 셸 명령이 실행되지 않는다.
 *   - 같은 사건을 두 번 보내지 않는다(message id 워터마크 + 전역 커서).
 *   - 시크릿 보호: 토큰/비밀번호 형태는 마스킹한다.
 *   - 게이트웨이(텔레그램) 세션의 기록은 이미 방에 있으므로 **다시 보내지 않는다**(무한 루프 방지).
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { appendMirror, kstClock, mirrorPaths, readMirror } from './mirror-log.mjs';
import { controlDir, writeJsonAtomic } from './state-store.mjs';

export const MIRROR_TAP_CONTRACT = 'goose-gateway-mirror-tap/v1';
export const MIRROR_TAP_FILE = 'mirror-tap.json';
const MAX_USER_CHARS = 400;
const MAX_AGENT_CHARS = 900;

/* ── 마스킹 ─────────────────────────────────────────────────────────────── */


/** 비밀값을 가린다(미러가 방으로 새는 것을 막는다). */
export function maskSecrets(text) {
  let out = String(text ?? '');
  out = out.replace(/(bot\d{6,}:[A-Za-z0-9_-]{20,})/gu, 'bot<MASKED>');
  out = out.replace(/([A-Za-z0-9_-]*(?:TOKEN|PASSWORD|SECRET|API_?KEY)[A-Za-z0-9_]*\s*=\s*)(\S+)/giu, '$1<MASKED>');
  out = out.replace(/(sk-[A-Za-z0-9]{16,})/gu, 'sk-<MASKED>');
  return out;
}

/* ── 세션 DB 행 → 미러 항목 ──────────────────────────────────────────────── */

/** content_json(배열) 에서 사람이 읽을 텍스트만 뽑는다. */
export function extractText(contentJson) {
  let parts = [];
  try { parts = JSON.parse(contentJson); } catch { return ''; }
  if (!Array.isArray(parts)) return '';
  return parts
    .filter((part) => part?.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n')
    .trim();
}

/**
 * 미러할 가치가 있는 행인가.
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
  if (raw.length < 2) return null;
  const limit = role === 'user' ? maxUser : maxAgent;
  const text = maskSecrets(raw).replace(/\s+/gu, ' ').trim().slice(0, limit);
  return { kind: role === 'user' ? 'user' : 'agent', text };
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
      updatedAtIso: doc?.updatedAtIso ?? null,
    };
  } catch {
    return { contract: MIRROR_TAP_CONTRACT, lastMessageId: 0, lastMirrorAtMs: 0, updatedAtIso: null };
  }
}

export function writeTapState(stateRoot, patch = {}) {
  const previous = readTapState(stateRoot);
  const next = {
    contract: MIRROR_TAP_CONTRACT,
    lastMessageId: Number(patch.lastMessageId ?? previous.lastMessageId) || 0,
    lastMirrorAtMs: Number(patch.lastMirrorAtMs ?? previous.lastMirrorAtMs) || 0,
    updatedAtIso: new Date().toISOString(),
  };
  writeJsonAtomic(tapPath(stateRoot), next);
  return next;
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

/**
 * 열려 있는 TTY 에 표시만 한다(입력 아님 → 실행되지 않는다).
 * @returns {{written:string[], failed:string[]}}
 */
export function writeToTtys(line, { ttys = null, fs = { appendFileSync } } = {}) {
  const targets = ttys ?? listActiveTtys();
  const written = [];
  const failed = [];
  for (const tty of targets) {
    try { fs.appendFileSync(tty, line); written.push(tty); }
    catch { failed.push(tty); }
  }
  return { written, failed };
}

/* ── 한 주기 실행 ───────────────────────────────────────────────────────── */

/**
 * 한 번 동기화한다.
 * @param {object} options
 * @param {string} options.stateRoot
 * @param {object} options.db            node:sqlite DatabaseSync
 * @param {(text:string)=>Promise<{ok:boolean}>} options.send   텔레그램 전송
 * @param {string[]} [options.gatewaySessionIds]
 * @param {boolean} [options.pushToTty]
 * @param {string[]} [options.ttys]
 * @param {(entry:object)=>Promise<void>} [options.onMirror]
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
} = {}) {
  const state = readTapState(stateRoot);
  const maxRow = (() => {
    try { return Number(db.prepare('select max(id) as m from messages').get()?.m ?? 0); }
    catch { return 0; }
  })();
  let cursor = state.lastMessageId;
  if (cursor === 0 || bootstrap) cursor = maxRow;   // 최초/부트스트랩은 과거를 훑지 않는다

  let rows = [];
  if (maxRow > cursor) {
    try {
      rows = db.prepare(
        "select id, session_id, role, content_json, created_timestamp from messages where id > ? and role in ('user','assistant') order by id asc limit 40",
      ).all(cursor);
    } catch { rows = []; }
  }

  const forwarded = [];
  let newCursor = cursor;
  for (const row of rows) {
    newCursor = Math.max(newCursor, Number(row.id) || 0);
    const item = classifyRow(row, { gatewaySessionIds });
    if (!item) continue;
    const label = item.kind === 'user' ? '🖥 PC(나)' : '🖥 PC(AI)';
    const sent = await send(`${label}: ${item.text}`);
    forwarded.push({ id: Number(row.id), kind: item.kind, ok: sent?.ok !== false });
    await onMirror?.({ channel: 'cli', kind: item.kind === 'user' ? 'inbound' : 'answer', text: `${label}: ${item.text}` });
  }

  // ② 텔레그램 → TTY 표시
  let pushed = 0;
  if (pushToTty) {
    const pending = readMirror(stateRoot, { limit: 200 })
      .filter((record) => record.channel === 'telegram')
      .filter((record) => Number(record.atMs) > Number(state.lastMirrorAtMs));
    for (const record of pending) {
      const { written } = writeToTtys(formatTtyLine(record), { ttys });
      if (written.length > 0) pushed += 1;
      state.lastMirrorAtMs = Math.max(Number(state.lastMirrorAtMs), Number(record.atMs));
    }
    if (pending.length > 0) {
      writeTapState(stateRoot, { lastMessageId: newCursor, lastMirrorAtMs: state.lastMirrorAtMs });
    }
  }

  if (newCursor !== state.lastMessageId || forwarded.length > 0) {
    writeTapState(stateRoot, { lastMessageId: newCursor, lastMirrorAtMs: state.lastMirrorAtMs });
  }
  return { ok: true, forwarded, pushed, cursor: newCursor, scanned: rows.length };
}
