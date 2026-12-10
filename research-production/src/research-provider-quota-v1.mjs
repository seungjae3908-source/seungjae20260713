// Per-provider free-tier quota governor for the research AI providers.
// No limit value is hardcoded: policy comes from configuration. The governor
// fails closed (throws) instead of retrying forever, and never persists secrets.
const MINUTE_MS = 60_000;
const DEFAULT_MAX_RETRIES = 3;

export const PROVIDER_QUOTA_CONTRACT_V1 = 'RESEARCH_PROVIDER_QUOTA_V1';

function assertPolicy(provider, policy) {
  if (!policy || typeof policy !== 'object') throw new Error(`QUOTA_POLICY_MISSING_${provider}`);
  for (const key of ['rpm', 'rpd', 'tpm']) {
    if (!Number.isInteger(policy[key]) || policy[key] < 1) throw new Error(`QUOTA_POLICY_${key.toUpperCase()}_INVALID_${provider}`);
  }
  return Object.freeze({ rpm: policy.rpm, rpd: policy.rpd, tpm: policy.tpm });
}

function dayKey(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

export function createQuotaGovernorV1({
  policy,
  now = () => Date.now(),
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  maxWaitMs = 30 * MINUTE_MS,
  maxRetries = DEFAULT_MAX_RETRIES,
  onEvent = () => {},
} = {}) {
  if (!policy || typeof policy !== 'object') throw new Error('QUOTA_POLICY_INVALID');
  if (!Number.isInteger(maxRetries) || maxRetries < 1 || maxRetries > 10) throw new Error('QUOTA_MAX_RETRIES_INVALID');
  const policies = new Map(Object.entries(policy).map(([provider, value]) => [provider, assertPolicy(provider, value)]));
  const state = new Map();
  const stateFor = provider => {
    if (!state.has(provider)) state.set(provider, { day: dayKey(now()), calls: [], blockedUntil: 0 });
    const entry = state.get(provider);
    const today = dayKey(now());
    if (entry.day !== today) { entry.day = today; entry.calls = []; }
    return entry;
  };

  async function acquire(provider, estTokens = 0) {
    const limits = policies.get(provider);
    if (!limits) throw new Error(`QUOTA_PROVIDER_UNKNOWN_${provider}`);
    const startMs = now();
    if (!Number.isFinite(estTokens) || estTokens < 0) throw new Error('QUOTA_TOKENS_INVALID');
    for (;;) {
      const currentMs = now();
      if (currentMs - startMs > maxWaitMs) throw new Error(`QUOTA_WAIT_EXCEEDED_${provider}`);
      const entry = stateFor(provider);
      if (entry.blockedUntil > currentMs) {
        const wait = Math.min(entry.blockedUntil - currentMs, maxWaitMs);
        onEvent({ provider, type: 'BLOCKED_WAIT', waitMs: wait });
        await sleep(wait);
        continue;
      }
      const recent = entry.calls.filter(call => currentMs - call.at < MINUTE_MS);
      if (recent.length >= limits.rpm) {
        const wait = MINUTE_MS - (currentMs - recent[0].at) + 1;
        onEvent({ provider, type: 'RPM_WAIT', waitMs: wait });
        await sleep(wait);
        continue;
      }
      if (entry.calls.length >= limits.rpd) {
        onEvent({ provider, type: 'DAILY_EXHAUSTED', calls: entry.calls.length });
        throw new Error(`QUOTA_DAILY_EXHAUSTED_${provider}`);
      }
      const usedTokens = recent.reduce((sum, call) => sum + call.tokens, 0);
      if (usedTokens + estTokens > limits.tpm) {
        const freedAt = recent[0].at + MINUTE_MS + 1;
        const wait = Math.min(Math.max(freedAt - currentMs, 50), 5_000);
        onEvent({ provider, type: 'TPM_WAIT', usedTokens, estTokens, waitMs: wait });
        await sleep(wait);
        continue;
      }
      return Object.freeze({ provider, remainingToday: limits.rpd - entry.calls.length, remainingMinute: limits.rpm - recent.length });
    }
  }

  function record(provider, { tokens = 0, status = 200, ok = true, retryAfterMs = null } = {}) {
    const limits = policies.get(provider);
    if (!limits) throw new Error(`QUOTA_PROVIDER_UNKNOWN_${provider}`);
    const currentMs = now();
    const entry = stateFor(provider);
    entry.calls.push({ at: currentMs, tokens: Math.max(0, Math.trunc(tokens)) });
    if (status === 429 || status === 403) {
      const wait = Number.isFinite(retryAfterMs) && retryAfterMs > 0 ? Math.min(retryAfterMs, 60 * MINUTE_MS) : MINUTE_MS;
      entry.blockedUntil = Math.max(entry.blockedUntil, currentMs + wait);
      onEvent({ provider, type: 'COOLDOWN', waitMs: wait, status });
    }
    onEvent({ provider, type: ok ? 'CALL_OK' : 'CALL_FAIL', status, tokens });
    return Object.freeze({ callsToday: entry.calls.length, blockedUntil: entry.blockedUntil });
  }

  function snapshot(provider) {
    const entry = stateFor(provider);
    return Object.freeze({ provider, day: entry.day, calls: entry.calls.length, blockedUntil: entry.blockedUntil });
  }

  return Object.freeze({ acquire, record, snapshot, maxRetries });
}
