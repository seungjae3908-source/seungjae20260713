import { test } from "node:test";
import assert from "node:assert/strict";
import { auditAiUsage, loadAiUsageAudit, providerAvailability, REMAINING_QUOTA_UNKNOWN } from "../scripts/lib/auto-dev/ai-usage-audit.js";

const NOW = Date.parse("2026-12-04T00:00:00.000Z");
const registry = {
  providers: { gemini: { model: "gemini-3.5-flash-lite", status: 200, verifiedAt: "2026-12-01T12:15:27.517Z" }, groq: { model: "openai/gpt-oss-20b", status: 200 } },
  registry: {
    gemini: { models: { "gemini-3.5-flash-lite": { accessible: true, freeStatus: "FREE_CONFIRMED", rateLimitUntil: null, excluded: false } } },
    groq: { models: { "openai/gpt-oss-20b": { accessible: true, freeStatus: "FREE_CONFIRMED", rateLimitUntil: null, excluded: false } } },
  },
};

test("remaining free quota is always UNKNOWN, never estimated", () => {
  const audit = auditAiUsage({ registry, appDefaults: { gemini: "gemini-3.5-flash-lite", groq: "openai/gpt-oss-20b" }, nowMs: NOW });
  for (const row of audit.providers) {
    assert.equal(row.remainingQuota, REMAINING_QUOTA_UNKNOWN);
    assert.equal(row.remainingQuotaReason, "PROVIDER_QUOTA_NOT_EXPOSED_TO_CLIENT");
  }
  assert.equal(audit.meaning, "READ_ONLY_NO_QUOTA_ESTIMATION");
});

test("call counts and cost stay null when there is no ledger", () => {
  const audit = auditAiUsage({ registry, appDefaults: {}, nowMs: NOW });
  assert.equal(audit.callAccounting.callsRecorded, null);
  assert.equal(audit.callAccounting.costUsd, null);
  assert.equal(audit.callAccounting.source, "NO_USAGE_LEDGER");
  assert.equal(audit.callAccounting.reason, "NO_LOCAL_CALL_LEDGER_AND_PROVIDERS_DO_NOT_REPORT_USAGE");
});

test("a local ledger is counted per provider", () => {
  const audit = auditAiUsage({
    registry,
    appDefaults: {},
    nowMs: NOW,
    callLedger: { calls: [{ provider: "gemini" }, { provider: "gemini" }, { provider: "groq" }] },
  });
  assert.equal(audit.callAccounting.callsRecorded, 3);
  assert.equal(audit.callAccounting.callsByProvider.gemini, 2);
  assert.equal(audit.callAccounting.callsByProvider.groq, 1);
  assert.equal(audit.callAccounting.costUsd, null, "cost is never invented even with a call ledger");
});

test("app default model drift against the verified registry is surfaced", () => {
  const audit = auditAiUsage({ registry, appDefaults: { gemini: "gemini-3.1-flash-lite", groq: "openai/gpt-oss-20b" }, nowMs: NOW });
  assert.deepEqual(audit.modelDrift, ["gemini"]);
  const gemini = audit.providers.find((row) => row.provider === "gemini");
  assert.equal(gemini.modelDrift.registryModel, "gemini-3.5-flash-lite");
  assert.equal(gemini.modelDrift.appDefaultModel, "gemini-3.1-flash-lite");
  assert.equal(gemini.modelDrift.matches, false);
});

test("availability distinguishes excluded, inaccessible, rate-limited and available", () => {
  assert.equal(providerAvailability(null, NOW), "NOT_REGISTERED");
  assert.equal(providerAvailability({ accessible: true, excluded: true }, NOW), "EXCLUDED");
  assert.equal(providerAvailability({ accessible: false, excluded: false }, NOW), "INACCESSIBLE");
  assert.equal(providerAvailability({ accessible: true, excluded: false, rateLimitUntil: "2026-12-04T01:00:00.000Z" }, NOW), "RATE_LIMITED");
  assert.equal(providerAvailability({ accessible: true, excluded: false, rateLimitUntil: "2026-12-03T00:00:00.000Z" }, NOW), "AVAILABLE");
});

test("the real repository audit stays read-only and honest", () => {
  const audit = loadAiUsageAudit({ repoRoot: "/root/seungjae20260713", nowMs: NOW });
  assert.equal(audit.providers.length, 2);
  assert.equal(audit.callAccounting.costUsd, null);
  for (const row of audit.providers) assert.equal(row.remainingQuota, "UNKNOWN");
  assert.equal(audit.guardrails.rateLimitHandling.note, "STATIC_CODE_EVIDENCE_ONLY_NOT_A_RUNTIME_PROOF");
  assert.equal(typeof audit.guardrails.rateLimitHandling.parsesRetryAfter, "boolean");
  // 36차 승인 반영: 앱 기본 모델과 registry 검증 모델의 drift 는 0 이어야 한다.
  assert.deepEqual(audit.modelDrift, []);
  for (const row of audit.providers) {
    assert.equal(row.modelDrift.matches, true, `${row.provider} default must match its verified registry model`);
  }
});
