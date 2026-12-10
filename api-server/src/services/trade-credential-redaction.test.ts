// P2-EXCHANGE-CREDENTIAL-MANAGEMENT-BOUNDARY: 자격증명 노출 0건 + 승인 절차 고정.
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  CREDENTIAL_ACTIONS_V1,
  assertNoSecretLeakV1,
  findSecretLeaksV1,
  isSecretFieldV1,
  maskSecretV1,
  planCredentialLifecycleV1,
  redactCredentialFieldsV1,
  validateCredentialRegistrationV1,
} from './trade-credential-redaction.ts';

const LIVE_KEY = 'dummy-api-key-ABCD1234EFGH';
const LIVE_SECRET = 'dummy-secret-value-9876543210';

test('비밀 필드 이름을 대소문자/구분자와 무관하게 인식한다', () => {
  for (const name of ['apiKey', 'api_secret', 'API-SECRET', 'secretKey', 'passphrase', 'private_key', 'accessToken']) {
    assert.equal(isSecretFieldV1(name), true, name);
  }
  for (const name of ['label', 'exchange', 'accountId', 'note']) {
    assert.equal(isSecretFieldV1(name), false, name);
  }
});

test('마스킹은 마지막 4자리만 남기고 12자 미만은 통째로 가린다', () => {
  assert.equal(maskSecretV1(LIVE_KEY), '••••3EFG'.slice(0, 4) + 'EFGH');
  assert.equal(maskSecretV1('short'), '••••');
  assert.equal(maskSecretV1(''), '');
  assert.equal(maskSecretV1(null), '');
});

test('중첩 객체/배열에서도 비밀 필드만 마스킹하고 원본은 바꾸지 않는다', () => {
  const input = {
    exchange: 'upbit',
    label: 'main',
    apiKey: LIVE_KEY,
    nested: { apiSecret: LIVE_SECRET, note: 'ok' },
    list: [{ passphrase: 'pass-1234-5678' }, { safe: 'x' }],
  };
  const snapshot = JSON.stringify(input);
  const out = redactCredentialFieldsV1(input) as Record<string, unknown>;
  assert.equal(out.exchange, 'upbit');
  assert.equal(out.label, 'main');
  assert.notEqual(out.apiKey, LIVE_KEY);
  assert.equal((out.nested as Record<string, unknown>).apiSecret !== LIVE_SECRET, true);
  assert.equal((out.nested as Record<string, unknown>).note, 'ok');
  assert.equal((out.list as Array<Record<string, unknown>>)[0].passphrase !== 'pass-1234-5678', true);
  assert.equal(JSON.stringify(input), snapshot, '원본 객체는 변하지 않는다');
  assert.deepEqual(findSecretLeaksV1(JSON.stringify(out)), []);
});

test('원문 키가 응답 문자열에 남아 있으면 누출로 잡는다', () => {
  assert.deepEqual(findSecretLeaksV1(JSON.stringify({ apiKey: LIVE_KEY })).length > 0, true);
  assert.deepEqual(findSecretLeaksV1('Authorization: Bearer abcdefghijklmnop1234').length > 0, true);
  assert.throws(() => assertNoSecretLeakV1(`secret=${LIVE_SECRET}`), /CREDENTIAL_SECRET_LEAK_DETECTED/u);
});

test('마스킹된 응답은 누출 검사를 통과한다(노출 0건)', () => {
  const redacted = redactCredentialFieldsV1({ apiKey: LIVE_KEY, apiSecret: LIVE_SECRET, label: 'main' });
  assert.equal(assertNoSecretLeakV1(JSON.stringify(redacted)), true);
});

test('등록 입력은 알 수 없는 필드를 거부한다(비밀값 부가필드 유출 방지)', () => {
  assert.throws(() => validateCredentialRegistrationV1({ exchange: 'upbit', label: 'main', apiKey: LIVE_KEY, apiSecret: LIVE_SECRET, adminToken: 'x' }), /CREDENTIAL_UNKNOWN_FIELD:adminToken/u);
});

test('등록 입력은 거래소/라벨/키 길이를 검증한다', () => {
  assert.throws(() => validateCredentialRegistrationV1({ exchange: 'UP BIT', label: 'main', apiKey: LIVE_KEY, apiSecret: LIVE_SECRET }), /CREDENTIAL_EXCHANGE_INVALID/u);
  assert.throws(() => validateCredentialRegistrationV1({ exchange: 'upbit', label: '', apiKey: LIVE_KEY, apiSecret: LIVE_SECRET }), /CREDENTIAL_LABEL_INVALID/u);
  assert.throws(() => validateCredentialRegistrationV1({ exchange: 'upbit', label: 'main', apiKey: 'short', apiSecret: LIVE_SECRET }), /CREDENTIAL_API_KEY_INVALID/u);
  const ok = validateCredentialRegistrationV1({ exchange: 'upbit', label: 'main', apiKey: LIVE_KEY, apiSecret: LIVE_SECRET });
  assert.equal(ok.exchange, 'upbit');
  assert.equal(ok.apiKey, LIVE_KEY);
});

test('등록/회전/삭제 계획은 비밀 원문을 담지 않고 실행 권한을 주지 않는다', () => {
  for (const action of CREDENTIAL_ACTIONS_V1) {
    const plan = planCredentialLifecycleV1({ action, exchange: 'upbit', label: 'main' });
    assert.equal(plan.requiresReauthentication, true);
    assert.equal(plan.requiresOperatorApproval, true);
    assert.equal(plan.executionAuthority, 'NONE');
    assert.equal(plan.liveTrading, false);
    assert.equal(plan.orderAllowed, false);
    assert.deepEqual(plan.secretFieldsReturned, []);
    assert.equal(plan.auditEvent, `TRADE_CREDENTIAL_${action}`);
    assert.equal(assertNoSecretLeakV1(JSON.stringify(plan)), true);
    assert.ok(plan.steps.length >= 3);
  }
});

test('알 수 없는 동작/거래소 표기는 계획을 만들지 않는다', () => {
  assert.throws(() => planCredentialLifecycleV1({ action: 'EXPORT' as never, exchange: 'upbit' }), /CREDENTIAL_ACTION_INVALID/u);
  assert.throws(() => planCredentialLifecycleV1({ action: 'REGISTER', exchange: '../bin' }), /CREDENTIAL_EXCHANGE_INVALID/u);
});
