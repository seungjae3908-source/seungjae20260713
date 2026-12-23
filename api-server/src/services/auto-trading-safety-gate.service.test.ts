import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildSafetyGate, blockerLabel, type SafetyGateInput } from './auto-trading-safety-gate.service';

function input(overrides: Partial<SafetyGateInput> = {}): SafetyGateInput {
  return {
    policy: {
      mode: 'automatic', automaticEnabled: true, emergencyStopped: false, newEntriesStopped: false,
      marketEnabled: { domestic_stock: true, us_stock: true, crypto_spot: true, crypto_futures: true },
      exchangeEnabled: { bitget: true, upbit: true, kiwoom: true, toss: true },
      maxOrderKrw: 100000, maxOpenPositions: 3, maxDailyOrders: 10,
    },
    memberStopped: false, globalStopEnabled: false, environmentStopEnabled: false,
    vaultEncryptionConfigured: true,
    capabilities: { canPlaceOrders: true, canAccessFutures: true },
    exchangeReadiness: {
      bitget: { connectionConfigured: true, providerVerified: true, manualServerGateEnabled: true },
      upbit: { connectionConfigured: true, providerVerified: true, manualServerGateEnabled: true },
      kiwoom: { connectionConfigured: true, providerVerified: true, manualServerGateEnabled: true },
      toss: { connectionConfigured: true, providerVerified: true, manualServerGateEnabled: true },
    },
    serverLiveEnabled: { bitget: true, upbit: true, kiwoom: true, toss: true },
    serverAutomaticEnabled: { bitget: true, upbit: true, kiwoom: true, toss: true },
    marketToExchange: { domestic_stock: 'kiwoom', us_stock: 'kiwoom', crypto_spot: 'upbit', crypto_futures: 'bitget' },
    ...overrides,
  };
}

test('all gates open → not blocked, no requirements missing, protections active', () => {
  const view = buildSafetyGate(input());
  assert.equal(view.blocked, false);
  assert.equal(view.blockedReasons.length, 0);
  assert.equal(view.overall, 'OK');
  assert.ok(view.requirements.every((r) => r.met));
  assert.ok(view.protections.filter((p) => p.active).length >= 5);
});

test('global emergency stop blocks every market with DANGER severity', () => {
  const view = buildSafetyGate(input({ globalStopEnabled: true }));
  assert.equal(view.blocked, true);
  assert.equal(view.overall, 'DANGER');
  const reasons = view.blockedReasons.filter((r) => r.code === 'GLOBAL_EMERGENCY_STOP_ACTIVE');
  assert.equal(reasons.length, 4);
  assert.ok(reasons.every((r) => r.severity === 'DANGER'));
});

test('missing futures capability only blocks the futures market', () => {
  const view = buildSafetyGate(input({ capabilities: { canPlaceOrders: true, canAccessFutures: false } }));
  const scopes = new Set(view.blockedReasons.map((r) => r.scope));
  assert.deepEqual([...scopes], ['crypto_futures']);
  assert.equal(view.blockedReasons[0].code, 'FUTURES_CAPABILITY_REQUIRED');
});

test('unverified connection and missing vault surface as unmet requirements', () => {
  const base = input();
  const view = buildSafetyGate(input({
    vaultEncryptionConfigured: false,
    exchangeReadiness: { ...base.exchangeReadiness, bitget: { connectionConfigured: true, providerVerified: false, manualServerGateEnabled: true } },
  }));
  const byCode = new Map(view.requirements.map((r) => [r.code, r]));
  assert.equal(byCode.get('CREDENTIAL_VAULT')?.met, false);
  assert.equal(byCode.get('CONNECTION_BITGET')?.met, false);
  assert.ok(view.blockedReasons.some((r) => r.code === 'PROVIDER_NOT_VERIFIED' && r.scope === 'crypto_futures'));
});

test('approval-only mode is CAUTION not OK and requires approval', () => {
  const view = buildSafetyGate(input({ policy: { ...input().policy, mode: 'approval' } }));
  assert.equal(view.blocked, true);
  assert.ok(view.blockedReasons.every((r) => r.code === 'AUTOMATIC_POLICY_OFF'));
  assert.equal(view.requirements.find((r) => r.code === 'AUTOMATIC_MODE_APPROVAL')?.met, false);
});

test('guardrails never grant authority and never offer override', () => {
  const view = buildSafetyGate(input());
  assert.equal(view.guardrails.executionAuthority, 'NONE');
  assert.equal(view.guardrails.liveTrading, false);
  assert.equal(view.guardrails.promoted, false);
  assert.equal(view.guardrails.orderSubmittedByThisRequest, false);
  assert.equal(view.guardrails.gateOverrideAvailable, false);
  assert.ok(view.protections.some((p) => p.code === 'GATE_OVERRIDE_DISABLED' && p.active));
});

test('blocker labels are human readable and unknown codes fall through', () => {
  assert.match(blockerLabel('GLOBAL_EMERGENCY_STOP_ACTIVE'), /긴급정지/);
  assert.equal(blockerLabel('SOMETHING_NEW'), 'SOMETHING_NEW');
});
