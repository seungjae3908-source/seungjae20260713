import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ALERT_DELIVERY_RULES_VERSION,
  alertKindForTurn,
  alertSuppressionKey,
  auditAlertWording,
  buildFailureAlertText,
  decideAlertDelivery,
  priceBucketKrw,
  shouldEscalateToNewMessage,
} from './alert-delivery-rules.service';
import {
  defaultTelegramAlertPolicy,
  evaluateTelegramAlertPolicy,
  type TelegramAlertPolicy,
  type TelegramPolicyEvent,
} from './telegram-alert-policy.service';
import { intelligenceAlertWordingViolations } from './telegram-intelligence-worker.service';

const NOW = Date.parse('2026-12-07T01:30:00.000Z');

test('알림 3종: 접수/완료/실패를 구분하고 중단은 실패로 접는다', () => {
  assert.equal(ALERT_DELIVERY_RULES_VERSION, 'alerting-rules-v1');
  assert.equal(alertKindForTurn({ ok: true, accepted: true }), 'ACCEPTED');
  assert.equal(alertKindForTurn({ ok: true }), 'DONE');
  assert.equal(alertKindForTurn({ ok: false }), 'FAILED');
  assert.equal(alertKindForTurn({ ok: true, cancelled: true }), 'FAILED');

  const accepted = decideAlertDelivery({ kind: 'ACCEPTED', text: '확인 중입니다', nowMs: NOW });
  assert.equal(accepted.delivery, 'PUSH');
  assert.equal(accepted.reason, 'ACCEPTED_NOTICE');
  const done = decideAlertDelivery({ kind: 'DONE', text: '작업이 끝났습니다', nowMs: NOW });
  assert.equal(done.delivery, 'PUSH');
  assert.equal(done.reason, 'DONE_NOTICE');
});

test('편집만 하고 끝내기 금지: 기준 시간을 넘긴 완료는 새 메시지로 보낸다', () => {
  const short = decideAlertDelivery(
    { kind: 'DONE', text: '완료', editOnly: true, elapsedMs: 30_000, nowMs: NOW },
    { notifyAfterMs: 60_000 },
  );
  assert.equal(short.delivery, 'EDIT');
  assert.equal(short.requiresNewMessage, false);
  assert.equal(short.reason, 'SHORT_TURN_EDIT');

  const long = decideAlertDelivery(
    { kind: 'DONE', text: '완료', editOnly: true, elapsedMs: 9 * 60_000 + 36_000, nowMs: NOW },
    { notifyAfterMs: 60_000 },
  );
  assert.equal(long.delivery, 'PUSH');
  assert.equal(long.requiresNewMessage, true);
  assert.equal(long.reason, 'LONG_TURN_NEW_MESSAGE');

  // 경계값: 정확히 기준 시간이면 푸시 알림이 필요하다(>=).
  assert.equal(shouldEscalateToNewMessage({ editOnly: true, kind: 'DONE', elapsedMs: 60_000, notifyAfterMs: 60_000 }), true);
  assert.equal(shouldEscalateToNewMessage({ editOnly: true, kind: 'ACCEPTED', elapsedMs: 600_000, notifyAfterMs: 60_000 }), false);
  assert.equal(shouldEscalateToNewMessage({ editOnly: false, kind: 'DONE', elapsedMs: 600_000, notifyAfterMs: 60_000 }), false);
});

test('실패는 원인 없이 보내지 않고, 원문은 잘라서 붙인다', () => {
  const blocked = decideAlertDelivery({ kind: 'FAILED', text: '실패', nowMs: NOW });
  assert.equal(blocked.delivery, 'BLOCKED');
  assert.ok(blocked.blockCodes.includes('FAILURE_REASON_MISSING'));

  const withObject = decideAlertDelivery(
    { kind: 'FAILED', text: '실패', failure: { code: 'UPBIT_ORDER_REJECTED', reason: '잔고 부족' }, nowMs: NOW },
  );
  assert.equal(withObject.delivery, 'PUSH');
  assert.equal(withObject.reason, 'FAILURE_WITH_CAUSE');

  const withBody = decideAlertDelivery({ kind: 'FAILED', text: '⚠️ 실패 (code=HTTP_500) — 서버 오류', nowMs: NOW });
  assert.equal(withBody.delivery, 'PUSH', '본문에 code 가 있으면 허용한다');

  assert.throws(() => buildFailureAlertText({}), /FAILURE_REASON_REQUIRED/);
  const text = buildFailureAlertText({ code: 'E1', reason: '  잔고   부족 ', rawLine: 'x'.repeat(500) });
  assert.match(text, /code=E1/);
  assert.match(text, /잔고 부족/);
  assert.ok(text.length <= 300);
});

test('문구 감사: 행동 지시·수익 보장·미검증 수익 수치를 잡는다', () => {
  assert.deepEqual(auditAlertWording('검증된 앱 데이터와 저장된 성과만 사용합니다.').violations, []);
  assert.ok(auditAlertWording('내일 이 종목 매수하세요').violations.some((v) => v.code === 'TRADE_INSTRUCTION'));
  assert.ok(auditAlertWording('원금 보장, 수익 확정').violations.some((v) => v.code === 'GUARANTEED_RETURN'));
  assert.ok(auditAlertWording('목표 수익률 30%').violations.some((v) => v.code === 'UNVERIFIED_RETURN_FIGURE'));
  assert.ok(auditAlertWording('무조건 오릅니다').violations.some((v) => v.code === 'CERTAINTY_CLAIM'));

  const blocked = decideAlertDelivery({ kind: 'DONE', text: '지금 매수하세요', nowMs: NOW });
  assert.equal(blocked.delivery, 'BLOCKED');
  assert.ok(blocked.blockCodes.includes('ALERT_WORDING_UNSAFE'));
  assert.equal(blocked.violations[0]?.code, 'TRADE_INSTRUCTION');
});

test('신호 메시지는 방향 표기를 허용하지만 수익 보장 문구는 여전히 차단한다', () => {
  const signal = decideAlertDelivery({ kind: 'ACCEPTED', text: 'BTC 매수 신호 · 진입 1,000만원', isTradeSignal: true, nowMs: NOW });
  assert.equal(signal.delivery, 'PUSH');
  assert.equal(signal.reason, 'TRADE_SIGNAL_MESSAGE');

  const signalWithInstruction = decideAlertDelivery({ kind: 'ACCEPTED', text: '지금 매수하세요', isTradeSignal: true, nowMs: NOW });
  assert.equal(signalWithInstruction.delivery, 'PUSH', '신호 메시지는 행동 지시 문구 규칙에서 제외된다');

  const signalWithGuarantee = decideAlertDelivery({ kind: 'ACCEPTED', text: '수익 보장', isTradeSignal: true, nowMs: NOW });
  assert.equal(signalWithGuarantee.delivery, 'BLOCKED', '수익 보장은 신호 메시지에도 허용하지 않는다');
});

test('억제 키: 시장/심볼/신호종류/가격대/상태로 만들고 접수와 완료를 분리한다', () => {
  const base = { market: 'kr', symbol: ' 005930 ', signalType: 'buy', priceKrw: 71_000 } as const;
  const accepted = alertSuppressionKey({ ...base, kind: 'ACCEPTED' });
  const done = alertSuppressionKey({ ...base, kind: 'DONE' });
  assert.equal(accepted, 'KR|005930|BUY|71000|ACCEPTED');
  assert.notEqual(accepted, done, '접수를 보냈다고 완료를 억제하면 끝을 알 수 없다');

  // 같은 가격대(유효숫자 2자리)는 같은 키, 다른 가격대는 다른 키.
  assert.equal(alertSuppressionKey({ ...base, priceKrw: 71_400, kind: 'DONE' }), alertSuppressionKey({ ...base, priceKrw: 71_000, kind: 'DONE' }));
  assert.notEqual(alertSuppressionKey({ ...base, priceKrw: 73_000, kind: 'DONE' }), done);

  assert.equal(priceBucketKrw(71_000), '71000');
  assert.equal(priceBucketKrw(0.0123), '0.012');
  assert.equal(priceBucketKrw(null), null);
  assert.equal(priceBucketKrw(Number.NaN), null);
  assert.equal(alertSuppressionKey({ kind: 'DONE' }), 'GLOBAL|GLOBAL|GENERAL|NO_PRICE|DONE');
  assert.throws(() => alertSuppressionKey({ kind: 'PROGRESS' as never }), /ALERT_KIND_INVALID/);
});

/**
 * 무음 시간·중복 억제는 telegram-alert-policy.service.ts 가 이미 담당한다.
 * 새 모듈이 그 결정을 뒤집지 않는다는 것을 기존 함수로 고정한다.
 */
function policyFor(userId: string, overrides: Partial<TelegramAlertPolicy> = {}): TelegramAlertPolicy {
  return {
    ...defaultTelegramAlertPolicy(userId),
    enabled: true,
    ...overrides,
    quietHours: {
      enabled: true,
      start: '22:00',
      end: '07:00',
      timeZone: 'Asia/Seoul',
      criticalBypass: true,
      ...(overrides.quietHours ?? {}),
    },
  };
}

function eventFor(userId: string, overrides: Partial<TelegramPolicyEvent> = {}): TelegramPolicyEvent {
  return {
    userId,
    eventId: 'signal-1',
    market: 'KR',
    signalType: 'BUY',
    priority: 'IMPORTANT',
    symbol: '005930',
    occurredAt: '2026-12-07T01:00:00.000Z',
    ...overrides,
  };
}

test('무음 시간: KST 02:00 신호는 억제하되 CRITICAL 은 통과시킨다', () => {
  const policy = policyFor('u1');
  const twoAmKst = new Date('2026-12-06T17:00:00.000Z'); // 2026-12-07 02:00 KST
  const quiet = evaluateTelegramAlertPolicy(policy, eventFor('u1'), [], twoAmKst);
  assert.equal(quiet.action, 'SUPPRESSED');
  assert.equal(quiet.reason, 'QUIET_HOURS');

  const critical = evaluateTelegramAlertPolicy(
    policy,
    eventFor('u1', { eventId: 'signal-critical', priority: 'CRITICAL' }),
    [],
    twoAmKst,
  );
  assert.notEqual(critical.reason, 'QUIET_HOURS', 'CRITICAL 은 무음 시간을 통과한다');

  const daytime = new Date('2026-12-07T03:00:00.000Z'); // 12:00 KST
  const allowed = evaluateTelegramAlertPolicy(policy, eventFor('u1'), [], daytime);
  assert.equal(allowed.action, 'IMMEDIATE');
});

test('중복 억제: 같은 이벤트는 창 안에서 1회, 접수/완료는 서로 다른 키라 둘 다 전달된다', () => {
  const policy = policyFor('u1', { quietHours: { enabled: false, start: '22:00', end: '07:00', timeZone: 'Asia/Seoul', criticalBypass: true } });
  const now = new Date('2026-12-07T03:00:00.000Z');
  const history = [
    { userId: 'u1', eventId: 'signal-1', market: 'KR' as const, signalType: 'BUY' as const, priority: 'IMPORTANT' as const, symbol: '005930', deliveredAt: '2026-12-07T02:58:00.000Z' },
  ];
  const duplicate = evaluateTelegramAlertPolicy(policy, eventFor('u1'), history, now);
  assert.equal(duplicate.reason, 'SAME_EVENT_DUPLICATE');

  const accepted = alertSuppressionKey({ market: 'KR', symbol: '005930', signalType: 'BUY', priceKrw: 71_000, kind: 'ACCEPTED' });
  const done = alertSuppressionKey({ market: 'KR', symbol: '005930', signalType: 'BUY', priceKrw: 71_000, kind: 'DONE' });
  assert.notEqual(accepted, done);
});

test('연결: 자동 리포트 기본 문구는 통과하고, 신호처럼 읽히는 문구는 전송 전에 막힌다', () => {
  // telegram-intelligence-worker 의 reportDetails 와 같은 문구.
  const defaultReport = [
    '일일 브리핑 · 2026-12-07',
    '검증된 앱 데이터와 저장된 성과만 투자 판단 근거로 사용합니다.',
    '이 자동 리포트는 신호·수익률·확률을 새로 만들어내지 않으며, 증거가 없으면 N/A/NO_TRADE 원칙을 유지합니다.',
  ].join('\n');
  assert.deepEqual(intelligenceAlertWordingViolations(defaultReport), []);

  const unsafe = intelligenceAlertWordingViolations('오늘 삼성전자 매수하세요. 원금 보장!');
  assert.ok(unsafe.length >= 2);
  assert.ok(unsafe.some((v) => v.code === 'TRADE_INSTRUCTION'));
  assert.ok(unsafe.some((v) => v.code === 'GUARANTEED_RETURN'));
});
