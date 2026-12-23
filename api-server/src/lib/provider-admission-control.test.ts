import test from 'node:test';
import assert from 'node:assert/strict';
import { ProviderAdmissionControl } from './provider-admission-control';

test('응답이 끝나지 않은 물리 요청은 수명이 지나면 회수되어 용량이 풀린다', async () => {
  let now = 1_000;
  const control = new ProviderAdmissionControl({
    globalCapacity: 4,
    providerCapacity: 2,
    cooldownMs: 1_000,
    maxOutstandingAgeMs: 30_000,
    now: () => now,
  });
  const identity = { provider: 'upbit', domain: 'spot', operationClass: 'candles' };
  // 절대 settle 되지 않는 요청 두 개로 providerCapacity 를 가득 채운다.
  const stuck = control.start(identity, () => new Promise<never>(() => undefined));
  const stuck2 = control.start(identity, () => new Promise<never>(() => undefined));
  void stuck;
  void stuck2;
  assert.throws(() => control.start(identity, async () => 'x'), /CAPACITY_EXHAUSTED|CAPACITY/);
  now += 31_000;
  const recovered = control.start(identity, async () => 'ok');
  assert.equal(await recovered.task, 'ok');
  recovered.lease.markCompleted();
  const snap = control.snapshot();
  assert.equal(snap.physicalOutstanding <= 2, true);
});
