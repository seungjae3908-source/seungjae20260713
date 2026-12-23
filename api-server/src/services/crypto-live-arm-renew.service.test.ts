import test from 'node:test';
import assert from 'node:assert/strict';
import { CRYPTO_LIVE_ARM_MAX_TTL_MINUTES, renewedAutoRenewArm } from './crypto-live-arm.service';
import { collectArmRenewals, renewAutoArmedPolicies } from './crypto-live-arm-renew.service';

const NOW = Date.parse('2026-12-19T12:00:00.000Z');
const arm = (overrides: Record<string, unknown> = {}) => ({
  armedAt: new Date(NOW - 20 * 3600_000).toISOString(),
  expiresAt: new Date(NOW + 4 * 3600_000).toISOString(),
  markets: ['CRYPTO_FUTURES'],
  maximumOrderKrw: 20000,
  armedBy: 'owner-1',
  autoRenew: true,
  ...overrides,
});

test('renewedAutoRenewArm: 만료 12시간 전 autoRenew 무장을 24시간으로 연장한다', () => {
  const renewed = renewedAutoRenewArm(arm(), new Date(NOW));
  assert.ok(renewed);
  assert.equal(Date.parse(renewed!.expiresAt) - NOW, CRYPTO_LIVE_ARM_MAX_TTL_MINUTES * 60_000);
  assert.equal(renewed!.armedAt, new Date(NOW).toISOString());
  assert.equal(renewed!.autoRenew, true);
});

test('renewedAutoRenewArm: autoRenew=false 또는 만료가 멀면 연장하지 않는다', () => {
  assert.equal(renewedAutoRenewArm(arm({ autoRenew: false }), new Date(NOW)), null);
  assert.equal(renewedAutoRenewArm(arm({ expiresAt: new Date(NOW + 20 * 3600_000).toISOString() }), new Date(NOW)), null);
});

test('collectArmRenewals / renewAutoArmedPolicies: 연장 대상 행만 골라 갱신한다', async () => {
  const rows = [
    { user_id: 'u1', payload: { cryptoLiveArm: arm() } },
    { user_id: 'u2', payload: { cryptoLiveArm: null } },
    { user_id: 'u3', payload: { cryptoLiveArm: arm({ autoRenew: false }) } },
  ];
  const renewals = collectArmRenewals(rows, new Date(NOW));
  assert.equal(renewals.length, 1);
  assert.equal(renewals[0]!.userId, 'u1');
  const result = await renewAutoArmedPolicies(new Date(NOW), async () => rows);
  assert.equal(result.checked, 3);
  assert.equal(result.renewed, 1);
  assert.equal(result.failed, 0);
});
