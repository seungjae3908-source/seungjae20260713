import assert from 'node:assert/strict';
import test from 'node:test';

import { createQuotaGovernorV1 } from '../src/research-provider-quota-v1.mjs';

function clock(start = Date.UTC(2026, 10, 20, 7, 0)) {
  const state = { t: start, sleeps: [] };
  state.now = () => state.t;
  state.sleep = async ms => { state.sleeps.push(ms); state.t += ms; };
  return state;
}

test('policy validation fails closed when limits are missing or malformed', async () => {
  assert.throws(() => createQuotaGovernorV1({}), /POLICY_INVALID/u);
  assert.throws(() => createQuotaGovernorV1({ policy: { gemini: { rpm: 0, rpd: 10, tpm: 100 } } }), /RPM_INVALID/u);
  assert.throws(() => createQuotaGovernorV1({ policy: { gemini: { rpm: 1, rpd: 10, tpm: 100 } }, maxRetries: 99 }), /MAX_RETRIES_INVALID/u);
  const gov = createQuotaGovernorV1({ policy: { gemini: { rpm: 1, rpd: 10, tpm: 100 } }, now: clock().now, sleep: clock().sleep });
  await assert.rejects(() => gov.acquire('groq'), /PROVIDER_UNKNOWN/u);
});

test('per-minute limit waits instead of failing or bursting', async () => {
  const c = clock();
  const gov = createQuotaGovernorV1({ policy: { gemini: { rpm: 2, rpd: 50, tpm: 100_000 } }, now: c.now, sleep: c.sleep });
  await gov.acquire('gemini');
  gov.record('gemini', { tokens: 10 });
  await gov.acquire('gemini');
  gov.record('gemini', { tokens: 10 });
  assert.equal(c.sleeps.length, 0);
  const grant = await gov.acquire('gemini');
  assert.equal(c.sleeps.length, 1);
  assert.ok(c.sleeps[0] > 0);
  assert.equal(grant.provider, 'gemini');
});

test('daily limit stops the job with a typed error rather than looping', async () => {
  const c = clock();
  const gov = createQuotaGovernorV1({ policy: { groq: { rpm: 50, rpd: 2, tpm: 100_000 } }, now: c.now, sleep: c.sleep });
  await gov.acquire('groq'); gov.record('groq', { tokens: 1 });
  await gov.acquire('groq'); gov.record('groq', { tokens: 1 });
  await assert.rejects(() => gov.acquire('groq'), /QUOTA_DAILY_EXHAUSTED_groq/u);
  assert.equal(gov.snapshot('groq').calls, 2);
});

test('429 sets a cooldown that the next acquire honours', async () => {
  const c = clock();
  const events = [];
  const gov = createQuotaGovernorV1({
    policy: { gemini: { rpm: 10, rpd: 10, tpm: 100_000 } },
    now: c.now,
    sleep: c.sleep,
    onEvent: e => events.push(e),
  });
  gov.record('gemini', { status: 429, retryAfterMs: 30_000, ok: false });
  await gov.acquire('gemini');
  assert.equal(c.sleeps.length, 1);
  assert.equal(c.sleeps[0], 30_000);
  assert.ok(events.some(e => e.type === 'COOLDOWN' && e.waitMs === 30_000));
});

test('token budget blocks until the sliding minute frees capacity', async () => {
  const c = clock();
  const gov = createQuotaGovernorV1({ policy: { groq: { rpm: 20, rpd: 100, tpm: 100 } }, now: c.now, sleep: c.sleep });
  await gov.acquire('groq', 60);
  gov.record('groq', { tokens: 60 });
  const grant = await gov.acquire('groq', 60);
  assert.equal(grant.provider, 'groq');
  assert.ok(c.sleeps.length > 0);
  assert.ok(c.sleeps[0] <= 5_000);
});

test('an unreachable provider never retries beyond the wait budget', async () => {
  const c = clock();
  const gov = createQuotaGovernorV1({
    policy: { gemini: { rpm: 100, rpd: 1_000, tpm: 1_000_000 } },
    now: c.now,
    sleep: c.sleep,
    maxWaitMs: 120_000,
  });
  gov.record('gemini', { status: 429, retryAfterMs: 60 * 60_000, ok: false });
  await assert.rejects(() => gov.acquire('gemini'), /QUOTA_WAIT_EXCEEDED_gemini/u);
});
