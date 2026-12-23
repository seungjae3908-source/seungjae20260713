
import { createRequire as __createRequire } from 'node:module';
const require = __createRequire(import.meta.url);


// src/tools/paper-forward-canonical-wiring-run.ts
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
var TRUTHY = /* @__PURE__ */ new Set(["1", "true", "yes", "on", "enabled"]);
var FORBIDDEN_LIVE_KEYS = [
  "LIVE_TRADING",
  "LIVE_TRADING_ENABLED",
  "REAL_ORDER_ENABLED",
  "PRIVATE_API_ENABLED",
  "PRIVATE_ACCOUNT_ACCESS",
  "PRIVATE_TRADING_API_ALLOWED"
];
function truthy(value) {
  return TRUTHY.has(String(value ?? "").trim().toLowerCase());
}
function fatal(message, code) {
  console.error(`[paper-forward-wiring] ${message}`);
  process.exit(code);
}
async function main() {
  if (!truthy(process.env.PAPER_FORWARD_CANONICAL_WIRING_EXECUTE)) {
    fatal("PAPER_FORWARD_CANONICAL_WIRING_EXECUTE must be explicitly true", 65);
  }
  for (const key of FORBIDDEN_LIVE_KEYS) {
    if (truthy(process.env[key])) fatal(`forbidden live/private flag enabled: ${key}`, 65);
  }
  const entry = process.env.PAPER_FORWARD_RUNTIME_ENTRY ?? "";
  if (!entry) fatal("PAPER_FORWARD_RUNTIME_ENTRY missing", 66);
  const entryPath = resolve(entry);
  const releaseRoot = resolve(dirname(entryPath), "..");
  const mod = await import(pathToFileURL(entryPath).href);
  if (typeof mod.runPaperForwardScheduleCli !== "function") {
    fatal("runPaperForwardScheduleCli export missing", 66);
  }
  const loadRelease = async (relativePath) => import(pathToFileURL(join(releaseRoot, relativePath)).href);
  const naturalFunnelMod = await loadRelease("src/authoritative-paper-natural-funnel-v1.js");
  const factoryMod = await loadRelease("src/authoritative-paper-runtime-factory-v1.js");
  const evidenceRuntimeMod = await loadRelease("src/paper-forward-evidence-runtime-v1.js");
  const meaningfulSearchMod = await loadRelease("src/meaningful-search-scheduled-paper-provider-v1.js");
  if (typeof naturalFunnelMod.createNaturalFunnelObservedPaperRuntimeFromSourceWiring !== "function" || typeof factoryMod.auditAuthoritativePaperSourceWiring !== "function" || typeof evidenceRuntimeMod.createCanonicalPaperForwardEvidenceProvider !== "function" || typeof meaningfulSearchMod.wrapPaperForwardProviderWithMeaningfulSearch !== "function") {
    fatal("pinned release canonical wiring modules incomplete", 66);
  }
  const env = {
    ...process.env,
    PAPER_FORWARD_SCHEDULE_ACTIVE: process.env.PAPER_FORWARD_SCHEDULE_ACTIVE ?? "true",
    PAPER_FORWARD_OBSERVATION_ONLY: "1",
    PAPER_FORWARD_OUTCOME_ACCUMULATION_ENABLED: "false",
    RESEARCH_PRODUCTION: "true"
  };
  if (typeof mod.resolveOutcomeAccumulationEnabled === "function" && truthy(mod.resolveOutcomeAccumulationEnabled(env))) {
    fatal("observation-only mode would enable outcome accumulation", 70);
  }
  const authoritativePaperDependenciesFactory = ({ sourceWiring, providerOptions }) => {
    const sourceWiringAudit = factoryMod.auditAuthoritativePaperSourceWiring(sourceWiring);
    const paperRuntimeForMarket = naturalFunnelMod.createNaturalFunnelObservedPaperRuntimeFromSourceWiring({
      sourceWiring,
      now: () => Date.now()
    });
    const providerEnv = {
      ...providerOptions?.env ?? env,
      RESEARCH_PRODUCTION: "false",
      PAPER_FORWARD_OBSERVATION_ONLY: "1"
    };
    const baseProvider = evidenceRuntimeMod.createCanonicalPaperForwardEvidenceProvider({
      env: providerEnv,
      clock: Date.now
    });
    const futuresProvider = meaningfulSearchMod.wrapPaperForwardProviderWithMeaningfulSearch({
      provider: baseProvider,
      paperRuntimeForMarket
    });
    const publicEvidenceProvider = Object.freeze({
      async collectPublicEvidence(input) {
        if (input?.market === "CRYPTO_FUTURES") {
          return futuresProvider.collectPublicEvidence(input);
        }
        return baseProvider.collectPublicEvidence(input);
      }
    });
    return Object.freeze({ paperRuntimeForMarket, publicEvidenceProvider, sourceWiringAudit });
  };
  const settled = await mod.runPaperForwardScheduleCli(env, { authoritativePaperDependenciesFactory });
  if (settled) {
    const stage = settled?.canonicalNaturalStageEvidence?.stageCounts ?? {};
    console.log(
      "[paper-forward-wiring] status=" + String(settled.status ?? "NONE") + " cycle=" + String(settled.cycleId ?? "NONE") + " signalCandidate=" + String(stage.signalCandidate?.count ?? settled.signalCandidateCount ?? "null") + " entryEligible=" + String(stage.entryEligible?.count ?? settled.entryEligibleCount ?? "null") + " entry=" + String(stage.entry?.count ?? settled.entryCount ?? "null") + " firstZero=" + String(settled.naturalFirstZeroStage ?? settled.canonicalNaturalFirstZeroStage ?? "UNKNOWN") + ":" + String(settled.naturalFirstZeroReason ?? settled.canonicalNaturalFirstZeroReason ?? "UNKNOWN")
    );
  }
}
void main();
//# sourceMappingURL=paper-forward-canonical-wiring-run.mjs.map
