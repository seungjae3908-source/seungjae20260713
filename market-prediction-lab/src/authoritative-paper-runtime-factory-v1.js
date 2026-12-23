import { runCanonicalMeaningfulSearchPaperMarketWithAdmissionBundles } from "./canonical-paper-admission-bundle-injection-runtime-v1.js";
import { createCanonicalPaperForwardEvidenceProvider } from "./paper-forward-evidence-runtime-v1.js";

export const AUTHORITATIVE_PAPER_RUNTIME_FACTORY_CONTRACT = Object.freeze({
  version: "authoritative-paper-runtime-factory-v1",
  ownedMarkets: Object.freeze(["CRYPTO_FUTURES"]),
  bundleSchemaVersion: "scanner-paper-admission-evidence-bundle-v1",
  executionAuthority: "NONE",
  simulatedOnly: true,
  liveOrderAllowed: false,
  privateTradingApiAllowed: false,
  orderSubmitted: false,
  exchangeRequestSent: false,
  productionMutationAllowed: false,
  scheduleActivationAuthority: false,
  profitabilityClaimAllowed: false,
});

export const AUTHORITATIVE_PAPER_SOURCE_WIRING_CONTRACT = Object.freeze({
  version: "authoritative-paper-source-wiring-v1",
  requiredCallbacks: Object.freeze([
    "createPaperAdmissionEvidenceProducer",
    "scanBatchForMarket",
    "paperCandidateForCard",
    "learningSnapshotForCard",
    "paperStateForCard",
    "contractRulesForCard",
    "publicEvidenceForCard",
    "executionObservationForCard",
    "supplementalCostEvidenceForCard",
  ]),
  firstZeroStageWhenBlocked: "UNKNOWN",
  unknownIsZero: false,
  executionAuthority: "NONE",
  scheduleActivationAuthority: false,
});

export const AUTHORITATIVE_PAPER_STAGE_MEASUREMENT_CONTRACT = Object.freeze({
  version: "authoritative-paper-stage-measurements-v1",
  stages: Object.freeze([
    "Scanner Candidate",
    "Profit Gate",
    "Identity",
    "Paper Admission",
    "Entry",
    "Position",
    "Exit",
    "Settlement",
  ]),
  measuredStatuses: Object.freeze(["MEASURED", "PARTIAL", "UNKNOWN"]),
  firstZeroRequiresMeasuredPrefix: true,
  unknownIsZero: false,
});

const OWNED_MARKET = "CRYPTO_FUTURES";
const BUNDLE_SCHEMA = "scanner-paper-admission-evidence-bundle-v1";
const TRUTHY = new Set(["1", "true", "yes", "on", "enabled"]);
const SOURCE_BLOCKERS = Object.freeze({
  createPaperAdmissionEvidenceProducer: "AUTHORITATIVE_ADMISSION_PRODUCER_FACTORY_SOURCE_UNAVAILABLE",
  scanBatchForMarket: "AUTHORITATIVE_SCANNER_BATCH_SOURCE_UNAVAILABLE",
  paperCandidateForCard: "AUTHORITATIVE_PAPER_CANDIDATE_SOURCE_UNAVAILABLE",
  learningSnapshotForCard: "AUTHORITATIVE_LEARNING_SNAPSHOT_SOURCE_UNAVAILABLE",
  paperStateForCard: "AUTHORITATIVE_PAPER_STATE_SOURCE_UNAVAILABLE",
  contractRulesForCard: "AUTHORITATIVE_CONTRACT_RULES_SOURCE_UNAVAILABLE",
  publicEvidenceForCard: "AUTHORITATIVE_PUBLIC_EVIDENCE_SOURCE_UNAVAILABLE",
  executionObservationForCard: "AUTHORITATIVE_EXECUTION_OBSERVATION_SOURCE_UNAVAILABLE",
  supplementalCostEvidenceForCard: "AUTHORITATIVE_SUPPLEMENTAL_COST_SOURCE_UNAVAILABLE",
});

function freeze(value) {
  return Object.freeze(value);
}

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function nonEmpty(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function truthy(value) {
  return TRUTHY.has(String(value ?? "").trim().toLowerCase());
}

function blockedDataSourceContract(value, callback) {
  const contract = value?.authoritativeBlockedData;
  return isRecord(contract)
    && contract.schemaVersion === "authoritative-paper-blocked-data-source-contract-v1"
    && contract.callback === callback
    && contract.status === "BLOCKED_DATA"
    && contract.ownerStatus === "OWNER_MISSING"
    && nonEmpty(contract.blocker)
    && nonEmpty(contract.provenance)
    && contract.unknownIsZero === false
    ? contract
    : null;
}

function callbackOwnerContract(value, callback) {
  const contract = value?.authoritativeOwner;
  return isRecord(contract)
    && contract.schemaVersion === "authoritative-paper-callback-owner-contract-v1"
    && contract.callback === callback
    && contract.ownerStatus === "OWNER_EXISTS"
    && contract.dataReadiness === "RUNTIME_VALIDATED_BLOCKED_DATA"
    && nonEmpty(contract.implementation)
    && Array.isArray(contract.requiredData)
    && contract.requiredData.length > 0
    && contract.requiredData.every(nonEmpty)
    && contract.missingDataBehavior === "BLOCKED_DATA"
    && contract.unknownIsZero === false
    ? contract
    : null;
}

function stageMeasurement(stage, {
  status = "UNKNOWN",
  count = null,
  blocker = null,
  provenance = null,
  measuredAtMs = null,
} = {}) {
  const measurable = status === "MEASURED" || status === "PARTIAL";
  return freeze({
    stage,
    status: measurable ? status : "UNKNOWN",
    count: measurable && Number.isInteger(count) && count >= 0 ? count : null,
    blocker: nonEmpty(blocker) ? blocker : null,
    provenance: nonEmpty(provenance) ? provenance : null,
    measuredAtMs: Number.isFinite(measuredAtMs) && measuredAtMs > 0 ? measuredAtMs : null,
  });
}

function unknownStageMeasurements(blocker = null) {
  return freeze(AUTHORITATIVE_PAPER_STAGE_MEASUREMENT_CONTRACT.stages.map((stage) => stageMeasurement(stage, {
    blocker,
  })));
}

function firstMeasuredZero(stageMeasurements, fallbackReason = "EARLIER_STAGE_NOT_MEASURED") {
  for (const measurement of stageMeasurements) {
    if (measurement.status !== "MEASURED") {
      return freeze({ stage: "UNKNOWN", reason: measurement.blocker ?? fallbackReason });
    }
    if (measurement.count === 0) {
      return freeze({ stage: measurement.stage, reason: "MEASURED_ZERO" });
    }
  }
  return freeze({ stage: "UNKNOWN", reason: "NO_MEASURED_ZERO" });
}

function stageCount(stageMeasurements, stage) {
  return stageMeasurements.find((row) => row.stage === stage)?.count ?? null;
}

function safeEnvelope(value) {
  return value?.executionAuthority === "NONE"
    && value?.simulatedOnly === true
    && value?.liveOrderAllowed === false
    && value?.privateTradingApiAllowed === false
    && value?.orderSubmitted === false
    && value?.exchangeRequestSent === false
    && value?.productionMutationAllowed === false;
}

function emptyPaperBridge() {
  return freeze({
    candidates: freeze([]),
    exitSignals: freeze([]),
    blocked: null,
    noTrade: null,
    eligible: null,
    exits: null,
    executionAuthority: "NONE",
    liveTrading: false,
    realOrder: false,
    privateApi: false,
  });
}

function blockedRuntime(
  market,
  status,
  blockers = [status],
  sourceWiringAudit = null,
  stageMeasurements = null,
) {
  const unique = [...new Set((Array.isArray(blockers) ? blockers : [status]).filter(nonEmpty))];
  const stages = Array.isArray(stageMeasurements)
    ? freeze(stageMeasurements)
    : Array.isArray(sourceWiringAudit?.stageMeasurements)
      ? sourceWiringAudit.stageMeasurements
      : unknownStageMeasurements(unique[0] ?? status);
  const firstZero = firstMeasuredZero(stages, sourceWiringAudit?.firstZeroReason ?? status);
  return freeze({
    schemaVersion: "authoritative-paper-runtime-fail-closed-v1",
    market: market ?? null,
    status,
    search: freeze({ outcome: "SEARCH_FAILURE", validNoTrade: false, searchFailure: true }),
    admissionBlockers: freeze(unique),
    simulationBlockers: freeze([]),
    evaluatedPaperCandidates: null,
    capturedProfitGateCandidates: null,
    admissionBridgeReadyCandidates: null,
    admissionBlockedCandidates: null,
    simulationReadyCandidates: null,
    simulationBlockedCandidates: null,
    bridgeEligibleCandidates: null,
    bridgeExitSignals: null,
    bridgeBlockedCandidates: null,
    paperBridge: emptyPaperBridge(),
    authoritativePaperRuntimeFactory: AUTHORITATIVE_PAPER_RUNTIME_FACTORY_CONTRACT,
    executionAuthority: "NONE",
    simulatedOnly: true,
    liveOrderAllowed: false,
    privateTradingApiAllowed: false,
    orderSubmitted: false,
    exchangeRequestSent: false,
    productionMutationAllowed: false,
    profitabilityClaimAllowed: false,
    ...(sourceWiringAudit == null ? {} : { sourceWiringAudit }),
    stageMeasurements: stages,
    firstZeroStage: firstZero.stage,
    firstZeroReason: firstZero.reason,
    scannerCandidateCount: stageCount(stages, "Scanner Candidate"),
    canonicalPaperCandidateCount: stageCount(stages, "Identity"),
    entryCount: stageCount(stages, "Entry"),
    settlementCount: stageCount(stages, "Settlement"),
  });
}

export function auditAuthoritativePaperSourceWiring(sourceWiring = {}) {
  if (!isRecord(sourceWiring)) throw new TypeError("authoritative Paper sourceWiring must be an object");
  const requiredCallbacks = AUTHORITATIVE_PAPER_SOURCE_WIRING_CONTRACT.requiredCallbacks;
  const readyCallbacks = requiredCallbacks.filter((name) => typeof sourceWiring[name] === "function");
  const missingCallbacks = requiredCallbacks.filter((name) => typeof sourceWiring[name] !== "function");
  const missingCallbackBlockers = missingCallbacks.map((name) => SOURCE_BLOCKERS[name]);
  const blockedDataContracts = readyCallbacks
    .map((name) => blockedDataSourceContract(sourceWiring[name], name))
    .filter(Boolean);
  const ownerMissingCallbacks = blockedDataContracts.map((contract) => contract.callback);
  const callbackOwnerContracts = readyCallbacks
    .map((name) => callbackOwnerContract(sourceWiring[name], name))
    .filter(Boolean);
  const ownerExistsCallbacks = callbackOwnerContracts.map((contract) => contract.callback);
  const dataBlockers = [...new Set(blockedDataContracts.map((contract) => contract.blocker))];
  const blockers = [...missingCallbackBlockers, ...dataBlockers];
  const status = missingCallbacks.length > 0
    ? "BLOCKED_DATA"
    : dataBlockers.length > 0
      ? "CALLBACKS_CONNECTED_BLOCKED_DATA"
      : "CALLABLES_READY";
  const firstZeroReason = missingCallbacks.length > 0
    ? "AUTHORITATIVE_CALLBACK_SOURCE_UNAVAILABLE"
    : dataBlockers.length > 0
      ? "AUTHORITATIVE_EVIDENCE_DATA_UNAVAILABLE"
      : null;
  return freeze({
    schemaVersion: "authoritative-paper-source-wiring-audit-v1",
    status,
    requiredCallbacks,
    readyCallbacks: freeze(readyCallbacks),
    missingCallbacks: freeze(missingCallbacks),
    ownerMissingCallbacks: freeze(ownerMissingCallbacks),
    ownerExistsCallbacks: freeze(ownerExistsCallbacks),
    callbackOwnerContracts: freeze(callbackOwnerContracts),
    blockedDataContracts: freeze(blockedDataContracts),
    dataBlockers: freeze(dataBlockers),
    blockers: freeze(blockers),
    firstZeroStage: "UNKNOWN",
    firstZeroReason,
    stageMeasurements: unknownStageMeasurements(firstZeroReason),
    scannerCandidateCount: null,
    canonicalPaperCandidateCount: null,
    entryCount: null,
    settlementCount: null,
    unknownIsZero: false,
    executionAuthority: "NONE",
    scheduleActivationAuthority: false,
  });
}

function failClosedSourceWiringRuntime(status, blockers, sourceWiringAudit) {
  return async function failClosedAuthoritativePaperRuntime({ market } = {}) {
    if (market !== OWNED_MARKET) {
      return blockedRuntime(market, "AUTHORITATIVE_ADMISSION_MARKET_NOT_OWNED");
    }
    return blockedRuntime(market, status, blockers, sourceWiringAudit);
  };
}

function paperAdmissionEvidenceProducer(sourceWiring) {
  return sourceWiring.createPaperAdmissionEvidenceProducer({
    paperCandidateSource: sourceWiring.paperCandidateForCard,
    learningSnapshotSource: sourceWiring.learningSnapshotForCard,
    paperStateSource: sourceWiring.paperStateForCard,
    contractRulesSource: sourceWiring.contractRulesForCard,
    publicEvidenceSource: sourceWiring.publicEvidenceForCard,
    executionObservationSource: sourceWiring.executionObservationForCard,
    supplementalCostEvidenceSource: sourceWiring.supplementalCostEvidenceForCard,
  });
}

export function createAuthoritativePaperRuntimeFromSourceWiring({
  sourceWiring = {},
  ...runtimeOptions
} = {}) {
  const sourceWiringAudit = auditAuthoritativePaperSourceWiring(sourceWiring);
  if (sourceWiringAudit.missingCallbacks.length > 0) {
    return failClosedSourceWiringRuntime(
      "AUTHORITATIVE_RECURRING_SOURCE_WIRING_BLOCKED",
      sourceWiringAudit.blockers,
      sourceWiringAudit,
    );
  }

  let producer;
  try {
    producer = paperAdmissionEvidenceProducer(sourceWiring);
  } catch {
    return failClosedSourceWiringRuntime(
      "AUTHORITATIVE_ADMISSION_PRODUCER_CONSTRUCTION_FAILED",
      ["AUTHORITATIVE_ADMISSION_PRODUCER_CONSTRUCTION_FAILED"],
      sourceWiringAudit,
    );
  }
  if (typeof producer !== "function") {
    return failClosedSourceWiringRuntime(
      "AUTHORITATIVE_ADMISSION_PRODUCER_INVALID",
      ["AUTHORITATIVE_ADMISSION_PRODUCER_INVALID"],
      sourceWiringAudit,
    );
  }

  const runtime = createAuthoritativePaperRuntimeForMarket({
    ...runtimeOptions,
    scanBatchForMarket: sourceWiring.scanBatchForMarket,
    paperAdmissionEvidenceForCard: producer,
    authoritativeSourceDataBlockers: sourceWiringAudit.dataBlockers,
  });
  return async function auditedAuthoritativePaperRuntime(input = {}) {
    const result = await runtime(input);
    return freeze({ ...result, sourceWiringAudit });
  };
}

function producerBlockError(blockers) {
  const normalized = [...new Set((Array.isArray(blockers) ? blockers : []).filter(nonEmpty))];
  const error = new Error("AUTHORITATIVE_ADMISSION_EVIDENCE_BLOCKED");
  error.code = "AUTHORITATIVE_ADMISSION_EVIDENCE_BLOCKED";
  error.authoritativeAdmissionBlockers = normalized.length > 0
    ? normalized
    : ["AUTHORITATIVE_ADMISSION_EVIDENCE_BLOCKED"];
  return error;
}

function validProducerResult(value) {
  return isRecord(value)
    && value.status === "READY"
    && isRecord(value.bundle)
    && value.bundle.schemaVersion === BUNDLE_SCHEMA
    && safeEnvelope(value)
    && safeEnvelope(value.bundle);
}

function validRuntimeResult(value, market) {
  return isRecord(value)
    && value.market === market
    && nonEmpty(value.status)
    && isRecord(value.search)
    && isRecord(value.paperBridge)
    && Array.isArray(value.paperBridge.candidates)
    && Array.isArray(value.paperBridge.exitSignals)
    && safeEnvelope(value);
}

function runtimeOptionsForInvocation({ profitInputForCard, maximumBatches, onProgress, now }) {
  return {
    ...(typeof profitInputForCard === "function" ? { profitInputForCard } : {}),
    ...(Number.isInteger(maximumBatches) ? { maximumBatches } : {}),
    ...(typeof onProgress === "function" ? { onProgress } : {}),
    ...(typeof now === "function" ? { now } : {}),
  };
}

function safeMeasurementTime(now) {
  try {
    const value = now();
    return Number.isFinite(value) && value > 0 ? value : null;
  } catch {
    return null;
  }
}

function runtimeStageMeasurements({
  completed,
  runtime = null,
  scanBatchCalls,
  scannerCandidateCount,
  producerReadyCount,
  blocker = null,
  measuredAtMs = null,
}) {
  const scannerMeasured = completed && scanBatchCalls > 0;
  const scannerPartial = !completed && scanBatchCalls > 0;
  const profitGateCount = Number.isInteger(runtime?.capturedProfitGateCandidates)
    ? runtime.capturedProfitGateCandidates
    : null;
  const identityMeasured = scannerMeasured
    && producerReadyCount === scannerCandidateCount
    && profitGateCount != null;
  const admissionCount = Number.isInteger(runtime?.admissionBridgeReadyCandidates)
    ? runtime.admissionBridgeReadyCandidates
    : null;
  const exitCount = Number.isInteger(runtime?.bridgeExitSignals)
    ? runtime.bridgeExitSignals
    : null;
  return freeze([
    stageMeasurement("Scanner Candidate", {
      status: scannerMeasured ? "MEASURED" : scannerPartial ? "PARTIAL" : "UNKNOWN",
      count: scannerCandidateCount,
      blocker: completed ? null : blocker,
      provenance: scanBatchCalls > 0 ? "CryptoSignalScannerService scanBatch response.cards" : null,
      measuredAtMs,
    }),
    stageMeasurement("Profit Gate", {
      status: completed && profitGateCount != null ? "MEASURED" : "UNKNOWN",
      count: profitGateCount,
      blocker: completed ? null : blocker,
      provenance: completed && profitGateCount != null
        ? "canonical-meaningful-search-paper-runtime-v1.capturedProfitGateCandidates"
        : null,
      measuredAtMs,
    }),
    stageMeasurement("Identity", {
      status: identityMeasured ? "MEASURED" : "UNKNOWN",
      count: identityMeasured ? profitGateCount : null,
      blocker: completed ? null : blocker,
      provenance: identityMeasured
        ? "#546 validated bundle injection for every scanned card + measured Profit Gate subset"
        : null,
      measuredAtMs,
    }),
    stageMeasurement("Paper Admission", {
      status: completed && admissionCount != null ? "MEASURED" : "UNKNOWN",
      count: admissionCount,
      blocker: completed ? null : blocker,
      provenance: completed && admissionCount != null
        ? "canonical-meaningful-search-paper-runtime-v1.admissionBridgeReadyCandidates"
        : null,
      measuredAtMs,
    }),
    stageMeasurement("Entry", {
      blocker: "RECURRING_PAPER_ENTRY_NOT_MEASURED_BY_ADMISSION_RUNTIME",
    }),
    stageMeasurement("Position", {
      blocker: "RECURRING_PAPER_POSITION_NOT_MEASURED_BY_ADMISSION_RUNTIME",
    }),
    stageMeasurement("Exit", {
      status: completed && exitCount != null ? "MEASURED" : "UNKNOWN",
      count: exitCount,
      blocker: completed ? null : blocker,
      provenance: completed && exitCount != null
        ? "canonical-meaningful-search-paper-runtime-v1.bridgeExitSignals"
        : null,
      measuredAtMs,
    }),
    stageMeasurement("Settlement", {
      blocker: "RECURRING_PAPER_SETTLEMENT_NOT_MEASURED_BY_ADMISSION_RUNTIME",
    }),
  ]);
}

export function createAuthoritativePaperRuntimeForMarket({
  scanBatchForMarket,
  paperAdmissionEvidenceForCard,
  profitInputForCard,
  maximumBatches,
  onProgress,
  now = () => Date.now(),
  authoritativeSourceDataBlockers = [],
  runRuntimeWithAdmissionBundles = runCanonicalMeaningfulSearchPaperMarketWithAdmissionBundles,
} = {}) {
  if (typeof scanBatchForMarket !== "function") throw new TypeError("authoritative scanBatchForMarket is required");
  if (typeof paperAdmissionEvidenceForCard !== "function") {
    throw new TypeError("authoritative paperAdmissionEvidenceForCard is required");
  }
  if (typeof now !== "function") throw new TypeError("authoritative Paper runtime clock is required");
  if (!Array.isArray(authoritativeSourceDataBlockers)
    || authoritativeSourceDataBlockers.some((value) => !nonEmpty(value))) {
    throw new TypeError("authoritative source data blockers must be an array of non-empty strings");
  }
  const sourceDataBlockers = freeze([...new Set(authoritativeSourceDataBlockers)]);
  if (typeof runRuntimeWithAdmissionBundles !== "function") {
    throw new TypeError("canonical admission-bundle runtime is required");
  }
  if (maximumBatches != null && (!Number.isInteger(maximumBatches) || maximumBatches < 1)) {
    throw new TypeError("positive integer maximumBatches is required when provided");
  }

  return async function authoritativePaperRuntimeForMarket({ market, cycle, signal } = {}) {
    if (market !== OWNED_MARKET) {
      return blockedRuntime(market, "AUTHORITATIVE_ADMISSION_MARKET_NOT_OWNED");
    }

    let scanBatch;
    try {
      scanBatch = await scanBatchForMarket({ market, cycle, signal });
    } catch {
      return blockedRuntime(market, "AUTHORITATIVE_SCANNER_RUNTIME_FAILED");
    }
    if (typeof scanBatch !== "function") {
      return blockedRuntime(market, "AUTHORITATIVE_SCANNER_RUNTIME_UNAVAILABLE");
    }

    let scanBatchCalls = 0;
    let scannerCandidateCount = 0;
    let producerReadyCount = 0;
    let blockedCardCount = 0;
    const blockedCardBlockers = [];
    const trackedScanBatch = async (...args) => {
      const response = await scanBatch(...args);
      if (!isRecord(response) || !Array.isArray(response.cards)) {
        throw new Error("AUTHORITATIVE_SCANNER_RESPONSE_INVALID");
      }
      scanBatchCalls += 1;
      scannerCandidateCount += response.cards.length;
      return response;
    };

    // 대표 결정(2026-12-23): 카드 1장의 증거 결측은 그 카드에 대한 거절이지
    // 시장 전체 스캔을 중단할 사유가 아니다. 이전에는 첫 배치의 첫 결측 카드에서
    // throw 로 전체 런타임이 멈춰 유니버스 922종목 중 알파벳 첫 20종목만 매 사이클
    // 조사되고 나머지 902종목은 구조적으로 평가되지 않았다. 결측 카드는 번들 없이
    // 넘기고(종이 승인·체결 권한 생성 없음), 시장 전체 결과는 모든 카드가 결측일
    // 때에만 BLOCKED_DATA 로 반환한다.
    const recordBlockedCard = (blockers) => {
      blockedCardCount += 1;
      const normalized = (Array.isArray(blockers) ? blockers : []).filter(nonEmpty);
      blockedCardBlockers.push(...(normalized.length > 0 ? normalized : ["P0_C9_AUTHORITATIVE_EVIDENCE_BLOCKED"]));
    };

    const paperAdmissionBundleForCard = async (card, selectedMarket) => {
      let produced;
      try {
        produced = await paperAdmissionEvidenceForCard({
          card,
          market: selectedMarket,
          cycle,
          signal,
        });
      } catch {
        recordBlockedCard([
          ...sourceDataBlockers,
          "P0_C9_AUTHORITATIVE_EVIDENCE_SOURCE_FAILED",
        ]);
        return null;
      }
      if (!validProducerResult(produced)) {
        recordBlockedCard([
          ...sourceDataBlockers,
          ...(Array.isArray(produced?.blockers) ? produced.blockers : []),
        ]);
        return null;
      }
      producerReadyCount += 1;
      return produced.bundle;
    };

    try {
      const runtime = await runRuntimeWithAdmissionBundles({
        market,
        scanBatch: trackedScanBatch,
        paperAdmissionBundleForCard,
        ...runtimeOptionsForInvocation({ profitInputForCard, maximumBatches, onProgress, now }),
      });
      if (!validRuntimeResult(runtime, market)) {
        return blockedRuntime(market, "AUTHORITATIVE_PAPER_RUNTIME_CONTRACT_INVALID");
      }
      const measuredAtMs = safeMeasurementTime(now);
      if (measuredAtMs == null) {
        return blockedRuntime(market, "AUTHORITATIVE_STAGE_MEASUREMENT_CLOCK_INVALID");
      }
      const stageMeasurements = runtimeStageMeasurements({
        completed: true,
        runtime,
        scanBatchCalls,
        scannerCandidateCount,
        producerReadyCount,
        measuredAtMs,
      });
      if (blockedCardCount > 0 && producerReadyCount === 0 && scannerCandidateCount > 0) {
        const blockers = [...new Set(blockedCardBlockers)].filter(nonEmpty);
        const blockedStages = runtimeStageMeasurements({
          completed: false,
          scanBatchCalls,
          scannerCandidateCount,
          producerReadyCount,
          blocker: blockers[0] ?? "P0_C9_AUTHORITATIVE_EVIDENCE_BLOCKED",
          measuredAtMs,
        });
        return blockedRuntime(
          market,
          "AUTHORITATIVE_ADMISSION_EVIDENCE_BLOCKED",
          blockers.length > 0 ? blockers : ["P0_C9_AUTHORITATIVE_EVIDENCE_BLOCKED"],
          null,
          blockedStages,
        );
      }
      const firstZero = firstMeasuredZero(stageMeasurements);
      return freeze({
        ...runtime,
        authoritativePaperRuntimeFactory: AUTHORITATIVE_PAPER_RUNTIME_FACTORY_CONTRACT,
        stageMeasurements,
        firstZeroStage: firstZero.stage,
        firstZeroReason: firstZero.reason,
        scannerCandidateCount: stageCount(stageMeasurements, "Scanner Candidate"),
        canonicalPaperCandidateCount: stageCount(stageMeasurements, "Identity"),
        entryCount: null,
        settlementCount: null,
        blockedCardCount,
        blockedCardBlockers: freeze([...new Set(blockedCardBlockers)].filter(nonEmpty)),
      });
    } catch (error) {
      // 원인 확정용 계측: 바깥 catch가 예외를 삼켜 "실패"만 남기던 문제를 막기 위해
      // 실제 예외 이름·메시지·스택을 stderr로 남긴다(동작/권한 변화 없음).
      try {
        console.error("[authoritative-runtime] uncaught", JSON.stringify({
          market,
          name: error?.name ?? null,
          code: error?.code ?? null,
          message: error instanceof Error ? error.message : String(error),
          stack: error instanceof Error ? String(error.stack ?? "").slice(0, 2000) : null,
          scanBatchCalls,
          scannerCandidateCount,
          producerReadyCount,
          blockedCardCount,
        }));
      } catch {}
      const tagged = error?.code === "AUTHORITATIVE_ADMISSION_EVIDENCE_BLOCKED"
        || (blockedCardCount > 0 && producerReadyCount === 0);
      const admissionBlockers = tagged
        ? (error?.code === "AUTHORITATIVE_ADMISSION_EVIDENCE_BLOCKED"
          ? error.authoritativeAdmissionBlockers
          : [...new Set(blockedCardBlockers)].filter(nonEmpty))
        : ["AUTHORITATIVE_PAPER_RUNTIME_FAILED"];
      const measuredAtMs = safeMeasurementTime(now);
      const stageMeasurements = runtimeStageMeasurements({
        completed: false,
        scanBatchCalls,
        scannerCandidateCount,
        producerReadyCount,
        blocker: admissionBlockers[0] ?? "AUTHORITATIVE_PAPER_RUNTIME_FAILED",
        measuredAtMs,
      });
      return blockedRuntime(
        market,
        tagged ? "AUTHORITATIVE_ADMISSION_EVIDENCE_BLOCKED" : "AUTHORITATIVE_PAPER_RUNTIME_FAILED",
        admissionBlockers,
        null,
        stageMeasurements,
      );
    }
  };
}

export function createAuthoritativePaperForwardEvidenceProvider({
  paperRuntimeForMarket,
  env = process.env,
  providerFactory = createCanonicalPaperForwardEvidenceProvider,
  ...providerOptions
} = {}) {
  if (typeof paperRuntimeForMarket !== "function") {
    throw new TypeError("authoritative paperRuntimeForMarket is required");
  }
  if (!truthy(env?.RESEARCH_PRODUCTION)) {
    throw new Error("AUTHORITATIVE_PAPER_RUNTIME_RESEARCH_PRODUCTION_REQUIRED");
  }
  if (typeof providerFactory !== "function") throw new TypeError("canonical Paper provider factory is required");
  return providerFactory({
    ...providerOptions,
    env,
    paperRuntimeForMarket,
  });
}

export function createAuthoritativePaperForwardDependencies({
  runtimeOptions,
  providerOptions = {},
  runtimeFactory = createAuthoritativePaperRuntimeForMarket,
  evidenceProviderFactory = createAuthoritativePaperForwardEvidenceProvider,
} = {}) {
  if (!isRecord(runtimeOptions)) throw new TypeError("authoritative Paper runtimeOptions are required");
  if (!isRecord(providerOptions)) throw new TypeError("authoritative Paper providerOptions must be an object");
  if (typeof runtimeFactory !== "function" || typeof evidenceProviderFactory !== "function") {
    throw new TypeError("authoritative Paper factories are required");
  }
  const paperRuntimeForMarket = runtimeFactory(runtimeOptions);
  const publicEvidenceProvider = evidenceProviderFactory({
    ...providerOptions,
    paperRuntimeForMarket,
  });
  return freeze({
    paperRuntimeForMarket,
    publicEvidenceProvider,
    contract: AUTHORITATIVE_PAPER_RUNTIME_FACTORY_CONTRACT,
  });
}

export function createAuthoritativePaperForwardDependenciesFromSourceWiring({
  sourceWiring = {},
  runtimeOptions = {},
  providerOptions = {},
  runtimeFactory = createAuthoritativePaperRuntimeFromSourceWiring,
  evidenceProviderFactory = createAuthoritativePaperForwardEvidenceProvider,
} = {}) {
  if (!isRecord(sourceWiring)) throw new TypeError("authoritative Paper sourceWiring must be an object");
  if (!isRecord(runtimeOptions)) throw new TypeError("authoritative Paper runtimeOptions must be an object");
  if (!isRecord(providerOptions)) throw new TypeError("authoritative Paper providerOptions must be an object");
  if (typeof runtimeFactory !== "function" || typeof evidenceProviderFactory !== "function") {
    throw new TypeError("authoritative Paper source-wiring factories are required");
  }
  const sourceWiringAudit = auditAuthoritativePaperSourceWiring(sourceWiring);
  const paperRuntimeForMarket = runtimeFactory({ sourceWiring, ...runtimeOptions });
  const publicEvidenceProvider = evidenceProviderFactory({
    ...providerOptions,
    paperRuntimeForMarket,
  });
  return freeze({
    paperRuntimeForMarket,
    publicEvidenceProvider,
    sourceWiringAudit,
    contract: AUTHORITATIVE_PAPER_RUNTIME_FACTORY_CONTRACT,
  });
}
