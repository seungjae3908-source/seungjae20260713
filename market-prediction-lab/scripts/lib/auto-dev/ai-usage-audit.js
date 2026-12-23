/**
 * 무료 AI 협업 자동화 감사 (읽기 전용).
 *
 * 원칙:
 *  - 실제 확인할 수 없는 "남은 무료 한도"는 추정하지 않는다 → 항상 UNKNOWN + 사유.
 *  - 호출량/비용은 공급자가 클라이언트에 내려주지 않으며 로컬 원장도 없다 → null + NO_USAGE_LEDGER.
 *  - 429/재시도/중복 방지/체크포인트는 "코드에 존재하는가"를 정적 증거로만 표시한다(동작 증명 아님).
 *  - 어떤 값도 바꾸지 않는다(가격·쿼터·모델 설정 무변경).
 */
import { existsSync, readFileSync } from "node:fs";

export const AI_USAGE_AUDIT_VERSION = "ai-usage-audit-v1";

/** 공급자 API는 무료 잔여 한도를 조회하는 엔드포인트를 제공하지 않는다. */
export const REMAINING_QUOTA_UNKNOWN = "UNKNOWN";
export const REMAINING_QUOTA_REASON = "PROVIDER_QUOTA_NOT_EXPOSED_TO_CLIENT";

function finiteOrNull(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function parseIsoMs(value) {
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/** registry 항목에서 "지금 실제로 호출 가능한가"를 보수적으로 판정한다. */
export function providerAvailability(entry, nowMs) {
  if (!entry) return "NOT_REGISTERED";
  if (entry.excluded === true) return "EXCLUDED";
  if (entry.accessible !== true) return "INACCESSIBLE";
  const until = parseIsoMs(entry.rateLimitUntil);
  if (until !== null && until > nowMs) return "RATE_LIMITED";
  return "AVAILABLE";
}

function driftOf(label, registryModel, appModel) {
  const configured = typeof appModel === "string" && appModel.trim() !== "" ? appModel.trim() : null;
  return {
    provider: label,
    registryModel: typeof registryModel === "string" ? registryModel : null,
    appDefaultModel: configured,
    matches: Boolean(configured && registryModel && configured === registryModel),
    interpretation: "REGISTRY_VERIFIED_MODEL_VS_APP_DEFAULT",
  };
}

/**
 * @param {object} input
 * @param {object} input.registry ai-working-models.json 파싱 결과
 * @param {{gemini?: string|null, groq?: string|null}} input.appDefaults 앱이 실제로 쓰는 기본 모델
 * @param {object|null} input.callLedger 로컬 호출 원장(없으면 null)
 * @param {number} input.nowMs
 */
export function auditAiUsage(input) {
  const nowMs = finiteOrNull(input.nowMs) ?? Date.now();
  const registry = input.registry ?? {};
  const providers = registry.providers ?? {};
  const registryModels = registry.registry ?? {};

  const rows = ["gemini", "groq"].map((provider) => {
    const verified = providers[provider] ?? null;
    const registryEntry = verified?.model ? registryModels[provider]?.models?.[verified.model] ?? null : null;
    const appModel = input.appDefaults?.[provider] ?? null;
    return {
      provider,
      registryModel: verified?.model ?? null,
      registryVerifiedAt: verified?.verifiedAt ?? null,
      registryStatus: finiteOrNull(verified?.status),
      freeStatus: registryEntry?.freeStatus ?? "UNKNOWN",
      availability: providerAvailability(registryEntry, nowMs),
      rateLimitUntil: registryEntry?.rateLimitUntil ?? null,
      lastFailureType: registryEntry?.lastFailureType ?? null,
      lastFailureStatus: finiteOrNull(registryEntry?.lastFailureStatus),
      appDefaultModel: appModel,
      modelDrift: driftOf(provider, verified?.model ?? null, appModel),
      remainingQuota: REMAINING_QUOTA_UNKNOWN,
      remainingQuotaReason: REMAINING_QUOTA_REASON,
    };
  });

  const ledgerRows = Array.isArray(input.callLedger?.calls) ? input.callLedger.calls : null;
  const callsByProvider = {};
  if (ledgerRows) {
    for (const row of ledgerRows) {
      const provider = typeof row?.provider === "string" ? row.provider : "unknown";
      callsByProvider[provider] = (callsByProvider[provider] ?? 0) + 1;
    }
  }

  const rateLimit = input.rateLimitEvidence ?? {};
  return Object.freeze({
    version: AI_USAGE_AUDIT_VERSION,
    generatedAt: new Date(nowMs).toISOString(),
    providers: Object.freeze(rows.map((row) => Object.freeze(row))),
    modelDrift: Object.freeze(rows.filter((row) => !row.modelDrift.matches).map((row) => row.provider)),
    callAccounting: Object.freeze({
      callsRecorded: ledgerRows ? ledgerRows.length : null,
      callsByProvider: ledgerRows ? Object.freeze(callsByProvider) : null,
      costUsd: null,
      source: ledgerRows ? "LOCAL_CALL_LEDGER" : "NO_USAGE_LEDGER",
      reason: ledgerRows ? null : "NO_LOCAL_CALL_LEDGER_AND_PROVIDERS_DO_NOT_REPORT_USAGE",
    }),
    guardrails: Object.freeze({
      rateLimitHandling: Object.freeze({
        staticEvidence: rateLimit.staticEvidence === true,
        parsesRetryAfter: rateLimit.parsesRetryAfter === true,
        perProviderCooldown: rateLimit.perProviderCooldown === true,
        note: "STATIC_CODE_EVIDENCE_ONLY_NOT_A_RUNTIME_PROOF",
      }),
      duplicateGuard: input.duplicateGuard ?? "UNKNOWN",
      checkpointResume: input.checkpointResume ?? "UNKNOWN",
    }),
    meaning: "READ_ONLY_NO_QUOTA_ESTIMATION",
  });
}

/** 저장소에서 실제 입력을 모아 감사한다(네트워크 호출 없음). */
export function loadAiUsageAudit({ repoRoot, nowMs = Date.now() } = {}) {
  const registryPath = `${repoRoot}/data/ai-working-models.json`;
  const registry = existsSync(registryPath) ? JSON.parse(readFileSync(registryPath, "utf8")) : {};
  const chatSource = readFileSync(`${repoRoot}/api-server/src/services/ai-chat.service.ts`, "utf8");
  const routerSource = readFileSync(`${repoRoot}/market-prediction-lab/scripts/lib/auto-dev/dual-ai-router.js`, "utf8");
  const loopSource = readFileSync(`${repoRoot}/market-prediction-lab/scripts/auto-dev-loop.js`, "utf8");
  const gemini = chatSource.match(/defaultGeminiModel\s*=\s*['"]([^'"]+)['"]/u)?.[1] ?? null;
  const groq = chatSource.match(/defaultGroqModel\s*=\s*['"]([^'"]+)['"]/u)?.[1] ?? null;
  const ledgerPath = `${repoRoot}/market-prediction-lab/docs/research-loop/ai-usage-ledger.json`;
  const callLedger = existsSync(ledgerPath) ? JSON.parse(readFileSync(ledgerPath, "utf8")) : null;
  return auditAiUsage({
    registry,
    appDefaults: { gemini, groq },
    callLedger,
    nowMs,
    rateLimitEvidence: {
      staticEvidence: /rate_limited/u.test(routerSource),
      parsesRetryAfter: /retry-after/iu.test(routerSource),
      perProviderCooldown: /SAME_PROVIDER_RETRY_CODES/u.test(routerSource),
    },
    duplicateGuard: /duplicate guards/u.test(loopSource) ? "STATIC_PRESENT" : "UNKNOWN",
    checkpointResume: /checkpoint/iu.test(loopSource) ? "STATIC_PRESENT" : "UNKNOWN",
  });
}
