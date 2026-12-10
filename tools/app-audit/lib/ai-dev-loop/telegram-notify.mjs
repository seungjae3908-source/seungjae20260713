/**
 * AI_DEV_LOOP_TELEGRAM_V1 — 무인 개발 루프 알림 모듈.
 *
 * 지시(3항) 대응:
 *   - 시작(LOOP_START), 단계 완료·교차검토 통과(STAGE_COMPLETE), 피크 일시정지(PEAK_PAUSE),
 *     재개(RESUME), 실패/승인 대기/재개 불가(FAILURE | APPROVAL_WAITING | UNRESUMABLE)
 *   - 22:00–08:00 KST 일반 알림은 보류했다가 08:00 이후 발송
 *   - 피크 일시정지·재개는 운영 알림이므로 야간 보류 예외
 *   - dedupeKey 중복 발송 차단(영속 원장)
 *   - Gemini+Groq 양측 교차검토가 모두 확인되지 않으면 "교차검토 통과"로 표시하지 않는다
 *   - 기본 dry-run(실발송 없음). 실발송은 mode=LIVE + 설정이 모두 있을 때만.
 *
 * 실제 전송은 research-production/src/ops-watchdog-v1.mjs 의 sendOpsTelegramV1 을 재사용한다
 * (IPv6/IPv4 폴백 타임아웃 처리와 ok:false 판정이 이미 들어 있음).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync, openSync, fsyncSync, closeSync, renameSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { sha256Hex } from './queue-merge-writer.mjs';
import { kstPartsV1, kstIsoV1 } from './peak-window.mjs';
import { opsTelegramConfigV1, sendOpsTelegramV1 } from '../../../../research-production/src/ops-watchdog-v1.mjs';

export const NOTIFY_CONTRACT_V1 = 'ai-dev-loop-telegram/v1';

export const NOTIFY_TYPES_V1 = Object.freeze([
  'LOOP_START',
  'STAGE_COMPLETE',
  'PEAK_PAUSE',
  'RESUME',
  'FAILURE',
  'APPROVAL_WAITING',
  'UNRESUMABLE',
]);

/** 야간 보류(22:00–08:00 KST). 운영 알림(피크 정지/재개)은 예외. */
export const QUIET_HOURS_V1 = Object.freeze({ startMinute: 22 * 60, endMinute: 8 * 60, label: '22:00–08:00 KST' });
export const QUIET_HOURS_EXEMPT_TYPES_V1 = Object.freeze(['PEAK_PAUSE', 'RESUME']);

/** 알림 문구는 "무엇이 확인됐는지"만 적는다. 확인 안 된 것을 통과로 쓰지 않는다. */
export const CROSS_REVIEW_PASS_LABEL = '교차검토 통과';
export const CROSS_REVIEW_UNVERIFIED_LABEL = '교차검토 미확인(Gemini/Groq 양측 확인 안 됨)';
export const CROSS_REVIEW_CONFLICT_LABEL = '교차검토 불일치(CONFLICTING — 자동 완료 금지)';

/** 교차검토 판정(엄격): AGREED 만 자동 완료 근거가 된다. */
export const CROSS_REVIEW_VERDICTS_V1 = Object.freeze(['AGREED', 'CONFLICTING', 'REVIEW_INCOMPLETE']);

export function ledgerPathV1(stateRoot) {
  return join(resolve(String(stateRoot)), 'ai-dev-loop', 'notify-ledger.json');
}

const LEDGER_MAX_ENTRIES = 500;
const LEDGER_TTL_MS = 7 * 24 * 60 * 60_000;

export function readNotifyLedgerV1(stateRoot) {
  const path = ledgerPathV1(stateRoot);
  if (!existsSync(path)) return { version: 1, sent: [], pending: [] };
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    return {
      version: 1,
      sent: Array.isArray(parsed.sent) ? parsed.sent : [],
      pending: Array.isArray(parsed.pending) ? parsed.pending : [],
    };
  } catch {
    return { version: 1, sent: [], pending: [] };
  }
}

export function writeNotifyLedgerV1(stateRoot, ledger) {
  const path = ledgerPathV1(stateRoot);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  const payload = `${JSON.stringify(ledger, null, 2)}\n`;
  writeFileSync(tmp, payload, { mode: 0o600, flag: 'wx' });
  const fd = openSync(tmp, 'r+');
  try { fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(tmp, path);
  return { bytes: Buffer.byteLength(payload), sha256: sha256Hex(payload) };
}

export function inQuietHoursV1(nowMs) {
  const parts = kstPartsV1(nowMs);
  const minute = parts.minuteOfDay;
  const { startMinute, endMinute } = QUIET_HOURS_V1;
  // 자정을 넘는 구간
  const quiet = startMinute > endMinute ? (minute >= startMinute || minute < endMinute) : (minute >= startMinute && minute < endMinute);
  return Object.freeze({ quiet, minuteOfDay: minute, resumeAtMinuteOfDay: endMinute });
}

function nextQuietEndMsV1(nowMs) {
  const parts = kstPartsV1(nowMs);
  const deltaMinutes = (QUIET_HOURS_V1.endMinute - parts.minuteOfDay + 1440) % 1440 || 1440;
  return nowMs + (deltaMinutes * 60_000) - ((nowMs + (9 * 60 * 60_000)) % 60_000);
}

/**
 * 발송 여부 결정(순수).
 * 반환: { send, reason, deferUntilMs }
 *   reason: SEND_NOW | DEFER_QUIET_HOURS | DUPLICATE_SUPPRESSED | SEND_NOW_PEAK_EXEMPT
 *
 * mode: 'LIVE' | 'DRY_RUN' | null(미지정 = 발송 주체 무관 중복 차단).
 *   dry-run 은 "확인용 기록"일 뿐 실제 발송이 아니므로, dry-run 기록이 실발송을 막아서는 안 된다.
 *   따라서 mode 가 주어지면 원장 항목의 sender(기본 'LIVE')가 같은 종류일 때만 중복으로 본다.
 */
export function decideNotificationV1({ type, nowMs = Date.now(), dedupeKey, ledger = { sent: [], pending: [] }, mode = null } = {}) {
  const key = String(dedupeKey ?? '').trim();
  if (!NOTIFY_TYPES_V1.includes(type)) {
    return Object.freeze({ send: false, reason: 'UNKNOWN_TYPE', deferUntilMs: null });
  }
  if (!key) return Object.freeze({ send: false, reason: 'DEDUPE_KEY_REQUIRED', deferUntilMs: null });
  const sameSender = (entry) => mode === null || (entry.sender ?? 'LIVE') === mode;
  if (ledger.sent.some((entry) => entry.dedupeKey === key && sameSender(entry))) {
    return Object.freeze({ send: false, reason: 'DUPLICATE_SUPPRESSED', deferUntilMs: null });
  }
  if (ledger.pending.some((entry) => entry.dedupeKey === key && sameSender(entry))) {
    return Object.freeze({ send: false, reason: 'ALREADY_PENDING', deferUntilMs: null });
  }
  const quiet = inQuietHoursV1(nowMs);
  if (quiet.quiet && !QUIET_HOURS_EXEMPT_TYPES_V1.includes(type)) {
    return Object.freeze({ send: false, reason: 'DEFER_QUIET_HOURS', deferUntilMs: nextQuietEndMsV1(nowMs) });
  }
  if (quiet.quiet) {
    return Object.freeze({ send: true, reason: 'SEND_NOW_PEAK_EXEMPT', deferUntilMs: null });
  }
  return Object.freeze({ send: true, reason: 'SEND_NOW', deferUntilMs: null });
}

/**
 * 교차검토 요약. gemini 와 groq 가 "둘 다" 응답했고 판정이 있을 때만 통과로 표시한다.
 * 한쪽이라도 실패/미확인/타임아웃이면 CROSS_REVIEW_PASS_LABEL 을 쓰지 않는다.
 */
export function buildCrossReviewSummaryV1({ gemini = null, groq = null, taskId = null, evidenceDigest = null } = {}) {
  const legOk = (leg) => Boolean(leg && leg.ok === true && String(leg.decision ?? '').trim() && !leg.errorCode);
  const geminiOk = legOk(gemini);
  const groqOk = legOk(groq);
  const bothVerified = geminiOk && groqOk;
  const decisions = [gemini?.decision, groq?.decision].filter(Boolean);
  // 엄격 계약: 양측 확인 + 동일 판정 = AGREED(자동 완료 가능) / 양측 확인 + 불일치 = CONFLICTING(자동 완료 금지) /
  //           한쪽이라도 누락·실패 = REVIEW_INCOMPLETE(완료 금지).
  const verdict = !bothVerified ? 'REVIEW_INCOMPLETE' : (String(gemini.decision) === String(groq.decision) ? 'AGREED' : 'CONFLICTING');
  const agreement = verdict === 'AGREED' ? 'AGREED' : (verdict === 'CONFLICTING' ? 'CONFLICTING' : 'UNVERIFIED');
  const label = verdict === 'AGREED' ? CROSS_REVIEW_PASS_LABEL : (verdict === 'CONFLICTING' ? CROSS_REVIEW_CONFLICT_LABEL : CROSS_REVIEW_UNVERIFIED_LABEL);
  const conflictDetail = verdict === 'CONFLICTING'
    ? `충돌: Gemini=${gemini.decision} (${gemini.model ?? 'model?'}) vs Groq=${groq.decision} (${groq.model ?? 'model?'})`
    : null;
  const lines = [
    `작업: ${taskId ?? '(없음)'}`,
    `Gemini: ${geminiOk ? `${gemini.decision} (${gemini.model ?? 'model?'})` : `미확인${gemini?.errorCode ? ` [${gemini.errorCode}]` : ''}`}`,
    `Groq: ${groqOk ? `${groq.decision} (${groq.model ?? 'model?'})` : `미확인${groq?.errorCode ? ` [${groq.errorCode}]` : ''}`}`,
    `판정: ${verdict === 'AGREED' ? `${CROSS_REVIEW_PASS_LABEL} — AGREED` : label}`,
  ];
  if (conflictDetail) lines.push(conflictDetail);
  return Object.freeze({
    contract: NOTIFY_CONTRACT_V1,
    verdict,
    bothVerified,
    autoDoneAllowed: verdict === 'AGREED',
    label,
    agreement,
    conflictDetail,
    opinions: Object.freeze({ gemini: gemini?.decision ?? null, groq: groq?.decision ?? null }),
    decisions: Object.freeze(decisions),
    evidenceDigest,
    text: lines.join('\n'),
  });
}

function defaultDedupeKey(parts) {
  return sha256Hex(JSON.stringify(parts));
}

export function composeMessageV1({ type, payload = {}, nowMs = Date.now(), crossReview = null } = {}) {
  const header = `[AI 개발 루프] ${type}`;
  const stamp = `시각: ${kstIsoV1(nowMs)}`;
  const lines = [header, stamp];
  if (payload.taskId) lines.push(`작업: ${payload.taskId}`);
  if (payload.reason) lines.push(`사유: ${payload.reason}`);
  if (payload.resumeAtKst) lines.push(`재개 예정: ${payload.resumeAtKst}`);
  if (payload.detail) lines.push(String(payload.detail));
  if (type === 'STAGE_COMPLETE') {
    lines.push(crossReview ? crossReview.text : CROSS_REVIEW_UNVERIFIED_LABEL);
  }
  lines.push(`안전: executionAuthority=NONE / liveTrading=false / paidFallback=false`);
  const text = lines.join('\n');
  const dedupeKey = payload.dedupeKey ?? defaultDedupeKey({ type, taskId: payload.taskId ?? null, reason: payload.reason ?? null, phase: payload.phase ?? null, kstDate: kstIsoV1(nowMs).slice(0, 10) });
  return Object.freeze({ type, text, dedupeKey, kstIso: kstIsoV1(nowMs) });
}

export function resolveNotifyModeV1(env = process.env) {
  // 실발송은 정확히 'LIVE' 일 때만. 소문자/오타/미설정은 모두 dry-run(fail-closed).
  const mode = String(env?.AI_DEV_LOOP_NOTIFY_MODE ?? '').trim();
  return mode === 'LIVE' ? 'LIVE' : 'DRY_RUN';
}

/**
 * 알림 1건 처리:
 *   1) decide → 보류/중복/발송 판정
 *   2) dry-run 이면 전송하지 않고 sender:'DRY_RUN' 으로 원장에만 기록
 *   3) LIVE 면 sendOpsTelegramV1 로 전송, 성공 시에만 sent 기록(실패는 pending 유지)
 */
export async function notifyV1({
  stateRoot,
  type,
  payload = {},
  nowMs = Date.now(),
  crossReview = null,
  env = process.env,
  fetchImpl = globalThis.fetch,
  dryRun = null,
  // sender 주입: 다른 채널(스레드 포함)로 보내야 할 때 사용. 기본은 ops-watchdog 재사용.
  sender = null,
} = {}) {
  if (!stateRoot) throw new Error('STATE_ROOT_REQUIRED');
  const mode = dryRun === null ? resolveNotifyModeV1(env) : (dryRun ? 'DRY_RUN' : 'LIVE');
  const ledger = readNotifyLedgerV1(stateRoot);
  const message = composeMessageV1({ type, payload, nowMs, crossReview });
  const decision = decideNotificationV1({ type, nowMs, dedupeKey: message.dedupeKey, ledger, mode });

  if (decision.reason === 'DUPLICATE_SUPPRESSED' || decision.reason === 'ALREADY_PENDING' || decision.reason === 'UNKNOWN_TYPE' || decision.reason === 'DEDUPE_KEY_REQUIRED') {
    return Object.freeze({ sent: false, mode, message, decision, reason: decision.reason });
  }
  if (decision.reason === 'DEFER_QUIET_HOURS') {
    const nextLedger = {
      ...ledger,
      pending: [...ledger.pending, { dedupeKey: message.dedupeKey, type, text: message.text, createdAtIso: new Date(nowMs).toISOString(), dueAtMs: decision.deferUntilMs, sender: mode }],
    };
    writeNotifyLedgerV1(stateRoot, nextLedger);
    return Object.freeze({ sent: false, deferred: true, mode, message, decision, reason: 'DEFER_QUIET_HOURS' });
  }

  if (mode === 'DRY_RUN') {
    const nextLedger = {
      sent: [...ledger.sent, { dedupeKey: message.dedupeKey, type, sentAtIso: new Date(nowMs).toISOString(), sender: 'DRY_RUN', textDigest: sha256Hex(message.text) }],
      pending: ledger.pending,
    };
    writeNotifyLedgerV1(stateRoot, { version: 1, ...pruneLedgerV1(nextLedger, nowMs) });
    return Object.freeze({ sent: false, dryRun: true, mode, message, decision, reason: 'DRY_RUN_RECORDED' });
  }

  const config = opsTelegramConfigV1(env);
  if (!config && typeof sender !== 'function') {
    return Object.freeze({ sent: false, mode, message, decision, reason: 'TELEGRAM_CONFIG_MISSING_OR_INVALID' });
  }
  try {
    if (typeof sender === 'function') await sender(message.text);
    else await sendOpsTelegramV1(config, message.text, fetchImpl);
    const nextLedger = {
      sent: [...ledger.sent, { dedupeKey: message.dedupeKey, type, sentAtIso: new Date(nowMs).toISOString(), sender: 'LIVE' }],
      pending: ledger.pending.filter((entry) => !(entry.dedupeKey === message.dedupeKey && (entry.sender ?? 'LIVE') === 'LIVE')),
    };
    writeNotifyLedgerV1(stateRoot, { version: 1, ...pruneLedgerV1(nextLedger, nowMs) });
    return Object.freeze({ sent: true, mode, message, decision, reason: 'SENT', channel: typeof sender === 'function' ? 'INJECTED_SENDER' : 'OPS_TELEGRAM' });
  } catch (error) {
    return Object.freeze({ sent: false, mode, message, decision, reason: 'SEND_FAILED', errorCode: String(error?.message ?? 'UNKNOWN').slice(0, 120) });
  }
}

/** 08:00 이후 보류분 발송(dry-run 이면 원장에서만 정리). */
export async function flushDeferredV1({ stateRoot, nowMs = Date.now(), env = process.env, fetchImpl = globalThis.fetch, dryRun = null, sender = null } = {}) {
  const mode = dryRun === null ? resolveNotifyModeV1(env) : (dryRun ? 'DRY_RUN' : 'LIVE');
  const ledger = readNotifyLedgerV1(stateRoot);
  const quiet = inQuietHoursV1(nowMs);
  const results = [];
  if (quiet.quiet) return Object.freeze({ flushed: [], reason: 'STILL_QUIET_HOURS', mode });
  const due = ledger.pending.filter((entry) => (entry.sender ?? 'LIVE') === mode && Number(entry.dueAtMs ?? 0) <= nowMs);
  if (due.length === 0) return Object.freeze({ flushed: [], reason: 'NO_DUE_PENDING', mode });
  const config = mode === 'LIVE' && typeof sender !== 'function' ? opsTelegramConfigV1(env) : null;
  const sent = [];
  for (const entry of due) {
    if (mode === 'DRY_RUN') {
      sent.push({ dedupeKey: entry.dedupeKey, sender: 'DRY_RUN' });
      continue;
    }
    if (!config && typeof sender !== 'function') return Object.freeze({ flushed: sent, reason: 'TELEGRAM_CONFIG_MISSING_OR_INVALID', mode });
    try {
      if (typeof sender === 'function') await sender(entry.text);
      else await sendOpsTelegramV1(config, entry.text, fetchImpl);
      sent.push({ dedupeKey: entry.dedupeKey, sender: 'LIVE' });
    } catch (error) {
      results.push({ dedupeKey: entry.dedupeKey, errorCode: String(error?.message ?? 'UNKNOWN').slice(0, 80) });
    }
  }
  const sentKeys = new Set(sent.map((entry) => `${entry.sender ?? 'LIVE'}:${entry.dedupeKey}`));
  const nextSent = [...ledger.sent, ...sent.map((entry) => ({ ...entry, sentAtIso: new Date(nowMs).toISOString(), type: due.find((d) => d.dedupeKey === entry.dedupeKey)?.type ?? 'UNKNOWN' }))];
  const nextPending = ledger.pending.filter((entry) => !sentKeys.has(`${entry.sender ?? 'LIVE'}:${entry.dedupeKey}`));
  writeNotifyLedgerV1(stateRoot, { version: 1, ...pruneLedgerV1({ sent: nextSent, pending: nextPending }, nowMs) });
  return Object.freeze({ flushed: sent, failed: results, reason: 'FLUSHED', mode });
}

function pruneLedgerV1(ledger, nowMs) {
  const cutoff = nowMs - LEDGER_TTL_MS;
  const sent = ledger.sent
    .filter((entry) => Number(new Date(entry.sentAtIso).getTime()) >= cutoff)
    .slice(-LEDGER_MAX_ENTRIES);
  const pending = ledger.pending.filter((entry) => Number(entry.dueAtMs ?? 0) > cutoff).slice(-LEDGER_MAX_ENTRIES);
  return { sent, pending };
}
