import assert from 'node:assert/strict';
import test from 'node:test';
import {
  cryptoPilotAlertChatId,
  cryptoPilotAlertDedupeKey,
  cryptoPilotPriceBucket,
  deliverCryptoPilotAlert,
  renderCryptoPilotAlert,
  type CryptoPilotAlertEvent,
} from './crypto-pilot-alert.service';
import { cryptoPilotAlertKindForOrderState } from './crypto-auto-pilot.service';

const base: CryptoPilotAlertEvent = {
  kind: 'ACCEPTED', lane: 'spot', action: 'ENTRY', symbol: 'KRW-BTC',
  side: 'long', price: 66_852_000, quantity: 0.00014938, amountKrw: 10_000,
};

test('중복 억제 키: 같은 봉의 같은 판단은 같은 가격대 버킷으로 접힌다', () => {
  assert.equal(cryptoPilotPriceBucket(66_852_000), cryptoPilotPriceBucket(66_853_100));
  const a = cryptoPilotAlertDedupeKey(base);
  const b = cryptoPilotAlertDedupeKey({ ...base, price: 66_853_100 });
  assert.equal(a, b, '같은 가격대는 같은 키여야 중복 알림이 접힌다');
  assert.notEqual(a, cryptoPilotAlertDedupeKey({ ...base, kind: 'DONE' }));
  assert.notEqual(a, cryptoPilotAlertDedupeKey({ ...base, side: 'short' }));
  assert.notEqual(a, cryptoPilotAlertDedupeKey({ ...base, lane: 'futures' }));
});

test('접수 → 체결이 1분 안에 일어나도 체결 알림이 쿨다운에 먹히지 않는다', () => {
  const accepted = renderCryptoPilotAlert(base);
  const done = renderCryptoPilotAlert({ ...base, kind: 'DONE' });
  // 기본 쿨다운(60초)이 남아 있으면 같은 type+symbol 의 체결 알림이 'COOLDOWN' 으로 버려진다.
  assert.equal(accepted.cooldownMs, 0);
  assert.equal(done.cooldownMs, 0);
  assert.notEqual(accepted.dedupeKey, done.dedupeKey);
  assert.match(String(accepted.title), /자동매매 접수/);
  assert.match(String(done.title), /자동매매 체결/);
});

test('실패 알림에는 원인 1줄이 반드시 들어간다', () => {
  const failed = renderCryptoPilotAlert({
    kind: 'FAILED', lane: 'spot', action: 'EXIT', symbol: 'KRW-ETH',
    price: 4_312_000, quantity: 0.002, reason: 'CRYPTO_PILOT_STOP_LOSS:BACKGROUND_LIVE_CANONICAL_EXIT_OWNERSHIP_REQUIRED',
  });
  assert.match(String(failed.title), /자동매매 실패/);
  assert.match(String(failed.details), /사유 CRYPTO_PILOT_STOP_LOSS:BACKGROUND_LIVE_CANONICAL_EXIT_OWNERSHIP_REQUIRED/);
  const withoutReason = renderCryptoPilotAlert({ ...base, kind: 'FAILED', reason: '' });
  assert.match(String(withoutReason.details), /사유 UNRECORDED/, '원인이 비어도 침묵하지 않는다');
});

test('알림 방은 레인별로 분리되고, 지정이 없으면 기본 채팅으로 간다', () => {
  const env = {
    TELEGRAM_CRYPTO_SPOT_CHAT_ID: 'spot-room',
    TELEGRAM_AUTO_TRADING_CHAT_ID: 'futures-room',
    TELEGRAM_CHAT_ID: 'default-room',
  } as NodeJS.ProcessEnv;
  assert.equal(cryptoPilotAlertChatId('spot', env), 'spot-room');
  assert.equal(cryptoPilotAlertChatId('futures', env), 'futures-room');
  assert.equal(cryptoPilotAlertChatId('spot', { TELEGRAM_CHAT_ID: 'default-room' } as NodeJS.ProcessEnv), 'default-room');
  assert.equal(cryptoPilotAlertChatId('spot', {} as NodeJS.ProcessEnv), undefined);
});

test('발송 실패는 예외로 던지지 않는다(알림 실패가 매매를 막으면 더 큰 사고)', async () => {
  const failed = await deliverCryptoPilotAlert(base, { send: async () => { throw new Error('NETWORK_DOWN'); } });
  assert.equal(failed.ok, false);
  assert.equal((failed as { skipped?: string }).skipped, 'DELIVERY_FAILED');
  const skipped = await deliverCryptoPilotAlert(base, { send: async () => ({ ok: false, skipped: 'NOT_CONFIGURED' }) });
  assert.equal((skipped as { skipped?: string }).skipped, 'NOT_CONFIGURED');
  const ok = await deliverCryptoPilotAlert(base, { send: async () => ({ ok: true }) });
  assert.equal(ok.ok, true);
});

test('주문 상태 → 알림 3종(접수/완료/실패) 매핑', () => {
  assert.equal(cryptoPilotAlertKindForOrderState('FILLED'), 'DONE');
  for (const state of ['SUBMITTED', 'ACCEPTED', 'PARTIALLY_FILLED', 'CANCEL_REQUESTED']) {
    assert.equal(cryptoPilotAlertKindForOrderState(state), 'ACCEPTED', state);
  }
  // 결과 불명(RECOVERY_REQUIRED)은 '실패'로 보내되 원인 코드를 함께 남긴다.
  for (const state of ['REJECTED', 'FAILED', 'CANCELLED', 'RECOVERY_REQUIRED']) {
    assert.equal(cryptoPilotAlertKindForOrderState(state), 'FAILED', state);
  }
});
