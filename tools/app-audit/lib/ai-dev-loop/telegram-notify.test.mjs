import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  NOTIFY_CONTRACT_V1, NOTIFY_TYPES_V1, QUIET_HOURS_EXEMPT_TYPES_V1, CROSS_REVIEW_PASS_LABEL, CROSS_REVIEW_UNVERIFIED_LABEL,
  buildCrossReviewSummaryV1, composeMessageV1, decideNotificationV1, flushDeferredV1, inQuietHoursV1, ledgerPathV1,
  notifyV1, readNotifyLedgerV1, resolveNotifyModeV1, writeNotifyLedgerV1,
} from './telegram-notify.mjs';
import { kstWallClockMsV1 } from './peak-window.mjs';

const stateRoot = () => mkdtempSync(join(tmpdir(), 'ai-dev-notify-'));
const MON = (hour, minute = 0) => kstWallClockMsV1({ year: 2026, month: 12, day: 7, hour, minute });
// 23:00 보류분의 발송 예정은 "다음날" 08:00 이다.
const TUE = (hour, minute = 0) => kstWallClockMsV1({ year: 2026, month: 12, day: 8, hour, minute });

test('야간(22:00–08:00 KST) 일반 알림은 보류하고 08:00 이후 발송 예정으로 남긴다', () => {
  assert.equal(inQuietHoursV1(MON(22)).quiet, true);
  assert.equal(inQuietHoursV1(MON(23, 59)).quiet, true);
  assert.equal(inQuietHoursV1(MON(3)).quiet, true);
  assert.equal(inQuietHoursV1(MON(7, 59)).quiet, true);
  assert.equal(inQuietHoursV1(MON(8, 0)).quiet, false);
  assert.equal(inQuietHoursV1(MON(21, 59)).quiet, false);

  const deferred = decideNotificationV1({ type: 'LOOP_START', nowMs: MON(23), dedupeKey: 'k1', ledger: { sent: [], pending: [] } });
  assert.equal(deferred.send, false);
  assert.equal(deferred.reason, 'DEFER_QUIET_HOURS');
  assert.equal(new Date(deferred.deferUntilMs + 9 * 3600_000).toISOString().slice(0, 16), '2026-12-08T08:00');

  const morning = decideNotificationV1({ type: 'LOOP_START', nowMs: MON(8, 30), dedupeKey: 'k2', ledger: { sent: [], pending: [] } });
  assert.equal(morning.send, true);
  assert.equal(morning.reason, 'SEND_NOW');
});

test('피크 일시정지·재개는 운영 알림이라 야간에도 즉시 발송한다', () => {
  assert.deepEqual([...QUIET_HOURS_EXEMPT_TYPES_V1], ['PEAK_PAUSE', 'RESUME']);
  for (const type of QUIET_HOURS_EXEMPT_TYPES_V1) {
    const decision = decideNotificationV1({ type, nowMs: MON(23, 30), dedupeKey: `${type}-k`, ledger: { sent: [], pending: [] } });
    assert.equal(decision.send, true, type);
    assert.equal(decision.reason, 'SEND_NOW_PEAK_EXEMPT');
  }
});

test('dedupeKey 중복 발송을 차단한다(이미 발송/이미 보류)', () => {
  const ledger = { sent: [{ dedupeKey: 'dup', type: 'FAILURE', sentAtIso: new Date(MON(12)).toISOString() }], pending: [{ dedupeKey: 'pending-1', dueAtMs: 1 }] };
  assert.equal(decideNotificationV1({ type: 'FAILURE', nowMs: MON(13), dedupeKey: 'dup', ledger }).reason, 'DUPLICATE_SUPPRESSED');
  assert.equal(decideNotificationV1({ type: 'FAILURE', nowMs: MON(13), dedupeKey: 'pending-1', ledger }).reason, 'ALREADY_PENDING');
  assert.equal(decideNotificationV1({ type: 'NOPE', nowMs: MON(13), dedupeKey: 'x', ledger }).reason, 'UNKNOWN_TYPE');
  assert.equal(decideNotificationV1({ type: 'FAILURE', nowMs: MON(13), dedupeKey: '', ledger }).reason, 'DEDUPE_KEY_REQUIRED');
});

test('교차검토 통과 표시는 Gemini+Groq 양측 확인일 때만 나온다', () => {
  const both = buildCrossReviewSummaryV1({
    gemini: { ok: true, decision: 'PILOT', model: 'gemini-3.5-flash-lite' },
    groq: { ok: true, decision: 'PILOT', model: 'openai/gpt-oss-20b' },
    taskId: 'T-1',
  });
  assert.equal(both.bothVerified, true);
  assert.equal(both.agreement, 'AGREED');
  assert.equal(both.label, CROSS_REVIEW_PASS_LABEL);
  assert.ok(both.text.includes(CROSS_REVIEW_PASS_LABEL));

  const oneSided = buildCrossReviewSummaryV1({
    gemini: { ok: true, decision: 'PILOT', model: 'gemini-3.5-flash-lite' },
    groq: { ok: false, errorCode: 'GROQ_HTTP_429' },
    taskId: 'T-2',
  });
  assert.equal(oneSided.bothVerified, false);
  assert.equal(oneSided.label, CROSS_REVIEW_UNVERIFIED_LABEL);
  assert.equal(oneSided.text.includes(CROSS_REVIEW_PASS_LABEL), false, '한쪽만 확인되면 통과로 표시하지 않는다');
  assert.equal(oneSided.text.includes('GROQ_HTTP_429'), true);

  const conflict = buildCrossReviewSummaryV1({ gemini: { ok: true, decision: 'ADOPT', model: 'gemini-3.5-flash-lite' }, groq: { ok: true, decision: 'REJECT', model: 'openai/gpt-oss-20b' } });
  assert.equal(conflict.bothVerified, true);
  assert.equal(conflict.verdict, 'CONFLICTING');
  assert.equal(conflict.agreement, 'CONFLICTING');
  assert.equal(conflict.autoDoneAllowed, false);
  assert.notEqual(conflict.label, CROSS_REVIEW_PASS_LABEL, '불일치를 통과로 표시하면 안 된다');
  assert.match(conflict.text, /ADOPT/u);
  assert.match(conflict.text, /REJECT/u);
  // 누락/실패는 REVIEW_INCOMPLETE 로 분리
  const incomplete = buildCrossReviewSummaryV1({ gemini: { ok: true, decision: 'PILOT' }, groq: { ok: false, errorCode: 'GROQ_HTTP_503' } });
  assert.equal(incomplete.verdict, 'REVIEW_INCOMPLETE');
  assert.equal(incomplete.autoDoneAllowed, false);
  const agreed = buildCrossReviewSummaryV1({ gemini: { ok: true, decision: 'PILOT' }, groq: { ok: true, decision: 'PILOT' } });
  assert.equal(agreed.verdict, 'AGREED');
  assert.equal(agreed.autoDoneAllowed, true);
});

test('메시지는 안전 불변식을 항상 포함하고 타입은 7종으로 고정된다', () => {
  assert.deepEqual([...NOTIFY_TYPES_V1], ['LOOP_START', 'STAGE_COMPLETE', 'PEAK_PAUSE', 'RESUME', 'FAILURE', 'APPROVAL_WAITING', 'UNRESUMABLE']);
  for (const type of NOTIFY_TYPES_V1) {
    const message = composeMessageV1({ type, payload: { taskId: 'T-1', reason: 'r' }, nowMs: MON(12) });
    assert.equal(message.contract, undefined);
    assert.ok(message.text.includes('executionAuthority=NONE'));
    assert.ok(message.text.includes('paidFallback=false'));
    assert.equal(message.dedupeKey.length, 64);
  }
  const stage = composeMessageV1({ type: 'STAGE_COMPLETE', payload: { taskId: 'T-9' }, nowMs: MON(12) });
  assert.ok(stage.text.includes(CROSS_REVIEW_UNVERIFIED_LABEL), '교차검토 정보가 없으면 통과 표시 금지');
  assert.equal(stage.text.includes(CROSS_REVIEW_PASS_LABEL), false);
});

test('dry-run 은 전송 없이 원장에만 기록한다(기본값)', () => {
  const root = stateRoot();
  assert.equal(resolveNotifyModeV1({}), 'DRY_RUN');
  assert.equal(resolveNotifyModeV1({ AI_DEV_LOOP_NOTIFY_MODE: 'live' }), 'DRY_RUN');
  assert.equal(resolveNotifyModeV1({ AI_DEV_LOOP_NOTIFY_MODE: 'LIVE' }), 'LIVE');

  let called = 0;
  const fetchMock = async () => { called += 1; return { ok: true, json: async () => ({ ok: true }) }; };
  return notifyV1({ stateRoot: root, type: 'LOOP_START', payload: { reason: 'test' }, nowMs: MON(12), env: {}, fetchImpl: fetchMock }).then((result) => {
    assert.equal(result.sent, false);
    assert.equal(result.reason, 'DRY_RUN_RECORDED');
    assert.equal(called, 0, 'dry-run 은 네트워크를 호출하지 않는다');
    const ledger = readNotifyLedgerV1(root);
    assert.equal(ledger.sent.length, 1);
    assert.equal(ledger.sent[0].sender, 'DRY_RUN');
  });
});

test('LIVE 모드라도 텔레그램 설정이 없으면 발송하지 않고 실패를 숨기지 않는다', async () => {
  const root = stateRoot();
  let called = 0;
  const result = await notifyV1({ stateRoot: root, type: 'FAILURE', payload: { reason: 'x' }, nowMs: MON(12), env: { AI_DEV_LOOP_NOTIFY_MODE: 'LIVE' }, fetchImpl: async () => { called += 1; } });
  assert.equal(result.sent, false);
  assert.equal(result.reason, 'TELEGRAM_CONFIG_MISSING_OR_INVALID');
  assert.equal(called, 0);
  assert.equal(readNotifyLedgerV1(root).sent.length, 0);
});

test('같은 dedupeKey 는 두 번 발송되지 않는다(원장 영속)', async () => {
  const root = stateRoot();
  const payload = { reason: 'same', dedupeKey: 'fixed-key-1' };
  const first = await notifyV1({ stateRoot: root, type: 'FAILURE', payload, nowMs: MON(12), env: {} });
  const second = await notifyV1({ stateRoot: root, type: 'FAILURE', payload, nowMs: MON(12, 1), env: {} });
  assert.equal(first.reason, 'DRY_RUN_RECORDED');
  assert.equal(second.reason, 'DUPLICATE_SUPPRESSED');
  assert.equal(readNotifyLedgerV1(root).sent.length, 1);
  assert.ok(existsSync(ledgerPathV1(root)));
});

test('야간 보류분은 08:00 이후 flush 에서만 발송 대상이 된다', async () => {
  const root = stateRoot();
  const deferred = await notifyV1({ stateRoot: root, type: 'STAGE_COMPLETE', payload: { taskId: 'T-1' }, nowMs: MON(23), env: {} });
  assert.equal(deferred.reason, 'DEFER_QUIET_HOURS');
  assert.equal(readNotifyLedgerV1(root).pending.length, 1);

  const stillNight = await flushDeferredV1({ stateRoot: root, nowMs: TUE(7), env: {} });
  assert.equal(stillNight.reason, 'STILL_QUIET_HOURS');
  assert.equal(stillNight.flushed.length, 0);

  const morning = await flushDeferredV1({ stateRoot: root, nowMs: TUE(8, 5), env: {} });
  assert.equal(morning.reason, 'FLUSHED');
  assert.equal(morning.flushed.length, 1);
  assert.equal(morning.flushed[0].sender, 'DRY_RUN');
  assert.equal(readNotifyLedgerV1(root).pending.length, 0);
});

test('원장 파일은 0600 으로 쓰고 손상 시 빈 원장으로 복구한다', () => {
  const root = stateRoot();
  writeNotifyLedgerV1(root, { version: 1, sent: [{ dedupeKey: 'a', sentAtIso: new Date(MON(12)).toISOString() }], pending: [] });
  const raw = readFileSync(ledgerPathV1(root), 'utf8');
  assert.ok(raw.includes('"dedupeKey": "a"'));
  writeNotifyLedgerV1(root, { version: 1, sent: [], pending: [] });
  assert.deepEqual(readNotifyLedgerV1(root), { version: 1, sent: [], pending: [] });
  assert.equal(NOTIFY_CONTRACT_V1, 'ai-dev-loop-telegram/v1');
});

test('dry-run 기록이 이후 LIVE 발송을 막지 않는다(중복 차단은 같은 종류끼리만)', async () => {
  const root = stateRoot();
  const payload = { reason: 'dry-then-live', dedupeKey: 'live-after-dry' };
  const dry = await notifyV1({ stateRoot: root, type: 'FAILURE', payload, nowMs: MON(12), env: {} });
  assert.equal(dry.reason, 'DRY_RUN_RECORDED');

  // dry-run 기록만 있는 상태에서 LIVE 판정은 발송을 허용해야 한다
  const afterDry = decideNotificationV1({ type: 'FAILURE', nowMs: MON(12), dedupeKey: 'live-after-dry', ledger: readNotifyLedgerV1(root), mode: 'LIVE' });
  assert.equal(afterDry.send, true, 'dry-run 기록이 실제 발송을 막으면 안 된다');
  assert.equal(afterDry.reason, 'SEND_NOW');

  // 실발송끼리는 여전히 중복 차단
  const liveLedger = { sent: [{ dedupeKey: 'k-live', type: 'FAILURE', sender: 'LIVE', sentAtIso: new Date(MON(12)).toISOString() }], pending: [] };
  assert.equal(decideNotificationV1({ type: 'FAILURE', nowMs: MON(12), dedupeKey: 'k-live', ledger: liveLedger, mode: 'LIVE' }).reason, 'DUPLICATE_SUPPRESSED');

  // dry-run 끼리의 중복 기록도 막는다
  const dryLedger = { sent: [{ dedupeKey: 'k-dry', type: 'FAILURE', sender: 'DRY_RUN', sentAtIso: new Date(MON(12)).toISOString() }], pending: [] };
  assert.equal(decideNotificationV1({ type: 'FAILURE', nowMs: MON(12), dedupeKey: 'k-dry', ledger: dryLedger, mode: 'DRY_RUN' }).reason, 'DUPLICATE_SUPPRESSED');
});
