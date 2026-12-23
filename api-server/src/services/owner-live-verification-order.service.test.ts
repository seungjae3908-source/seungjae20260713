import assert from 'node:assert/strict';
import test from 'node:test';

import {
  OWNER_VERIFICATION_REASON_PREFIX,
  ownerVerificationOrderDecision,
} from './owner-live-verification-order.service';

const NONCE = 'verify-20261209-abcd1234';

const baseEnv = (over: Record<string, string | undefined> = {}) => ({
  OWNER_LIVE_VERIFICATION_ORDER_ENABLED: 'true',
  OWNER_LIVE_VERIFICATION_NONCE: NONCE,
  OWNER_LIVE_VERIFICATION_MAX_KRW: '10000',
  ...over,
}) as NodeJS.ProcessEnv;

const upbitPlan = (over: Record<string, unknown> = {}) => ({
  accountMode: 'live',
  exchange: 'upbit',
  market: 'KRW',
  estimatedKrw: 6000,
  signalReasons: [`${OWNER_VERIFICATION_REASON_PREFIX}${NONCE}`],
  ...over,
});

test('기본 off: 환경 허용이 없으면 항상 거부한다', () => {
  const decision = ownerVerificationOrderDecision(upbitPlan(), {} as NodeJS.ProcessEnv);
  assert.equal(decision.allowed, false);
  assert.equal(decision.reasonCode, 'OWNER_LIVE_VERIFICATION_DISABLED');
});

test('검증 사유가 없는 일반 주문은 통과하지 않는다', () => {
  const decision = ownerVerificationOrderDecision(
    upbitPlan({ signalReasons: ['그냥 진입'] }),
    baseEnv(),
  );
  assert.equal(decision.allowed, false);
  assert.equal(decision.reasonCode, 'OWNER_LIVE_VERIFICATION_NOT_REQUESTED');
});

test('nonce 불일치는 거부한다', () => {
  const decision = ownerVerificationOrderDecision(
    upbitPlan({ signalReasons: [`${OWNER_VERIFICATION_REASON_PREFIX}other-nonce-9999`] }),
    baseEnv(),
  );
  assert.equal(decision.allowed, false);
  assert.equal(decision.reasonCode, 'OWNER_LIVE_VERIFICATION_NONCE_MISMATCH');
});

test('서버에 nonce 가 설정되지 않았으면 거부한다', () => {
  const decision = ownerVerificationOrderDecision(
    upbitPlan(),
    baseEnv({ OWNER_LIVE_VERIFICATION_NONCE: undefined }),
  );
  assert.equal(decision.allowed, false);
  assert.equal(decision.reasonCode, 'OWNER_LIVE_VERIFICATION_NONCE_NOT_CONFIGURED');
});

test('상한을 넘는 금액은 거부한다', () => {
  const decision = ownerVerificationOrderDecision(
    upbitPlan({ estimatedKrw: 50000 }),
    baseEnv(),
  );
  assert.equal(decision.allowed, false);
  assert.equal(decision.reasonCode, 'OWNER_LIVE_VERIFICATION_AMOUNT_EXCEEDS_CAP');
});

test('상한 설정 자체가 하드캡(2만원)을 넘으면 거부한다', () => {
  const decision = ownerVerificationOrderDecision(
    upbitPlan({ estimatedKrw: 15000 }),
    baseEnv({ OWNER_LIVE_VERIFICATION_MAX_KRW: '100000' }),
  );
  assert.equal(decision.allowed, false);
  assert.equal(decision.reasonCode, 'OWNER_LIVE_VERIFICATION_CAP_TOO_HIGH');
});

test('코인 외 시장(주식)은 검증 주문으로도 거부한다', () => {
  const decision = ownerVerificationOrderDecision(
    upbitPlan({ exchange: 'kiwoom' }),
    baseEnv(),
  );
  assert.equal(decision.allowed, false);
  assert.equal(decision.reasonCode, 'OWNER_LIVE_VERIFICATION_MARKET_NOT_ALLOWED');
});

test('업비트 현물에 레버리지가 붙으면 거부한다', () => {
  const decision = ownerVerificationOrderDecision(
    upbitPlan({ leverage: 3 }),
    baseEnv(),
  );
  assert.equal(decision.allowed, false);
  assert.equal(decision.reasonCode, 'OWNER_LIVE_VERIFICATION_SPOT_LEVERAGE_NOT_APPLICABLE');
});

test('비트겟은 격리마진 + 2~10배만 허용한다', () => {
  const bitget = (over: Record<string, unknown> = {}) => upbitPlan({
    exchange: 'bitget', market: 'USDT-FUTURES', leverage: 3, marginMode: 'isolated', ...over,
  });
  assert.equal(ownerVerificationOrderDecision(bitget(), baseEnv()).allowed, true);
  assert.equal(
    ownerVerificationOrderDecision(bitget({ marginMode: 'crossed' }), baseEnv()).reasonCode,
    'OWNER_LIVE_VERIFICATION_ISOLATED_MARGIN_REQUIRED',
  );
  assert.equal(
    ownerVerificationOrderDecision(bitget({ leverage: 11 }), baseEnv()).reasonCode,
    'OWNER_LIVE_VERIFICATION_LEVERAGE_INVALID',
  );
});

test('정상 조건이면 허용하고 nonce/상한을 돌려준다', () => {
  const decision = ownerVerificationOrderDecision(upbitPlan(), baseEnv());
  assert.equal(decision.allowed, true);
  assert.equal(decision.reasonCode, null);
  assert.equal(decision.nonce, NONCE);
  assert.equal(decision.capKrw, 10000);
});

test('paper/live 외 모드는 거부한다', () => {
  const decision = ownerVerificationOrderDecision(
    upbitPlan({ accountMode: 'paper' }),
    baseEnv(),
  );
  assert.equal(decision.allowed, false);
  assert.equal(decision.reasonCode, 'OWNER_LIVE_VERIFICATION_NOT_LIVE');
});
