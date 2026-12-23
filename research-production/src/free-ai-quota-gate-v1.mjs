// Scheduler wiring: the coordinator tick reads the gate, decides, and logs.
// Free-only AI cadence gate. The coordinator ticks every 10 minutes, but free
// Gemini/Groq calls run at most once per interval (default 60 min). When a
// provider reports a rate limit, AI work pauses with escalating back-off and,
// after repeated limits, until the provider's next daily reset. It resumes on
// its own; there is never a paid fallback.

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

export const FREE_AI_QUOTA_GATE_CONTRACT_V1 = 'free-ai-quota-gate/v1';
const MINUTE = 60_000;
// Only real provider limits. Policy labels such as CONFIGURED_FREE_ONLY_QUOTA_UNKNOWN are not limits.
const RATE_LIMIT_PATTERN = /RATE_LIMITED|HTTP_429|RESOURCE_EXHAUSTED|QUOTA_EXCEEDED/u;

const PROVIDER_KEY_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/u;

function providerScopeKey(provider) {
  if (provider === null || provider === undefined) return null;
  const key = String(provider).trim().toLowerCase();
  if (!PROVIDER_KEY_PATTERN.test(key)) throw new Error(`invalid provider scope: ${String(provider).slice(0, 40)}`);
  return key;
}

// Without a provider scope this stays the single shared gate file the research
// coordinator has always used. With a provider scope each free provider gets its
// own file, so a Groq 429 can never pause Gemini (or the reverse).
export function freeAiQuotaGatePathV1(stateRoot, provider = null) {
  const key = providerScopeKey(provider);
  const name = key ? `free-ai-quota-gate-v1.${key}.json` : 'free-ai-quota-gate-v1.json';
  return join(resolve(String(stateRoot)), 'latest', name);
}

export async function readFreeAiQuotaGateV1(stateRoot, provider = null) {
  const key = providerScopeKey(provider);
  try { return JSON.parse(await readFile(freeAiQuotaGatePathV1(stateRoot, key), 'utf8')); }
  catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    if (!key) return null;
    // One-time migration: adopt the legacy shared file only when it already
    // belongs to this provider, never when it records another provider's pause.
    let legacy = null;
    try { legacy = JSON.parse(await readFile(freeAiQuotaGatePathV1(stateRoot), 'utf8')); }
    catch (legacyError) { if (legacyError?.code === 'ENOENT') return null; throw legacyError; }
    return providerScopeKey(legacy?.provider) === key ? legacy : null;
  }
}

export async function writeFreeAiQuotaGateV1(stateRoot, gate, provider = null) {
  const key = providerScopeKey(provider);
  const recorded = providerScopeKey(gate?.provider);
  if (key && recorded && recorded !== key) {
    throw new Error(`refusing to store a ${recorded} quota outcome in the ${key} gate`);
  }
  const path = freeAiQuotaGatePathV1(stateRoot, key);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(temporary, `${JSON.stringify(gate, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  await rename(temporary, path);
}

export function aiIntervalMinutesV1(env = process.env) {
  const value = Number(env?.RESEARCH_AI_MIN_INTERVAL_MINUTES ?? 60);
  return Number.isSafeInteger(value) && value >= 20 && value <= 240 ? value : 60;
}

function zonedMidnightAfter(nowMs, timeZone) {
  // Find the next instant where the wall clock in `timeZone` reads 00:00.
  const parts = (ms) => Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  }).formatToParts(new Date(ms)).map((p) => [p.type, p.value]));
  const p = parts(nowMs);
  const minutesIntoDay = (Number(p.hour) * 60) + Number(p.minute);
  let candidate = nowMs - (nowMs % MINUTE) + ((1440 - minutesIntoDay) * MINUTE);
  // DST days are 23/25 hours; nudge until the zone shows midnight.
  for (let k = 0; k < 4; k += 1) {
    const q = parts(candidate);
    if (q.hour === '00' && q.minute === '00') break;
    candidate += (Number(q.hour) >= 12 ? (24 - Number(q.hour)) : -Number(q.hour)) * 60 * MINUTE - (Number(q.minute) * MINUTE);
  }
  return candidate;
}

/** Gemini free quotas reset at midnight Pacific; Groq at midnight UTC. */
export function nextFreeAiDailyResetV1(provider, nowMs) {
  return zonedMidnightAfter(nowMs, provider === 'gemini' ? 'America/Los_Angeles' : 'UTC');
}

export function isRateLimitedV1({ cycle, review, cycleError, reviewError } = {}) {
  const reasons = [
    cycle?.reason, cycleError, reviewError, review?.reason,
    ...(Array.isArray(review?.blockedProfiles) ? review.blockedProfiles.map((row) => row?.reason) : []),
  ].map((value) => String(value ?? ''));
  return reasons.some((reason) => RATE_LIMIT_PATTERN.test(reason));
}

export function decideFreeAiRunV1({ gate, nowMs, researchCodeSha, intervalMinutes = 60 }) {
  if (gate?.pausedUntil && Number(gate.pausedUntil) > nowMs) {
    return Object.freeze({ run: false, reason: 'QUOTA_PAUSED_UNTIL_RESET', nextAiAt: Number(gate.pausedUntil) });
  }
  // A newly activated release always gets one AI pass (activation one-shot proof).
  if (gate?.lastResearchCodeSha !== researchCodeSha) return Object.freeze({ run: true, reason: 'NEW_RELEASE', nextAiAt: nowMs });
  // A rate-limited attempt did no useful AI work: retry as soon as its pause ends.
  if (Number(gate?.consecutiveRateLimits ?? 0) > 0) return Object.freeze({ run: true, reason: 'RETRY_AFTER_PAUSE', nextAiAt: nowMs });
  const last = Number(gate?.lastAiRunAt ?? 0);
  const due = last + (intervalMinutes * MINUTE);
  if (!(last > 0) || due <= nowMs + MINUTE) return Object.freeze({ run: true, reason: 'DUE', nextAiAt: nowMs });
  return Object.freeze({ run: false, reason: 'NOT_DUE', nextAiAt: due });
}

export function recordFreeAiOutcomeV1({ gate, nowMs, researchCodeSha, provider, rateLimited }) {
  const consecutive = rateLimited ? Number(gate?.consecutiveRateLimits ?? 0) + 1 : 0;
  let pausedUntil = null;
  let pauseReason = null;
  if (rateLimited) {
    if (consecutive === 1) { pausedUntil = nowMs + (20 * MINUTE); pauseReason = 'RATE_LIMITED_SHORT_BACKOFF'; }
    else if (consecutive === 2) { pausedUntil = nowMs + (60 * MINUTE); pauseReason = 'RATE_LIMITED_REPEATED'; }
    else {
      pausedUntil = Math.max(nowMs + (60 * MINUTE), nextFreeAiDailyResetV1(provider, nowMs) + (5 * MINUTE));
      pauseReason = 'FREE_DAILY_QUOTA_LIKELY_EXHAUSTED_WAIT_FOR_RESET';
    }
  }
  return Object.freeze({
    schemaVersion: 1,
    contract: FREE_AI_QUOTA_GATE_CONTRACT_V1,
    provider: provider ?? null,
    lastAiRunAt: nowMs,
    lastResearchCodeSha: researchCodeSha,
    consecutiveRateLimits: consecutive,
    pausedUntil,
    pausedUntilIso: pausedUntil ? new Date(pausedUntil).toISOString() : null,
    pauseReason,
    paidFallbackAllowed: false,
  });
}

export const COORDINATOR_TICK_MINUTES_V1 = 10;

/** Next coordinator tick boundary (aligned to the 10-minute cadence). */
export function nextCoordinatorTickV1(nowMs, tickMinutes = COORDINATOR_TICK_MINUTES_V1) {
  const step = Math.max(1, Number(tickMinutes) || COORDINATOR_TICK_MINUTES_V1) * MINUTE;
  return Math.floor(nowMs / step) * step + step;
}

/**
 * One coordinator tick: read the gate, decide, and emit an observable log line
 * so pause/resume transitions are visible in the coordinator log.
 */
export async function runCoordinatorTickV1({ stateRoot, nowMs, researchCodeSha, provider = null, intervalMinutes = 60, log = () => {} }) {
  const gate = await readFreeAiQuotaGateV1(stateRoot, provider);
  const decision = decideFreeAiRunV1({ gate, nowMs, researchCodeSha, intervalMinutes });
  const paused = gate?.pausedUntil && Number(gate.pausedUntil) > nowMs;
  log(`coordinator-tick provider=${provider ?? 'shared'} run=${decision.run} reason=${decision.reason} paused=${Boolean(paused)} nextAiAt=${decision.nextAiAt}`);
  return Object.freeze({ gate, decision, paused: Boolean(paused), nextTickAt: nextCoordinatorTickV1(nowMs) });
}
