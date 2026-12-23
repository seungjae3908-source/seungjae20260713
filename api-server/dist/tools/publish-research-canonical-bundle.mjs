#!/usr/bin/env node

import { createRequire as __createRequire } from 'node:module';
const require = __createRequire(import.meta.url);


// scripts/publish-research-canonical-bundle.ts
import { resolve as resolve3 } from "node:path";

// src/services/research-canonical-bundle-offline-publisher.service.ts
import { createHash as createHash17, randomUUID as randomUUID2 } from "node:crypto";
import { constants } from "node:fs";
import { lstat as lstat2, link as link2, mkdir as mkdir3, open as open3, readFile as readFile3, realpath as realpath2, unlink as unlink2 } from "node:fs/promises";
import { basename, isAbsolute as isAbsolute3, join as join2, relative, resolve as resolve2, sep } from "node:path";

// src/services/research-bundle-file-store.service.ts
import { lstat, realpath, mkdir as mkdir2, open as open2, readFile as readFile2, link, unlink } from "node:fs/promises";
import { isAbsolute as isAbsolute2, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";

// ../market-prediction-lab/src/research-cache-provenance.js
import { createHash } from "node:crypto";
var RESEARCH_DATASET_IDENTITY_SCHEMA_VERSION = "ResearchDatasetIdentityV1";
var CACHE_REUSE_STATUS = Object.freeze({
  EXACT_IDENTITY_MATCH: "EXACT_IDENTITY_MATCH",
  MISSING_EVIDENCE: "MISSING_EVIDENCE",
  IDENTITY_MISMATCH: "IDENTITY_MISMATCH"
});
var SHA40 = /^[0-9a-f]{40}$/u;
var SHA256 = /^[0-9a-f]{64}$/u;
function canonical(value, stack = /* @__PURE__ */ new Set()) {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("canonical values must contain only finite numbers");
    return Object.is(value, -0) ? 0 : value;
  }
  if (typeof value === "undefined" || typeof value === "function" || typeof value === "symbol" || typeof value === "bigint") {
    throw new TypeError(`unsupported canonical value: ${typeof value}`);
  }
  if (stack.has(value)) throw new TypeError("canonical values must not be circular");
  const nextStack = new Set(stack);
  nextStack.add(value);
  if (Array.isArray(value)) return value.map((item) => canonical(item, nextStack));
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) throw new TypeError("canonical values must contain only plain objects and arrays");
  return Object.fromEntries(Object.keys(value).sort().map((key2) => [key2, canonical(value[key2], nextStack)]));
}
function canonicalJson(value) {
  return JSON.stringify(canonical(value));
}
function deepFreeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const item of Object.values(value)) deepFreeze(item);
  return Object.freeze(value);
}
function sha256Canonical(value) {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}
function nonEmptyString(value, label) {
  if (typeof value !== "string" || value.trim().length === 0) throw new TypeError(`${label} is required`);
  return value.trim();
}
function exactSha(value, label) {
  const normalized = nonEmptyString(value, label).toLowerCase();
  if (!SHA40.test(normalized)) throw new TypeError(`${label} must be a 40-character commit SHA`);
  return normalized;
}
function exactDigest(value, label) {
  const normalized = nonEmptyString(value, label).toLowerCase();
  if (!SHA256.test(normalized)) throw new TypeError(`${label} must be a SHA-256 digest`);
  return normalized;
}
function positiveTimestamp(value, label) {
  if (!Number.isSafeInteger(value) || value <= 0) throw new TypeError(`${label} must be a positive integer timestamp`);
  return value;
}
function positiveCount(value, label) {
  if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(`${label} must be a positive integer`);
  return value;
}
function optionalCount(value, label) {
  if (value == null) return null;
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`${label} must be a non-negative integer when present`);
  return value;
}
function plainRecord(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length === 0) {
    throw new TypeError(`${label} is required`);
  }
  return canonical(value);
}
function isoTimestamp(value, label) {
  const input = nonEmptyString(value, label);
  const timestamp = Date.parse(input);
  if (!Number.isFinite(timestamp)) throw new TypeError(`${label} must be an ISO timestamp`);
  return new Date(timestamp).toISOString();
}
function buildResearchDatasetIdentity(input = {}) {
  const rows2 = input.rows ?? input.candles ?? null;
  if (rows2 != null && (!Array.isArray(rows2) || rows2.length === 0)) throw new TypeError("rows must be a non-empty array when present");
  const requestedStart = positiveTimestamp(input.requestedStart ?? input.requestedStartTime, "requestedStart");
  const requestedEnd = positiveTimestamp(input.requestedEnd ?? input.requestedEndTime, "requestedEnd");
  const actualStart = positiveTimestamp(input.actualStart ?? input.actualStartTime, "actualStart");
  const actualEnd = positiveTimestamp(input.actualEnd ?? input.actualEndTime, "actualEnd");
  if (requestedEnd <= requestedStart) throw new RangeError("requestedEnd must be greater than requestedStart");
  if (actualEnd < actualStart) throw new RangeError("actualEnd must be greater than or equal to actualStart");
  const suppliedRowCount = input.rowCount ?? input.candleCount ?? rows2?.length;
  const rowCount = positiveCount(suppliedRowCount, "rowCount");
  if (rows2 && rows2.length !== rowCount) throw new Error("rowCount must exactly match rows.length");
  if (input.candleCount != null && input.candleCount !== rowCount) throw new Error("candleCount must exactly match rowCount");
  const computedDatasetDigest = rows2 ? sha256Canonical(rows2) : null;
  const suppliedDatasetDigest = input.datasetDigest ?? input.dataDigest ?? computedDatasetDigest;
  const datasetDigest = exactDigest(suppliedDatasetDigest, "datasetDigest");
  if (computedDatasetDigest && computedDatasetDigest !== datasetDigest) throw new Error("datasetDigest does not match canonical rows");
  const market = nonEmptyString(input.market, "market").toUpperCase();
  const corporateActionMode = input.corporateActionMode == null ? market.endsWith("STOCK") ? null : "not_applicable" : nonEmptyString(input.corporateActionMode, "corporateActionMode");
  if (corporateActionMode == null) throw new TypeError("corporateActionMode is required for stock datasets");
  const missingIntervalCount = optionalCount(input.missingIntervalCount, "missingIntervalCount");
  const duplicateRowCount = optionalCount(input.duplicateRowCount, "duplicateRowCount");
  const dataQualityStatus = input.dataQualityStatus == null ? "MISSING_EVIDENCE" : nonEmptyString(input.dataQualityStatus, "dataQualityStatus");
  const core = {
    schemaVersion: RESEARCH_DATASET_IDENTITY_SCHEMA_VERSION,
    market,
    symbol: nonEmptyString(input.symbol, "symbol").toUpperCase(),
    timeframe: nonEmptyString(input.timeframe, "timeframe"),
    provider: nonEmptyString(input.provider, "provider"),
    providerVersion: nonEmptyString(input.providerVersion, "providerVersion"),
    sourceType: nonEmptyString(input.sourceType, "sourceType"),
    requestedStart,
    requestedEnd,
    actualStart,
    actualEnd,
    candleCount: input.candleCount == null ? null : rowCount,
    rowCount,
    adjustmentMode: nonEmptyString(input.adjustmentMode, "adjustmentMode"),
    corporateActionMode,
    timezone: nonEmptyString(input.timezone, "timezone"),
    splitContract: plainRecord(input.splitContract, "splitContract"),
    sourceDigest: input.sourceDigest == null && input.providerManifestDigest == null ? null : exactDigest(input.sourceDigest ?? input.providerManifestDigest, "sourceDigest"),
    datasetDigest,
    researchCodeSha: exactSha(input.researchCodeSha, "researchCodeSha"),
    loaderVersion: nonEmptyString(input.loaderVersion, "loaderVersion"),
    missingIntervalCount,
    duplicateRowCount,
    dataQualityStatus
  };
  const datasetIdentityId = sha256Canonical(core);
  return deepFreeze({
    ...core,
    datasetIdentityId,
    generatedAt: isoTimestamp(input.generatedAt, "generatedAt")
  });
}
var REFERENCE_EVIDENCE_STATUS = Object.freeze({
  EXACT_IDENTITY_MATCH: CACHE_REUSE_STATUS.EXACT_IDENTITY_MATCH,
  MISSING_EVIDENCE: CACHE_REUSE_STATUS.MISSING_EVIDENCE,
  IDENTITY_MISMATCH: CACHE_REUSE_STATUS.IDENTITY_MISMATCH,
  REFERENCE_EXPIRED: "REFERENCE_EXPIRED"
});

// ../market-prediction-lab/src/autonomous-strategy-formula-generator-v1.js
import { createHash as createHash5 } from "node:crypto";
import { performance } from "node:perf_hooks";

// ../packages/strategy-hypothesis/src/contract.js
import { createHash as createHash3 } from "node:crypto";

// ../packages/external-research/src/canonical-json.js
import { createHash as createHash2 } from "node:crypto";
function deepFreeze2(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const entry of Object.values(value)) deepFreeze2(entry);
  }
  return value;
}

// ../packages/external-research/src/policies.js
var PROVIDER_POLICIES = deepFreeze2({
  CROSSREF: {
    apiDocumentation: "https://www.crossref.org/documentation/retrieve-metadata/rest-api/",
    accessDocumentation: "https://www.crossref.org/documentation/retrieve-metadata/rest-api/access-and-authentication/",
    integrityDocumentation: "https://www.crossref.org/documentation/retrieve-metadata/retraction-watch/",
    licenseDocumentation: "https://www.crossref.org/documentation/retrieve-metadata/",
    accessMode: "PUBLIC_ANONYMOUS",
    credentialsAllowed: false,
    requestPolicy: {
      obeyRateLimitHeaders: true,
      backoffOn429: true,
      singleRecordPublicRpsCap: 5,
      listPublicRpsCap: 1
    }
  },
  SEMANTIC_SCHOLAR: {
    apiDocumentation: "https://api.semanticscholar.org/api-docs/",
    accessDocumentation: "https://www.semanticscholar.org/product/api",
    licenseDocumentation: "https://www.semanticscholar.org/product/api/license",
    accessMode: "PUBLIC_ANONYMOUS",
    credentialsAllowed: false,
    attributionRequired: true,
    requestPolicy: {
      sharedAnonymousPoolRps: 1e3,
      additionalThrottlingPossible: true,
      backoffOn429: true
    }
  },
  ARXIV: {
    apiDocumentation: "https://info.arxiv.org/help/api/user-manual.html",
    accessDocumentation: "https://info.arxiv.org/help/api/tou.html",
    licenseDocumentation: "https://info.arxiv.org/help/license/index.html",
    accessMode: "PUBLIC_ANONYMOUS",
    credentialsAllowed: false,
    requestPolicy: {
      minimumIntervalMs: 3e3,
      maximumConcurrency: 1,
      cacheSameQueryForDay: true
    }
  }
});

// ../packages/external-research/src/contract.js
var RESEARCH_PAPER_SOURCES = Object.freeze(["CROSSREF", "SEMANTIC_SCHOLAR", "ARXIV"]);
var TOP_LEVEL_KEYS = Object.freeze([
  "schemaVersion",
  "paperId",
  "title",
  "authors",
  "publishedAt",
  "source",
  "DOI",
  "arXivId",
  "canonicalUrl",
  "version",
  "correctionState",
  "retractionState",
  "license",
  "retrievedAt",
  "metadataHash",
  "provenance"
]);
var FIELD_SOURCE_KEYS = Object.freeze([
  "title",
  "authors",
  "publishedAt",
  "DOI",
  "arXivId",
  "canonicalUrl",
  "version",
  "correctionState",
  "retractionState",
  "license"
]);

// ../packages/strategy-hypothesis/src/contract.js
var HYPOTHESIS_VERDICTS = Object.freeze([
  "APPROVE_FOR_RESEARCH",
  "REJECT",
  "MISSING_EVIDENCE",
  "CONFLICTED"
]);
var ASSET_CLASSES = Object.freeze([
  "EQUITY",
  "CRYPTO_SPOT",
  "CRYPTO_FUTURES",
  "FUTURES",
  "FX",
  "FIXED_INCOME",
  "COMMODITY",
  "OTHER"
]);
var DIRECTIONALITIES = Object.freeze(["POSITIVE", "NEGATIVE", "NON_DIRECTIONAL"]);
var EVIDENCE_STRENGTHS = Object.freeze(["INSUFFICIENT", "LIMITED", "MODERATE", "STRONG"]);
var VERDICTS = new Set(HYPOTHESIS_VERDICTS);
var HYPOTHESIS_KEYS = Object.freeze([
  "schemaVersion",
  "hypothesisId",
  "hypothesisVersion",
  "title",
  "statement",
  "marketScope",
  "assetClass",
  "timeframeScope",
  "directionality",
  "rationale",
  "supportingPaperIds",
  "contradictoryPaperIds",
  "evidenceStrength",
  "expectedEffect",
  "falsificationCriteria",
  "requiredData",
  "knownLimitations",
  "familyFingerprint",
  "configHash",
  "createdAt",
  "provenance"
]);
var HYPOTHESIS_CORE_KEYS = Object.freeze([
  "title",
  "statement",
  "marketScope",
  "assetClass",
  "timeframeScope",
  "directionality",
  "rationale",
  "supportingPaperIds",
  "contradictoryPaperIds",
  "evidenceStrength",
  "expectedEffect",
  "falsificationCriteria",
  "requiredData",
  "knownLimitations",
  "createdAt",
  "generator",
  "evidencePolicy"
]);
var DECISION_KEYS = Object.freeze([
  "schemaVersion",
  "decisionId",
  "hypothesisId",
  "hypothesisVersion",
  "hypothesisConfigHash",
  "verdict",
  "rationale",
  "decidedAt",
  "committee",
  "evidenceAssessment",
  "executableStrategyCreated",
  "tradingAuthority",
  "decisionHash"
]);

// ../market-prediction-lab/src/research-trial-registry.js
import { createHash as createHash4 } from "node:crypto";
var FORWARD_ONLY_STAGES = Object.freeze(/* @__PURE__ */ new Set(["final_holdout", "shadow", "paper"]));
var ALLOWED_STAGES = Object.freeze(/* @__PURE__ */ new Set([
  "development",
  "validation",
  "oos",
  "walk_forward",
  "final_holdout",
  "shadow",
  "paper"
]));

// ../market-prediction-lab/src/autonomous-strategy-formula-generator-v1.js
var STRATEGY_GENERATION_KINDS = Object.freeze([
  "EXACT_PUBLISHED_STRATEGY",
  "JUSTIFIED_PUBLISHED_VARIANT",
  "SUPPORTED_FAMILY_COMBINATION",
  "MARKET_SPECIFIC_ADAPTATION",
  "AI_PROPOSED_RESEARCH_HYPOTHESIS"
]);
var STRATEGY_NOVELTY_STATES = Object.freeze([
  "NEW_RESEARCH_HYPOTHESIS",
  "KNOWN_VARIANT",
  "DUPLICATE_TRIAL",
  "PREVIOUSLY_REJECTED",
  "EXISTING_ACTIVE_CANDIDATE"
]);
var DUAL_AI_REVIEW_STATES = Object.freeze([
  "AI_REVIEW_AGREE",
  "AI_REVIEW_CONFLICT",
  "AI_REVIEW_BOTH_REJECT",
  "AI_REVIEW_INCOMPLETE"
]);
var GENERATION_SET = new Set(STRATEGY_GENERATION_KINDS);
var DIRECTIONS = Object.freeze({
  KR_STOCK: /* @__PURE__ */ new Set(["BUY"]),
  US_STOCK: /* @__PURE__ */ new Set(["BUY"]),
  CRYPTO_SPOT: /* @__PURE__ */ new Set(["BUY"]),
  CRYPTO_FUTURES: /* @__PURE__ */ new Set(["LONG", "SHORT"])
});
var BASE_FEATURES = Object.freeze([
  "RETURNS",
  "MOMENTUM",
  "TREND",
  "VWAP",
  "RVOL",
  "ATR",
  "VOLATILITY",
  "BREAKOUT",
  "MEAN_REVERSION",
  "RELATIVE_STRENGTH",
  "LIQUIDITY",
  "REGIME",
  "EVENT_EVIDENCE",
  "BENCHMARK_RETURNS"
]);
var MARKET_FEATURE_ALLOWLIST = Object.freeze({
  KR_STOCK: Object.freeze([...BASE_FEATURES, "CORPORATE_ACTIONS", "SESSION"]),
  US_STOCK: Object.freeze([...BASE_FEATURES, "CORPORATE_ACTIONS", "SESSION"]),
  CRYPTO_SPOT: Object.freeze([...BASE_FEATURES]),
  CRYPTO_FUTURES: Object.freeze([...BASE_FEATURES, "FUNDING", "OPEN_INTEREST", "BASIS"])
});
var REVIEW_SLOTS = Object.freeze([
  Object.freeze({ slot: "AI1_RESEARCHER_PROPOSER", providerPosition: 0, role: "EVIDENCE_REVIEWER" }),
  Object.freeze({ slot: "AI2_ADVERSARIAL_REVIEWER", providerPosition: 1, role: "ADVERSARIAL_REVIEWER" }),
  Object.freeze({ slot: "AI2_ALTERNATIVE_PROPOSER", providerPosition: 1, role: "EVIDENCE_REVIEWER" }),
  Object.freeze({ slot: "AI1_ADVERSARIAL_REVIEWER", providerPosition: 0, role: "ADVERSARIAL_REVIEWER" })
]);
var SAFE_STRATEGY_DSL_SCHEMA_VERSION = 1;
var FORMULA_CANDIDATE_SCHEMA_VERSION = 1;
var SAFE_STRATEGY_INDICATORS = Object.freeze([
  "SMA",
  "EMA",
  "RSI",
  "MACD",
  "ATR",
  "BOLLINGER",
  "VWAP",
  "VOLUME",
  "RVOL",
  "ROC",
  "MOMENTUM",
  "ADX",
  "VOLATILITY",
  "BREAKOUT",
  "REGIME"
]);
var SAFE_STRATEGY_OPERATORS = Object.freeze([
  "GT",
  "GTE",
  "LT",
  "LTE",
  "BETWEEN",
  "CROSSOVER",
  "CROSSUNDER",
  "RISING",
  "FALLING",
  "PERCENTILE"
]);
var SAFE_STRATEGY_ENTRY_ACTIONS = Object.freeze(["LONG", "SHORT", "NO_TRADE"]);
var SAFE_STRATEGY_EXIT_TYPES = Object.freeze([
  "FIXED_STOP",
  "ATR_STOP",
  "TARGET",
  "TRAILING_STOP",
  "TIME_EXIT",
  "INVALIDATION_EXIT"
]);
var SAFE_STRATEGY_HARD_LIMITS = Object.freeze({
  maxAstDepth: 8,
  maxIndicatorCount: 16,
  maxRuleCount: 32,
  maxAstNodes: 128
});
var CANDIDATE_GENERATOR_HARD_CAPS = Object.freeze({
  maxCandidatesPerHypothesis: 32,
  maxCandidatesPerRun: 128,
  maxGenerations: 8,
  maxParameterCombinations: 1e4,
  maxAstNodes: SAFE_STRATEGY_HARD_LIMITS.maxAstNodes,
  maxRuntimeMs: 6e4,
  maxCpuMs: 6e4,
  maxMemoryBytes: 256 * 1024 * 1024
});
var PARAMETER_DOMAIN_POLICY_V1 = Object.freeze({
  PERIOD: Object.freeze({ valueType: "INTEGER", hardMin: 2, hardMax: 500 }),
  RSI_LEVEL: Object.freeze({ valueType: "NUMBER", hardMin: 0, hardMax: 100 }),
  PERCENTILE_LEVEL: Object.freeze({ valueType: "NUMBER", hardMin: 0, hardMax: 100 }),
  POSITIVE_MULTIPLIER: Object.freeze({ valueType: "NUMBER", hardMin: 0.01, hardMax: 20 }),
  PRICE_FRACTION: Object.freeze({ valueType: "NUMBER", hardMin: 1e-4, hardMax: 1 }),
  BAR_COUNT: Object.freeze({ valueType: "INTEGER", hardMin: 1, hardMax: 1e4 }),
  NON_NEGATIVE_VALUE: Object.freeze({ valueType: "NUMBER", hardMin: 0, hardMax: 1e6 }),
  SIGNED_VALUE: Object.freeze({ valueType: "NUMBER", hardMin: -1e6, hardMax: 1e6 })
});
var P1_MARKETS = /* @__PURE__ */ new Set(["KR_STOCK", "US_STOCK", "CRYPTO_SPOT", "CRYPTO_FUTURES"]);
var P1_TIMEFRAMES = /* @__PURE__ */ new Set(["1m", "3m", "5m", "15m", "30m", "1h", "4h", "1d", "1wk", "1mo"]);
var P1_DIRECTIONS = Object.freeze({
  KR_STOCK: /* @__PURE__ */ new Set(["LONG", "NO_TRADE"]),
  US_STOCK: /* @__PURE__ */ new Set(["LONG", "NO_TRADE"]),
  CRYPTO_SPOT: /* @__PURE__ */ new Set(["LONG", "NO_TRADE"]),
  CRYPTO_FUTURES: /* @__PURE__ */ new Set(["LONG", "SHORT", "NO_TRADE"])
});
var P1_DIRECTIONALITY = Object.freeze({
  POSITIVE: /* @__PURE__ */ new Set(["LONG", "NO_TRADE"]),
  NEGATIVE: /* @__PURE__ */ new Set(["SHORT", "NO_TRADE"]),
  NON_DIRECTIONAL: /* @__PURE__ */ new Set(["LONG", "SHORT", "NO_TRADE"])
});
var P1_ASSET_MARKETS = Object.freeze({
  EQUITY: /* @__PURE__ */ new Set(["KR_STOCK", "US_STOCK"]),
  CRYPTO_SPOT: /* @__PURE__ */ new Set(["CRYPTO_SPOT"]),
  CRYPTO_FUTURES: /* @__PURE__ */ new Set(["CRYPTO_FUTURES"]),
  FUTURES: /* @__PURE__ */ new Set(["CRYPTO_FUTURES"])
});
var P1_INDICATOR_PARAMETERS = Object.freeze({
  SMA: Object.freeze({ period: ["PERIOD"] }),
  EMA: Object.freeze({ period: ["PERIOD"] }),
  RSI: Object.freeze({ period: ["PERIOD"] }),
  MACD: Object.freeze({ fastPeriod: ["PERIOD"], slowPeriod: ["PERIOD"], signalPeriod: ["PERIOD"] }),
  ATR: Object.freeze({ period: ["PERIOD"] }),
  BOLLINGER: Object.freeze({ period: ["PERIOD"], standardDeviations: ["POSITIVE_MULTIPLIER"] }),
  VWAP: Object.freeze({ period: ["PERIOD"] }),
  VOLUME: Object.freeze({}),
  RVOL: Object.freeze({ period: ["PERIOD"] }),
  ROC: Object.freeze({ period: ["PERIOD"] }),
  MOMENTUM: Object.freeze({ period: ["PERIOD"] }),
  ADX: Object.freeze({ period: ["PERIOD"] }),
  VOLATILITY: Object.freeze({ period: ["PERIOD"] }),
  BREAKOUT: Object.freeze({ period: ["PERIOD"] }),
  REGIME: Object.freeze({ period: ["PERIOD"] })
});
var P1_INDICATOR_INPUT = Object.freeze({
  SMA: Object.freeze({ input: "close", fields: ["close"] }),
  EMA: Object.freeze({ input: "close", fields: ["close"] }),
  RSI: Object.freeze({ input: "close", fields: ["close"] }),
  MACD: Object.freeze({ input: "close", fields: ["close"] }),
  ATR: Object.freeze({ input: "ohlc", fields: ["close", "high", "low"] }),
  BOLLINGER: Object.freeze({ input: "close", fields: ["close"] }),
  VWAP: Object.freeze({ input: "typical_price", fields: ["close", "high", "low", "volume"] }),
  VOLUME: Object.freeze({ input: "volume", fields: ["volume"] }),
  RVOL: Object.freeze({ input: "volume", fields: ["volume"] }),
  ROC: Object.freeze({ input: "close", fields: ["close"] }),
  MOMENTUM: Object.freeze({ input: "close", fields: ["close"] }),
  ADX: Object.freeze({ input: "ohlc", fields: ["close", "high", "low"] }),
  VOLATILITY: Object.freeze({ input: "close", fields: ["close"] }),
  BREAKOUT: Object.freeze({ input: "close", fields: ["close"] }),
  REGIME: Object.freeze({ input: "regime", fields: ["regime"] })
});
var P1_OPERATOR_ARITY = Object.freeze({
  GT: 2,
  GTE: 2,
  LT: 2,
  LTE: 2,
  BETWEEN: 3,
  CROSSOVER: 2,
  CROSSUNDER: 2,
  RISING: 2,
  FALLING: 2,
  PERCENTILE: 2
});
var P1_BOOLEAN_OPERATORS = /* @__PURE__ */ new Set(["GT", "GTE", "LT", "LTE", "BETWEEN", "CROSSOVER", "CROSSUNDER", "RISING", "FALLING"]);
var P1_HASH = /^[0-9a-f]{64}$/u;
var P1_IDENTIFIER = /^[A-Za-z][A-Za-z0-9_.:-]{0,95}$/u;
function p1Fail(code, detail = "") {
  throw new Error(detail ? `${code}:${detail}` : code);
}
function p1Plain(value, code) {
  if (value == null || typeof value !== "object" || Array.isArray(value)) p1Fail(code);
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) p1Fail(code);
  return value;
}
function p1Exact(value, keys, code) {
  p1Plain(value, code);
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (actual.length !== expected.length || actual.some((key2, index) => key2 !== expected[index])) p1Fail(code);
}
function p1Text(value, code, { upper = false, lower = false } = {}) {
  if (typeof value !== "string" || !value.trim()) p1Fail(code);
  let normalized = value.trim().normalize("NFC");
  if (upper) normalized = normalized.toUpperCase();
  if (lower) normalized = normalized.toLowerCase();
  return normalized;
}
function p1Identifier(value, code) {
  const normalized = p1Text(value, code);
  if (!P1_IDENTIFIER.test(normalized)) p1Fail(code);
  return normalized;
}
function p1Canonical(value, stack = /* @__PURE__ */ new Set()) {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) p1Fail("CANONICAL_JSON_NON_FINITE_NUMBER");
    return Object.is(value, -0) ? 0 : value;
  }
  if (typeof value !== "object") p1Fail("CANONICAL_JSON_UNSUPPORTED_VALUE");
  if (stack.has(value)) p1Fail("CANONICAL_JSON_CYCLE");
  stack.add(value);
  let result;
  if (Array.isArray(value)) {
    result = value.map((entry) => p1Canonical(entry, stack));
  } else {
    p1Plain(value, "CANONICAL_JSON_NON_PLAIN_OBJECT");
    result = {};
    for (const key2 of Object.keys(value).sort()) {
      if (value[key2] === void 0) p1Fail("CANONICAL_JSON_UNDEFINED_VALUE");
      result[key2] = p1Canonical(value[key2], stack);
    }
  }
  stack.delete(value);
  return result;
}
function canonicalSerializeStrategyFormulaV1(value) {
  return JSON.stringify(p1Canonical(value));
}
function p1Hash(value) {
  return createHash5("sha256").update(canonicalSerializeStrategyFormulaV1(value), "utf8").digest("hex");
}
function p1Freeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) p1Freeze(child);
  }
  return value;
}
function p1Safety() {
  return p1Freeze({
    boundedDslOnly: true,
    arbitraryExecutableCodeAllowed: false,
    networkAccessAllowed: false,
    fileAccessAllowed: false,
    processAccessAllowed: false,
    systemCommandAllowed: false,
    finalHoldoutParameterAccessAllowed: false,
    shadowHindsightTuningAllowed: false,
    profitabilityClaimAllowed: false,
    championPromotionAllowed: false,
    liveTrading: false,
    autoTrading: false,
    realOrderEnabled: false,
    privateTradingApiAllowed: false,
    executionAuthority: "NONE"
  });
}
function p1PositiveInteger(value, code, max) {
  if (!Number.isSafeInteger(value) || value < 1 || value > max) p1Fail(code);
  return value;
}
function normalizeCandidateGenerationBudgetV1(raw) {
  p1Exact(raw, Object.keys(CANDIDATE_GENERATOR_HARD_CAPS), "CANDIDATE_BUDGET_SHAPE_INVALID");
  const result = {};
  for (const [key2, cap] of Object.entries(CANDIDATE_GENERATOR_HARD_CAPS)) {
    result[key2] = p1PositiveInteger(raw[key2], `CANDIDATE_BUDGET_${key2.toUpperCase()}_INVALID`, cap);
  }
  if (result.maxCandidatesPerHypothesis > result.maxCandidatesPerRun) p1Fail("CANDIDATE_BUDGET_HYPOTHESIS_EXCEEDS_RUN");
  if (result.maxCpuMs > result.maxRuntimeMs) p1Fail("CANDIDATE_CPU_BUDGET_EXCEEDS_RUNTIME");
  return p1Freeze(result);
}
function p1NormalizeLimits(raw) {
  p1Exact(raw, Object.keys(SAFE_STRATEGY_HARD_LIMITS), "STRATEGY_DSL_LIMITS_SHAPE_INVALID");
  return p1Freeze(Object.fromEntries(Object.entries(SAFE_STRATEGY_HARD_LIMITS).map(([key2, cap]) => [
    key2,
    p1PositiveInteger(raw[key2], `STRATEGY_DSL_${key2.toUpperCase()}_INVALID`, cap)
  ])));
}
function p1NormalizeParameterSpace(raw) {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 32) p1Fail("PARAMETER_SPACE_INVALID");
  const rows2 = raw.map((parameter) => {
    p1Exact(parameter, ["name", "domain", "valueType", "min", "max", "step"], "PARAMETER_SHAPE_INVALID");
    const name = p1Identifier(parameter.name, "PARAMETER_NAME_INVALID");
    const domain = p1Text(parameter.domain, "PARAMETER_DOMAIN_INVALID", { upper: true });
    const policy = PARAMETER_DOMAIN_POLICY_V1[domain];
    if (!policy) p1Fail("PARAMETER_DOMAIN_INVALID", domain);
    const valueType = p1Text(parameter.valueType, "PARAMETER_VALUE_TYPE_INVALID", { upper: true });
    if (valueType !== policy.valueType) p1Fail("PARAMETER_VALUE_TYPE_DOMAIN_MISMATCH", name);
    for (const [field, value] of [["min", parameter.min], ["max", parameter.max], ["step", parameter.step]]) {
      if (typeof value !== "number" || !Number.isFinite(value) || Object.is(value, -0)) p1Fail("PARAMETER_NON_FINITE", `${name}.${field}`);
    }
    if (parameter.min < policy.hardMin || parameter.max > policy.hardMax || parameter.min > parameter.max || parameter.step <= 0) {
      p1Fail("PARAMETER_OUTSIDE_DOMAIN", name);
    }
    if (valueType === "INTEGER" && ![parameter.min, parameter.max, parameter.step].every(Number.isSafeInteger)) {
      p1Fail("INTEGER_PARAMETER_REQUIRES_INTEGERS", name);
    }
    const cardinality = Math.floor((parameter.max - parameter.min) / parameter.step + 1e-12) + 1;
    if (!Number.isSafeInteger(cardinality) || cardinality < 1 || cardinality > CANDIDATE_GENERATOR_HARD_CAPS.maxParameterCombinations) {
      p1Fail("PARAMETER_DOMAIN_CARDINALITY_EXCEEDED", name);
    }
    return { name, domain, valueType, min: parameter.min, max: parameter.max, step: parameter.step };
  }).sort((left, right) => left.name.localeCompare(right.name));
  if (new Set(rows2.map((row5) => row5.name)).size !== rows2.length) p1Fail("DUPLICATE_PARAMETER_NAME");
  return p1Freeze(rows2);
}
function p1ParameterMap(parameterSpace) {
  return new Map(parameterSpace.map((parameter) => [parameter.name, parameter]));
}
function p1RequireParameter(name, domains, context, code = "PARAMETER_REFERENCE_INVALID") {
  const normalized = p1Identifier(name, code);
  const parameter = context.parameters.get(normalized);
  if (!parameter || !domains.includes(parameter.domain)) p1Fail(code, normalized);
  context.usedParameters.add(normalized);
  return normalized;
}
function p1EnterNode(context, depth) {
  if (depth > context.limits.maxAstDepth) p1Fail("STRATEGY_DSL_MAX_DEPTH_EXCEEDED");
  context.astNodes += 1;
  if (context.astNodes > context.limits.maxAstNodes) p1Fail("STRATEGY_DSL_MAX_NODES_EXCEEDED");
}
function p1NormalizeIndicator(node, context, depth) {
  p1EnterNode(context, depth);
  const indicatorKeys = Object.hasOwn(node, "lag") ? ["kind", "name", "input", "parameters", "lag"] : ["kind", "name", "input", "parameters"];
  p1Exact(node, indicatorKeys, "INDICATOR_NODE_SHAPE_INVALID");
  if (Object.hasOwn(node, "lag") && node.lag !== 1) p1Fail("INDICATOR_LAG_MUST_BE_SYSTEM_FIXED");
  if (node.kind !== "INDICATOR") p1Fail("INDICATOR_NODE_KIND_INVALID");
  const name = p1Text(node.name, "INDICATOR_INVALID", { upper: true });
  if (!SAFE_STRATEGY_INDICATORS.includes(name)) p1Fail("INDICATOR_INVALID", name);
  context.indicatorCount += 1;
  if (context.indicatorCount > context.limits.maxIndicatorCount) p1Fail("STRATEGY_DSL_MAX_INDICATORS_EXCEEDED");
  const input = p1Text(node.input, "INDICATOR_INPUT_INVALID", { lower: true });
  const inputPolicy = P1_INDICATOR_INPUT[name];
  if (input !== inputPolicy.input) p1Fail("INDICATOR_INPUT_INCOMPATIBLE", `${name}:${input}`);
  for (const field of inputPolicy.fields) {
    if (!context.availableDataFields.has(field)) p1Fail("INDICATOR_DATA_FIELD_UNAVAILABLE", `${name}:${field}`);
  }
  const parameterPolicy = P1_INDICATOR_PARAMETERS[name];
  p1Exact(node.parameters, Object.keys(parameterPolicy), "INDICATOR_PARAMETERS_SHAPE_INVALID");
  const parameters = {};
  for (const [role, domains] of Object.entries(parameterPolicy)) {
    parameters[role] = p1RequireParameter(node.parameters[role], domains, context, "INDICATOR_PARAMETER_REFERENCE_INVALID");
  }
  return { node: p1Freeze({ kind: "INDICATOR", name, input, parameters: p1Freeze(parameters), lag: 1 }), type: "NUMBER" };
}
function p1NormalizeParameterNode(node, context, depth) {
  p1EnterNode(context, depth);
  p1Exact(node, ["kind", "name"], "PARAMETER_NODE_SHAPE_INVALID");
  if (node.kind !== "PARAMETER") p1Fail("PARAMETER_NODE_KIND_INVALID");
  const name = p1RequireParameter(node.name, Object.keys(PARAMETER_DOMAIN_POLICY_V1), context);
  return { node: p1Freeze({ kind: "PARAMETER", name }), type: "NUMBER" };
}
var SAFE_STRATEGY_PRICE_FIELDS = Object.freeze(["open", "high", "low", "close"]);
function p1NormalizePriceNode(node, context, depth) {
  p1EnterNode(context, depth);
  const keys = Object.hasOwn(node, "lag") ? ["kind", "field", "lag"] : ["kind", "field"];
  p1Exact(node, keys, "PRICE_NODE_SHAPE_INVALID");
  if (Object.hasOwn(node, "lag") && node.lag !== 1) p1Fail("PRICE_LAG_MUST_BE_SYSTEM_FIXED");
  const field = p1Text(node.field, "PRICE_FIELD_INVALID", { lower: true });
  if (!SAFE_STRATEGY_PRICE_FIELDS.includes(field)) p1Fail("PRICE_FIELD_INVALID", field);
  if (!context.availableDataFields.has(field)) p1Fail("PRICE_DATA_FIELD_UNAVAILABLE", field);
  return { node: p1Freeze({ kind: "PRICE", field, lag: 1 }), type: "NUMBER" };
}
function p1NormalizeOperand(node, context, depth) {
  p1Plain(node, "STRATEGY_DSL_NODE_INVALID");
  if (node.kind === "INDICATOR") return p1NormalizeIndicator(node, context, depth);
  if (node.kind === "PRICE") return p1NormalizePriceNode(node, context, depth);
  if (node.kind === "PARAMETER") return p1NormalizeParameterNode(node, context, depth);
  if (node.kind === "OPERATOR") return p1NormalizeOperator(node, context, depth);
  p1Fail("STRATEGY_DSL_NODE_KIND_FORBIDDEN", String(node.kind));
}
function p1NormalizeOperator(node, context, depth) {
  p1EnterNode(context, depth);
  p1Exact(node, ["kind", "operator", "operands"], "OPERATOR_NODE_SHAPE_INVALID");
  if (node.kind !== "OPERATOR") p1Fail("OPERATOR_NODE_KIND_INVALID");
  const operator = p1Text(node.operator, "STRATEGY_DSL_OPERATOR_INVALID", { upper: true });
  if (!SAFE_STRATEGY_OPERATORS.includes(operator)) p1Fail("STRATEGY_DSL_OPERATOR_INVALID", operator);
  if (!Array.isArray(node.operands) || node.operands.length !== P1_OPERATOR_ARITY[operator]) p1Fail("STRATEGY_DSL_OPERATOR_ARITY_INVALID", operator);
  const operands = node.operands.map((operand) => p1NormalizeOperand(operand, context, depth + 1));
  if (operands.some((operand) => operand.type !== "NUMBER")) p1Fail("STRATEGY_DSL_NUMERIC_OPERAND_REQUIRED", operator);
  if (operator === "PERCENTILE") {
    const percentile = operands[1].node;
    if (percentile.kind !== "PARAMETER" || context.parameters.get(percentile.name)?.domain !== "PERCENTILE_LEVEL") {
      p1Fail("PERCENTILE_PARAMETER_REQUIRED");
    }
  }
  if (["RISING", "FALLING"].includes(operator)) {
    const bars = operands[1].node;
    if (bars.kind !== "PARAMETER" || context.parameters.get(bars.name)?.domain !== "BAR_COUNT") p1Fail("TREND_BAR_COUNT_PARAMETER_REQUIRED");
  }
  return {
    node: p1Freeze({ kind: "OPERATOR", operator, operands: p1Freeze(operands.map((operand) => operand.node)) }),
    type: P1_BOOLEAN_OPERATORS.has(operator) ? "BOOLEAN" : "NUMBER"
  };
}
function p1NormalizeRule(rule, context) {
  const normalized = p1NormalizeOperator(rule, context, 0);
  if (normalized.type !== "BOOLEAN") p1Fail("BOOLEAN_RULE_REQUIRED");
  return normalized.node;
}
function p1NormalizeEntry(raw, direction, context) {
  p1Exact(raw, ["action", "rules"], "ENTRY_DSL_SHAPE_INVALID");
  const action = p1Text(raw.action, "ENTRY_ACTION_INVALID", { upper: true });
  if (!SAFE_STRATEGY_ENTRY_ACTIONS.includes(action) || action !== direction) p1Fail("ENTRY_DIRECTION_MISMATCH");
  if (!Array.isArray(raw.rules)) p1Fail("ENTRY_RULES_INVALID");
  if (action === "NO_TRADE" !== (raw.rules.length === 0)) p1Fail("NO_TRADE_RULES_MISMATCH");
  context.ruleCount += raw.rules.length;
  if (context.ruleCount > context.limits.maxRuleCount) p1Fail("STRATEGY_DSL_MAX_RULES_EXCEEDED");
  return p1Freeze({ action, rules: p1Freeze(raw.rules.map((rule) => p1NormalizeRule(rule, context))) });
}
function p1NormalizeExitRule(raw, context) {
  p1Plain(raw, "EXIT_RULE_INVALID");
  const type = p1Text(raw.type, "EXIT_TYPE_INVALID", { upper: true });
  if (!SAFE_STRATEGY_EXIT_TYPES.includes(type)) p1Fail("EXIT_TYPE_INVALID", type);
  if (type === "FIXED_STOP" || type === "TARGET" || type === "TRAILING_STOP") {
    p1Exact(raw, ["type", "distanceParameter"], "EXIT_RULE_SHAPE_INVALID");
    return p1Freeze({ type, distanceParameter: p1RequireParameter(raw.distanceParameter, ["PRICE_FRACTION"], context, "EXIT_PARAMETER_INVALID") });
  }
  if (type === "ATR_STOP") {
    p1Exact(raw, ["type", "atrIndicator", "multiplierParameter"], "EXIT_RULE_SHAPE_INVALID");
    const atr = p1NormalizeIndicator(raw.atrIndicator, context, 0).node;
    if (atr.name !== "ATR") p1Fail("ATR_STOP_REQUIRES_ATR_INDICATOR");
    return p1Freeze({ type, atrIndicator: atr, multiplierParameter: p1RequireParameter(raw.multiplierParameter, ["POSITIVE_MULTIPLIER"], context, "EXIT_PARAMETER_INVALID") });
  }
  if (type === "TIME_EXIT") {
    p1Exact(raw, ["type", "barsParameter"], "EXIT_RULE_SHAPE_INVALID");
    return p1Freeze({ type, barsParameter: p1RequireParameter(raw.barsParameter, ["BAR_COUNT"], context, "EXIT_PARAMETER_INVALID") });
  }
  p1Exact(raw, ["type", "rule"], "EXIT_RULE_SHAPE_INVALID");
  return p1Freeze({ type, rule: p1NormalizeRule(raw.rule, context) });
}
function p1NormalizeExit(raw, direction, context) {
  p1Exact(raw, ["rules"], "EXIT_DSL_SHAPE_INVALID");
  if (!Array.isArray(raw.rules)) p1Fail("EXIT_RULES_INVALID");
  if (direction === "NO_TRADE" !== (raw.rules.length === 0)) p1Fail("NO_TRADE_EXIT_MISMATCH");
  context.ruleCount += raw.rules.length;
  if (context.ruleCount > context.limits.maxRuleCount) p1Fail("STRATEGY_DSL_MAX_RULES_EXCEEDED");
  return p1Freeze({ rules: p1Freeze(raw.rules.map((rule) => p1NormalizeExitRule(rule, context))) });
}
function createSafeStrategyDslV1(raw) {
  p1Exact(raw, ["market", "timeframe", "direction", "availableDataFields", "entryDsl", "exitDsl", "parameterSpace", "limits"], "SAFE_STRATEGY_DSL_SHAPE_INVALID");
  const market = p1Text(raw.market, "STRATEGY_MARKET_INVALID", { upper: true });
  if (!P1_MARKETS.has(market)) p1Fail("STRATEGY_MARKET_INVALID", market);
  const timeframe = p1Text(raw.timeframe, "STRATEGY_TIMEFRAME_INVALID", { lower: true });
  if (!P1_TIMEFRAMES.has(timeframe)) p1Fail("STRATEGY_TIMEFRAME_INVALID", timeframe);
  const direction = p1Text(raw.direction, "STRATEGY_DIRECTION_INVALID", { upper: true });
  if (!P1_DIRECTIONS[market].has(direction)) p1Fail("STRATEGY_DIRECTION_MARKET_INCOMPATIBLE", `${market}:${direction}`);
  if (!Array.isArray(raw.availableDataFields) || raw.availableDataFields.length === 0) p1Fail("AVAILABLE_DATA_FIELDS_REQUIRED");
  const availableDataFields = [...new Set(raw.availableDataFields.map((field) => p1Identifier(field, "AVAILABLE_DATA_FIELD_INVALID").toLowerCase()))].sort();
  if (availableDataFields.length !== raw.availableDataFields.length) p1Fail("AVAILABLE_DATA_FIELDS_DUPLICATE");
  const parameterSpace = p1NormalizeParameterSpace(raw.parameterSpace);
  const limits = p1NormalizeLimits(raw.limits);
  const context = {
    parameters: p1ParameterMap(parameterSpace),
    usedParameters: /* @__PURE__ */ new Set(),
    availableDataFields: new Set(availableDataFields),
    limits,
    astNodes: 0,
    indicatorCount: 0,
    ruleCount: 0
  };
  const entryDsl = p1NormalizeEntry(raw.entryDsl, direction, context);
  const exitDsl = p1NormalizeExit(raw.exitDsl, direction, context);
  const unused = parameterSpace.map((parameter) => parameter.name).filter((name) => !context.usedParameters.has(name));
  if (unused.length > 0) p1Fail("UNUSED_PARAMETERS_FORBIDDEN", unused.join(","));
  const core = {
    schemaVersion: SAFE_STRATEGY_DSL_SCHEMA_VERSION,
    market,
    timeframe,
    direction,
    availableDataFields,
    entryDsl,
    exitDsl,
    parameterSpace,
    limits,
    astStats: { nodes: context.astNodes, indicators: context.indicatorCount, rules: context.ruleCount }
  };
  return p1Freeze({ ...core, dslHash: p1Hash(core), safety: p1Safety() });
}
function p1FormulaIdentity(candidate) {
  return {
    hypothesisId: candidate.hypothesisId,
    strategyFamily: candidate.strategyFamily,
    marketScope: candidate.marketScope,
    market: candidate.market,
    timeframe: candidate.timeframe,
    direction: candidate.direction,
    entryDsl: candidate.entryDsl,
    exitDsl: candidate.exitDsl,
    parameterSpace: candidate.parameterSpace,
    dslLimits: candidate.dslLimits,
    costPolicyIdentity: candidate.costPolicyIdentity,
    riskPolicyIdentity: candidate.riskPolicyIdentity
  };
}
function p1CandidateIdentity(candidate) {
  return {
    formulaHash: candidate.formulaHash,
    hypothesisId: candidate.hypothesisId,
    rationale: candidate.rationale,
    falsificationCriteria: candidate.falsificationCriteria,
    requiredData: candidate.requiredData,
    provenance: candidate.provenance,
    candidateBudget: candidate.candidateBudget
  };
}
var P1_CANDIDATE_KEYS = [
  "schemaVersion",
  "candidateId",
  "hypothesisId",
  "strategyFamily",
  "familyFingerprint",
  "semanticFingerprint",
  "marketScope",
  "market",
  "timeframe",
  "direction",
  "availableDataFields",
  "entryDsl",
  "exitDsl",
  "parameterSpace",
  "dslLimits",
  "dslStats",
  "dslHash",
  "rationale",
  "falsificationCriteria",
  "requiredData",
  "costPolicyIdentity",
  "riskPolicyIdentity",
  "provenance",
  "candidateBudget",
  "formulaHash",
  "evaluationStatus",
  "formulaPassed",
  "safety"
];
function assertFormulaCandidateV1(candidate) {
  p1Exact(candidate, P1_CANDIDATE_KEYS, "FORMULA_CANDIDATE_SHAPE_INVALID");
  if (candidate.schemaVersion !== FORMULA_CANDIDATE_SCHEMA_VERSION) p1Fail("FORMULA_CANDIDATE_SCHEMA_VERSION_INVALID");
  if (!P1_HASH.test(candidate.formulaHash) || candidate.formulaHash !== p1Hash(p1FormulaIdentity(candidate))) p1Fail("FORMULA_HASH_MISMATCH");
  p1Exact(candidate.provenance, [
    "sourceContract",
    "sourceContractVersion",
    "hypothesisConfigHash",
    "hypothesisDecisionId",
    "hypothesisDecisionHash",
    "sourcePaperBindings",
    "compilerId",
    "compilerVersion",
    "templateId",
    "datasetIdentity",
    "datasetRole",
    "searchSpaceHash",
    "budgetDigest"
  ], "FORMULA_PROVENANCE_SHAPE_INVALID");
  if (candidate.provenance.sourceContract !== "StrategyHypothesisV1" || candidate.provenance.sourceContractVersion !== 1) p1Fail("FORMULA_SOURCE_CONTRACT_INVALID");
  if (![candidate.provenance.hypothesisConfigHash, candidate.provenance.hypothesisDecisionHash, candidate.provenance.searchSpaceHash, candidate.provenance.budgetDigest].every((hash) => P1_HASH.test(hash))) {
    p1Fail("FORMULA_PROVENANCE_HASH_INVALID");
  }
  if (!Array.isArray(candidate.provenance.sourcePaperBindings)) p1Fail("FORMULA_SOURCE_PAPER_BINDINGS_INVALID");
  for (const binding of candidate.provenance.sourcePaperBindings) {
    p1Exact(binding, ["paperId", "metadataHash", "role"], "FORMULA_SOURCE_PAPER_BINDING_INVALID");
    if (!P1_HASH.test(binding.metadataHash) || !["SUPPORTING", "CONTRADICTORY"].includes(binding.role)) p1Fail("FORMULA_SOURCE_PAPER_BINDING_INVALID");
  }
  const expectedCandidateId = `formula-candidate:sha256:${p1Hash(p1CandidateIdentity(candidate))}`;
  if (candidate.candidateId !== expectedCandidateId) p1Fail("FORMULA_CANDIDATE_ID_MISMATCH");
  const dsl = createSafeStrategyDslV1({
    market: candidate.market,
    timeframe: candidate.timeframe,
    direction: candidate.direction,
    availableDataFields: candidate.availableDataFields,
    entryDsl: candidate.entryDsl,
    exitDsl: candidate.exitDsl,
    parameterSpace: candidate.parameterSpace,
    limits: candidate.dslLimits
  });
  if (dsl.dslHash !== candidate.dslHash || canonicalSerializeStrategyFormulaV1(dsl.astStats) !== canonicalSerializeStrategyFormulaV1(candidate.dslStats)) {
    p1Fail("FORMULA_DSL_HASH_MISMATCH");
  }
  const normalizedBudget = normalizeCandidateGenerationBudgetV1(candidate.candidateBudget);
  if (candidate.provenance.budgetDigest !== p1Hash(normalizedBudget) || candidate.provenance.searchSpaceHash !== p1Hash(candidate.parameterSpace)) {
    p1Fail("FORMULA_PROVENANCE_MISMATCH");
  }
  if (candidate.evaluationStatus !== "NOT_EVALUATED" || candidate.formulaPassed !== false) p1Fail("FORMULA_EVALUATION_AUTHORITY_FORBIDDEN");
  if (candidate.safety?.executionAuthority !== "NONE" || candidate.safety?.arbitraryExecutableCodeAllowed !== false) p1Fail("FORMULA_SAFETY_INVALID");
  return candidate;
}

// ../market-prediction-lab/src/canonical-strategy-identity-v1.js
var CANONICAL_STRATEGY_IDENTITY_SCHEMA_VERSION = "canonical-strategy-identity-v1";
var HASH_64 = /^[0-9a-f]{64}$/iu;
var SHA_40 = /^[0-9a-f]{40}$/iu;
var MISSING_SENTINELS = /* @__PURE__ */ new Set(["UNKNOWN", "MISSING", "MISSING_EVIDENCE", "NONE", "N/A", "NULL"]);
var REQUIRED_STRING_FIELDS = Object.freeze([
  "strategyId",
  "strategyFamily",
  "strategyVersion",
  "market",
  "direction",
  "timeframe",
  "parameterHash",
  "researchCodeSha",
  "datasetId",
  "datasetDigest",
  "costPolicyVersion",
  "riskPolicyVersion",
  "evidenceSchemaVersion"
]);
var SELF_ATTESTATION_FIELDS = Object.freeze([
  "validated",
  "validatedChampion",
  "champion",
  "provisionalChampion",
  "profitabilityProven",
  "liveTradingEligible"
]);
function deepFreeze3(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze3(child);
  return Object.freeze(value);
}
function nonEmpty(value) {
  return typeof value === "string" && value.trim().length > 0;
}
function knownString(value) {
  return nonEmpty(value) && !MISSING_SENTINELS.has(value.trim().toUpperCase());
}
function hasFormulaIdentity(value) {
  if (knownString(value)) return true;
  return value != null && typeof value === "object" && Object.keys(value).length > 0;
}
function normalizedTime(value) {
  if (!nonEmpty(value)) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}
function failure(status, missingFields, blockers) {
  return deepFreeze3({
    schemaVersion: CANONICAL_STRATEGY_IDENTITY_SCHEMA_VERSION,
    status,
    identity: null,
    strategyIdentityDigest: null,
    missingFields: [...new Set(missingFields)].sort(),
    blockers: [...new Set(blockers)].sort(),
    executionAuthority: "NONE"
  });
}
function resolveCanonicalStrategyIdentity(input = {}) {
  const missingFields = [];
  const blockers = [];
  for (const field of REQUIRED_STRING_FIELDS) {
    if (!knownString(input[field])) missingFields.push(field);
  }
  const formulaIdentityPresent = hasFormulaIdentity(input.formulaIdentity);
  if (!formulaIdentityPresent && !nonEmpty(input.formulaHash)) missingFields.push("formulaIdentity|formulaHash");
  for (const field of SELF_ATTESTATION_FIELDS) {
    if (Object.hasOwn(input, field)) blockers.push(`SELF_ATTESTATION_FORBIDDEN:${field}`);
  }
  if (nonEmpty(input.parameterHash) && !HASH_64.test(input.parameterHash)) blockers.push("PARAMETER_HASH_INVALID");
  if (nonEmpty(input.datasetDigest) && !HASH_64.test(input.datasetDigest)) blockers.push("DATASET_DIGEST_INVALID");
  if (nonEmpty(input.researchCodeSha) && !SHA_40.test(input.researchCodeSha)) blockers.push("RESEARCH_CODE_SHA_INVALID");
  if (nonEmpty(input.formulaHash) && !HASH_64.test(input.formulaHash)) blockers.push("FORMULA_HASH_INVALID");
  const datasetStart = normalizedTime(input.datasetStart);
  const datasetEnd = normalizedTime(input.datasetEnd);
  if (!datasetStart) missingFields.push("datasetStart");
  if (!datasetEnd) missingFields.push("datasetEnd");
  if (datasetStart && datasetEnd && Date.parse(datasetEnd) <= Date.parse(datasetStart)) blockers.push("DATASET_RANGE_INVALID");
  let formulaHash = nonEmpty(input.formulaHash) ? input.formulaHash.toLowerCase() : null;
  if (formulaIdentityPresent) {
    const calculated = sha256Canonical(input.formulaIdentity);
    if (formulaHash && formulaHash !== calculated) blockers.push("FORMULA_IDENTITY_HASH_MISMATCH");
    formulaHash ??= calculated;
  }
  if (missingFields.length > 0 || blockers.length > 0) {
    return failure("IDENTITY_INCOMPLETE", missingFields, blockers);
  }
  const identity = deepFreeze3({
    schemaVersion: CANONICAL_STRATEGY_IDENTITY_SCHEMA_VERSION,
    strategyId: input.strategyId.trim(),
    strategyFamily: input.strategyFamily.trim(),
    strategyVersion: input.strategyVersion.trim(),
    market: input.market.trim(),
    direction: input.direction.trim(),
    timeframe: input.timeframe.trim(),
    formulaIdentity: formulaIdentityPresent ? structuredClone(input.formulaIdentity) : null,
    formulaHash,
    parameterHash: input.parameterHash.toLowerCase(),
    researchCodeSha: input.researchCodeSha.toLowerCase(),
    datasetId: input.datasetId.trim(),
    datasetDigest: input.datasetDigest.toLowerCase(),
    datasetStart,
    datasetEnd,
    costPolicyVersion: input.costPolicyVersion.trim(),
    riskPolicyVersion: input.riskPolicyVersion.trim(),
    evidenceSchemaVersion: input.evidenceSchemaVersion.trim()
  });
  return deepFreeze3({
    schemaVersion: CANONICAL_STRATEGY_IDENTITY_SCHEMA_VERSION,
    status: "IDENTITY_COMPLETE",
    identity,
    strategyIdentityDigest: sha256Canonical(identity),
    missingFields: [],
    blockers: [],
    executionAuthority: "NONE"
  });
}

// ../market-prediction-lab/src/evidence-backed-formula-entry-evaluator-v1.js
import { createHash as createHash6 } from "node:crypto";
var EVIDENCE_BACKED_FORMULA_ENTRY_EVALUATOR_VERSION = 1;
var CASH_MARKETS = /* @__PURE__ */ new Set(["KR_STOCK", "US_STOCK", "CRYPTO_SPOT"]);
var SUPPORTED_MARKETS = /* @__PURE__ */ new Set([...CASH_MARKETS, "CRYPTO_FUTURES"]);
var SUPPORTED_INDICATORS = /* @__PURE__ */ new Set(["SMA", "EMA", "ADX", "ROC", "RVOL", "BREAKOUT", "RSI"]);
var SUPPORTED_PRICE_FIELDS = /* @__PURE__ */ new Set(["open", "high", "low", "close"]);
var SUPPORTED_OPERATORS = /* @__PURE__ */ new Set(["GT", "LT", "CROSSOVER"]);
var REQUIRED_EXIT_TYPES = Object.freeze(["ATR_STOP", "TARGET", "TIME_EXIT"]);
var HASH64 = /^[0-9a-f]{64}$/u;
var FormulaEntryEvaluatorError = class extends Error {
  constructor(code, details = {}) {
    super(code);
    this.name = "FormulaEntryEvaluatorError";
    this.code = code;
    this.details = Object.freeze({ ...details });
  }
};
function fail2(code, details = {}) {
  throw new FormulaEntryEvaluatorError(code, details);
}
function deepFreeze4(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  Object.values(value).forEach(deepFreeze4);
  return Object.freeze(value);
}
function finite(value, code, details = {}) {
  if (typeof value !== "number" || !Number.isFinite(value)) fail2(code, { ...details, value });
  return value;
}
function positiveInteger(value, code, details = {}) {
  if (!Number.isSafeInteger(value) || value < 1) fail2(code, { ...details, value });
  return value;
}
function mean(values) {
  if (!Array.isArray(values) || values.length === 0) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}
function parameterIdentity(formulaHash, selectedParameters) {
  return createHash6("sha256").update(canonicalSerializeStrategyFormulaV1({ formulaHash, selectedParameters }), "utf8").digest("hex");
}
function validateSelectedParameters(formulaCandidate, generatedCandidate) {
  if (!generatedCandidate || generatedCandidate.formulaCandidateId !== formulaCandidate.candidateId || generatedCandidate.formulaHash !== formulaCandidate.formulaHash || !HASH64.test(generatedCandidate.parameterIdentity ?? "")) {
    fail2("GENERATED_CANDIDATE_IDENTITY_INVALID");
  }
  if (generatedCandidate.safety?.executionAuthority !== "NONE") fail2("GENERATED_CANDIDATE_EXECUTION_AUTHORITY_INVALID");
  const selected = generatedCandidate.selectedParameters;
  if (!selected || typeof selected !== "object" || Array.isArray(selected)) fail2("SELECTED_PARAMETERS_REQUIRED");
  const schema = new Map(formulaCandidate.parameterSpace.map((row5) => [row5.name, row5]));
  const names = Object.keys(selected).sort();
  const expected = [...schema.keys()].sort();
  if (names.length !== expected.length || names.some((name, index) => name !== expected[index])) {
    fail2("SELECTED_PARAMETER_SHAPE_MISMATCH", { names, expected });
  }
  for (const [name, value] of Object.entries(selected)) {
    const spec = schema.get(name);
    finite(value, "SELECTED_PARAMETER_NON_FINITE", { name });
    if (value < spec.min || value > spec.max) fail2("SELECTED_PARAMETER_OUT_OF_BOUNDS", { name, value });
    const steps = (value - spec.min) / spec.step;
    if (Math.abs(steps - Math.round(steps)) > 1e-8) fail2("SELECTED_PARAMETER_OFF_GRID", { name, value });
    if (spec.valueType === "INTEGER" && !Number.isSafeInteger(value)) fail2("SELECTED_PARAMETER_INTEGER_REQUIRED", { name, value });
  }
  const frozen = Object.freeze({ ...selected });
  const expectedIdentity = parameterIdentity(formulaCandidate.formulaHash, frozen);
  if (generatedCandidate.parameterIdentity !== expectedIdentity) {
    fail2("PARAMETER_IDENTITY_MISMATCH", {
      expectedParameterIdentity: expectedIdentity,
      actualParameterIdentity: generatedCandidate.parameterIdentity
    });
  }
  return frozen;
}
function validateFormulaScope(formulaCandidate) {
  assertFormulaCandidateV1(formulaCandidate);
  if (!SUPPORTED_MARKETS.has(formulaCandidate.market)) {
    fail2("FORMULA_MARKET_NOT_SUPPORTED_BY_EVIDENCE_BACKED_EVALUATOR", { market: formulaCandidate.market });
  }
  const allowedDirections = formulaCandidate.market === "CRYPTO_FUTURES" ? /* @__PURE__ */ new Set(["LONG", "SHORT"]) : /* @__PURE__ */ new Set(["LONG"]);
  if (!allowedDirections.has(formulaCandidate.direction) || formulaCandidate.entryDsl?.action !== formulaCandidate.direction) {
    fail2(formulaCandidate.market === "CRYPTO_FUTURES" ? "FUTURES_FORMULA_DIRECTION_INVALID" : "READY_CASH_FORMULA_MUST_BE_LONG_ONLY", {
      market: formulaCandidate.market,
      direction: formulaCandidate.direction,
      action: formulaCandidate.entryDsl?.action ?? null
    });
  }
  if (formulaCandidate.safety?.executionAuthority !== "NONE") fail2("FORMULA_EXECUTION_AUTHORITY_INVALID");
  return formulaCandidate;
}
function validateCandle(candle, index, previous = null) {
  if (!candle || typeof candle !== "object") fail2("CANDLE_INVALID", { index });
  const timestamp = candle.timestamp;
  if (!Number.isSafeInteger(timestamp)) fail2("CANDLE_TIMESTAMP_INVALID", { index, timestamp });
  for (const field of ["open", "high", "low", "close", "volume"]) finite(candle[field], "CANDLE_NON_FINITE", { index, field });
  if (!(candle.open > 0 && candle.high > 0 && candle.low > 0 && candle.close > 0) || candle.volume < 0) {
    fail2("CANDLE_VALUE_INVALID", { index });
  }
  if (candle.high < candle.low || candle.open > candle.high || candle.open < candle.low || candle.close > candle.high || candle.close < candle.low) {
    fail2("CANDLE_OHLC_INCONSISTENT", { index });
  }
  if (previous && timestamp <= previous.timestamp) fail2("CANDLE_TIMESTAMP_NOT_STRICTLY_ASCENDING", { index, timestamp });
}
function parameterValue(node, selectedParameters) {
  if (node?.kind !== "PARAMETER" || typeof node.name !== "string" || !Object.hasOwn(selectedParameters, node.name)) {
    fail2("PARAMETER_NODE_INVALID", { node });
  }
  return selectedParameters[node.name];
}
function indicatorPeriod(node, selectedParameters) {
  const name = node?.parameters?.period;
  if (typeof name !== "string" || !Object.hasOwn(selectedParameters, name)) fail2("INDICATOR_PERIOD_PARAMETER_INVALID", { indicator: node?.name });
  return positiveInteger(selectedParameters[name], "INDICATOR_PERIOD_INVALID", { indicator: node?.name, parameter: name });
}
function rsiValue(averageGain, averageLoss) {
  if (averageLoss === 0) return averageGain === 0 ? 50 : 100;
  const relativeStrength = averageGain / averageLoss;
  return 100 - 100 / (1 + relativeStrength);
}
function newSeriesState(name, period) {
  return {
    name,
    period,
    values: [],
    builtThrough: -1,
    emaCurrent: null,
    emaSeedSum: 0,
    rsiGainSum: 0,
    rsiLossSum: 0,
    rsiAverageGain: null,
    rsiAverageLoss: null,
    adxTrSmooth: 0,
    adxPlusSmooth: 0,
    adxMinusSmooth: 0,
    adxDxSeed: [],
    adxCurrent: null
  };
}
function directionalComponents(candles, index) {
  const current = candles[index];
  const previous = candles[index - 1];
  const trueRange = Math.max(
    current.high - current.low,
    Math.abs(current.high - previous.close),
    Math.abs(current.low - previous.close)
  );
  const upMove = current.high - previous.high;
  const downMove = previous.low - current.low;
  return {
    trueRange,
    plusDm: upMove > downMove && upMove > 0 ? upMove : 0,
    minusDm: downMove > upMove && downMove > 0 ? downMove : 0
  };
}
function adxDx(tr, plus, minus) {
  if (!(tr > 0)) return 0;
  const plusDi = 100 * (plus / tr);
  const minusDi = 100 * (minus / tr);
  const denominator = plusDi + minusDi;
  return denominator === 0 ? 0 : 100 * (Math.abs(plusDi - minusDi) / denominator);
}
function extendSeries(state, candles, targetIndex) {
  const period = state.period;
  for (let index = state.builtThrough + 1; index <= targetIndex; index += 1) {
    let value = null;
    if (state.name === "SMA") {
      if (index >= period - 1) {
        value = mean(candles.slice(index - period + 1, index + 1).map((candle) => candle.close));
      }
    } else if (state.name === "EMA") {
      if (index < period) state.emaSeedSum += candles[index].close;
      if (index === period - 1) {
        state.emaCurrent = state.emaSeedSum / period;
        value = state.emaCurrent;
      } else if (index >= period) {
        const multiplier = 2 / (period + 1);
        state.emaCurrent = (candles[index].close - state.emaCurrent) * multiplier + state.emaCurrent;
        value = state.emaCurrent;
      }
    } else if (state.name === "RSI") {
      if (index > 0) {
        const delta = candles[index].close - candles[index - 1].close;
        const gain = Math.max(delta, 0);
        const loss = Math.max(-delta, 0);
        if (index <= period) {
          state.rsiGainSum += gain;
          state.rsiLossSum += loss;
          if (index === period) {
            state.rsiAverageGain = state.rsiGainSum / period;
            state.rsiAverageLoss = state.rsiLossSum / period;
            value = rsiValue(state.rsiAverageGain, state.rsiAverageLoss);
          }
        } else {
          state.rsiAverageGain = (state.rsiAverageGain * (period - 1) + gain) / period;
          state.rsiAverageLoss = (state.rsiAverageLoss * (period - 1) + loss) / period;
          value = rsiValue(state.rsiAverageGain, state.rsiAverageLoss);
        }
      }
    } else if (state.name === "ROC") {
      if (index >= period) {
        const previous = candles[index - period].close;
        value = previous === 0 ? null : candles[index].close / previous - 1;
      }
    } else if (state.name === "RVOL") {
      if (index >= period) {
        const priorVolumes = candles.slice(index - period, index).map((candle) => candle.volume);
        const average = mean(priorVolumes);
        value = average > 0 ? candles[index].volume / average : null;
      }
    } else if (state.name === "BREAKOUT") {
      if (index >= period) {
        const priorHighClose = Math.max(...candles.slice(index - period, index).map((candle) => candle.close));
        value = candles[index].close > priorHighClose ? 1 : 0;
      }
    } else if (state.name === "ADX") {
      if (index > 0) {
        const directional = directionalComponents(candles, index);
        if (index <= period) {
          state.adxTrSmooth += directional.trueRange;
          state.adxPlusSmooth += directional.plusDm;
          state.adxMinusSmooth += directional.minusDm;
          if (index === period) {
            state.adxDxSeed.push(adxDx(state.adxTrSmooth, state.adxPlusSmooth, state.adxMinusSmooth));
          }
        } else {
          state.adxTrSmooth = state.adxTrSmooth - state.adxTrSmooth / period + directional.trueRange;
          state.adxPlusSmooth = state.adxPlusSmooth - state.adxPlusSmooth / period + directional.plusDm;
          state.adxMinusSmooth = state.adxMinusSmooth - state.adxMinusSmooth / period + directional.minusDm;
          const dx = adxDx(state.adxTrSmooth, state.adxPlusSmooth, state.adxMinusSmooth);
          if (state.adxCurrent === null) {
            state.adxDxSeed.push(dx);
            if (state.adxDxSeed.length === period) {
              state.adxCurrent = mean(state.adxDxSeed);
              value = state.adxCurrent;
            }
          } else {
            state.adxCurrent = (state.adxCurrent * (period - 1) + dx) / period;
            value = state.adxCurrent;
          }
        }
      }
    } else {
      fail2("INDICATOR_NOT_SUPPORTED_BY_EVIDENCE_BACKED_EVALUATOR", { indicator: state.name });
    }
    state.values[index] = Number.isFinite(value) ? value : null;
    state.builtThrough = index;
  }
}
function createEntryRuntime({ entryDsl, selectedParameters }) {
  if (!entryDsl || !["LONG", "SHORT"].includes(entryDsl.action) || !Array.isArray(entryDsl.rules) || entryDsl.rules.length === 0) {
    fail2("ENTRY_DSL_NOT_SUPPORTED");
  }
  let candleReference = null;
  let validatedThrough = -1;
  const series = /* @__PURE__ */ new Map();
  function ensurePrefix(candles, index) {
    if (!Array.isArray(candles) || index < 0 || index >= candles.length) fail2("EVALUATION_INDEX_INVALID", { index });
    if (candles !== candleReference) {
      candleReference = candles;
      validatedThrough = -1;
      series.clear();
    }
    for (let cursor = validatedThrough + 1; cursor <= index; cursor += 1) {
      validateCandle(candles[cursor], cursor, cursor > 0 ? candles[cursor - 1] : null);
      validatedThrough = cursor;
    }
  }
  function indicatorValue(node, candles, index) {
    if (!node || node.kind !== "INDICATOR" || !SUPPORTED_INDICATORS.has(node.name)) {
      fail2("INDICATOR_NOT_SUPPORTED_BY_EVIDENCE_BACKED_EVALUATOR", { indicator: node?.name });
    }
    if (node.lag !== 1) fail2("INDICATOR_SYSTEM_LAG_INVALID", { indicator: node.name, lag: node.lag });
    const period = indicatorPeriod(node, selectedParameters);
    const key2 = `${node.name}:${period}`;
    if (!series.has(key2)) series.set(key2, newSeriesState(node.name, period));
    const state = series.get(key2);
    if (state.builtThrough < index) extendSeries(state, candles, index);
    return state.values[index] ?? null;
  }
  function operandValue(node, candles, index) {
    if (node?.kind === "PARAMETER") return parameterValue(node, selectedParameters);
    if (node?.kind === "INDICATOR") return indicatorValue(node, candles, index);
    if (node?.kind === "PRICE") {
      if (node.lag !== 1) fail2("PRICE_SYSTEM_LAG_INVALID", { lag: node.lag });
      if (!SUPPORTED_PRICE_FIELDS.has(node.field)) fail2("PRICE_FIELD_NOT_SUPPORTED", { field: node.field });
      return candles[index][node.field];
    }
    fail2("OPERAND_NODE_NOT_SUPPORTED", { kind: node?.kind });
  }
  function ruleValue(rule, candles, index) {
    if (!rule || rule.kind !== "OPERATOR" || !SUPPORTED_OPERATORS.has(rule.operator)) {
      fail2("OPERATOR_NOT_SUPPORTED_BY_EVIDENCE_BACKED_EVALUATOR", { operator: rule?.operator });
    }
    if (!Array.isArray(rule.operands) || rule.operands.length !== 2) fail2("OPERATOR_ARITY_INVALID", { operator: rule.operator });
    if (rule.operator === "CROSSOVER") {
      if (index < 1) return null;
      const leftNow = operandValue(rule.operands[0], candles, index);
      const rightNow = operandValue(rule.operands[1], candles, index);
      const leftPrevious = operandValue(rule.operands[0], candles, index - 1);
      const rightPrevious = operandValue(rule.operands[1], candles, index - 1);
      if (![leftNow, rightNow, leftPrevious, rightPrevious].every(Number.isFinite)) return null;
      return leftPrevious <= rightPrevious && leftNow > rightNow;
    }
    const left = operandValue(rule.operands[0], candles, index);
    const right = operandValue(rule.operands[1], candles, index);
    if (![left, right].every(Number.isFinite)) return null;
    if (rule.operator === "GT") return left > right;
    if (rule.operator === "LT") return left < right;
    fail2("OPERATOR_NOT_SUPPORTED_BY_EVIDENCE_BACKED_EVALUATOR", { operator: rule.operator });
  }
  return Object.freeze({
    evaluate({ candles, index } = {}) {
      ensurePrefix(candles, index);
      const results = entryDsl.rules.map((rule) => ruleValue(rule, candles, index));
      if (results.some((value) => value === null)) {
        return deepFreeze4({ status: "INSUFFICIENT_HISTORY", signal: false, index, timestamp: candles[index].timestamp });
      }
      return deepFreeze4({ status: "EVALUATED", signal: results.every(Boolean), index, timestamp: candles[index].timestamp });
    }
  });
}
function createEvidenceBackedFormulaEvaluatorContractV1({ formulaCandidate } = {}) {
  validateFormulaScope(formulaCandidate);
  return deepFreeze4({
    schemaVersion: EVIDENCE_BACKED_FORMULA_ENTRY_EVALUATOR_VERSION,
    source: "CANONICAL_SAFE_DSL_INTERPRETER",
    arbitraryExecutableCodeAllowed: false,
    formulaHash: formulaCandidate.formulaHash,
    closedCandleSignalOnly: true,
    entryUsesNextCandleOpen: true,
    indicatorLagBarsFromExecution: 1,
    supportedMarkets: [...SUPPORTED_MARKETS].sort(),
    supportedIndicators: [...SUPPORTED_INDICATORS].sort(),
    supportedOperators: [...SUPPORTED_OPERATORS].sort(),
    derivativesEnabled: true,
    profitabilityClaimAllowed: false,
    executionAuthority: "NONE"
  });
}
function buildEvidenceBackedFormulaExecutionParametersV1({ formulaCandidate, generatedCandidate } = {}) {
  validateFormulaScope(formulaCandidate);
  const selected = validateSelectedParameters(formulaCandidate, generatedCandidate);
  const rules = formulaCandidate.exitDsl?.rules;
  if (!Array.isArray(rules) || rules.length !== REQUIRED_EXIT_TYPES.length) fail2("EXIT_DSL_NOT_SUPPORTED");
  const byType = /* @__PURE__ */ new Map();
  for (const rule of rules) {
    if (!REQUIRED_EXIT_TYPES.includes(rule?.type) || byType.has(rule.type)) fail2("EXIT_DSL_NOT_SUPPORTED", { type: rule?.type });
    byType.set(rule.type, rule);
  }
  if (REQUIRED_EXIT_TYPES.some((type) => !byType.has(type))) fail2("EXIT_DSL_NOT_SUPPORTED");
  const atrStop = byType.get("ATR_STOP");
  if (atrStop.atrIndicator?.name !== "ATR" || atrStop.atrIndicator?.lag !== 1) fail2("ATR_STOP_DSL_INVALID");
  const atrPeriodName = atrStop.atrIndicator?.parameters?.period;
  const atrStopName = atrStop.multiplierParameter;
  const targetName = byType.get("TARGET").distanceParameter;
  const timeBarsName = byType.get("TIME_EXIT").barsParameter;
  for (const name of [atrPeriodName, atrStopName, targetName, timeBarsName]) {
    if (typeof name !== "string" || !Object.hasOwn(selected, name)) fail2("EXIT_PARAMETER_BINDING_INVALID", { name });
  }
  return deepFreeze4({
    atrPeriod: positiveInteger(selected[atrPeriodName], "ATR_PERIOD_INVALID"),
    stopAtrMultiple: finite(selected[atrStopName], "ATR_STOP_MULTIPLIER_INVALID"),
    targetDistance: finite(selected[targetName], "TARGET_DISTANCE_INVALID"),
    timeBars: positiveInteger(selected[timeBarsName], "TIME_BARS_INVALID")
  });
}
function createEvidenceBackedFormulaSignalEvaluatorV1({ formulaCandidate, generatedCandidate } = {}) {
  validateFormulaScope(formulaCandidate);
  const selected = validateSelectedParameters(formulaCandidate, generatedCandidate);
  const runtime = createEntryRuntime({ entryDsl: formulaCandidate.entryDsl, selectedParameters: selected });
  const contract = createEvidenceBackedFormulaEvaluatorContractV1({ formulaCandidate });
  const expectedSide = formulaCandidate.direction === "SHORT" ? "short" : "long";
  const signalEvaluator = ({ market, side, timeframe, candles, index } = {}) => {
    if (market !== formulaCandidate.market || timeframe !== formulaCandidate.timeframe || side !== expectedSide) {
      fail2("BACKTEST_CONTEXT_FORMULA_MISMATCH", { market, side, timeframe, expectedSide });
    }
    const result = runtime.evaluate({ candles, index });
    if (result.status !== "EVALUATED" || result.signal !== true) return null;
    return deepFreeze4({
      safeDslSignal: true,
      evaluatorVersion: EVIDENCE_BACKED_FORMULA_ENTRY_EVALUATOR_VERSION,
      formulaHash: formulaCandidate.formulaHash,
      parameterIdentity: generatedCandidate.parameterIdentity,
      strategyFamily: formulaCandidate.strategyFamily,
      signalIndex: index,
      signalTimestamp: result.timestamp,
      closedCandleOnly: true,
      nextOpenExecutionExpected: true
    });
  };
  return deepFreeze4({ signalEvaluator, evaluatorContract: contract });
}

// ../market-prediction-lab/src/research-tournament-engine-v1.js
import { performance as performance2 } from "node:perf_hooks";

// ../market-prediction-lab/src/contracts.js
var MARKETS = Object.freeze([
  "KR_STOCK",
  "US_STOCK",
  "CRYPTO_SPOT",
  "CRYPTO_FUTURES"
]);
var TIMEFRAMES = Object.freeze(["15m", "1h", "4h", "1d"]);

// ../market-prediction-lab/src/data-quality.js
import { createHash as createHash7 } from "node:crypto";

// ../market-prediction-lab/src/timeframes.js
var TIMEFRAME_MS = Object.freeze({
  "1m": 60 * 1e3,
  "3m": 3 * 60 * 1e3,
  "5m": 5 * 60 * 1e3,
  "15m": 15 * 60 * 1e3,
  "30m": 30 * 60 * 1e3,
  "1h": 60 * 60 * 1e3,
  "4h": 4 * 60 * 60 * 1e3,
  "1d": 24 * 60 * 60 * 1e3
});

// ../market-prediction-lab/src/research-governance.js
var ACTIONS = Object.freeze(["BUY", "SELL", "LONG", "SHORT"]);
var CASH_MARKETS2 = /* @__PURE__ */ new Set(["KR_STOCK", "US_STOCK", "CRYPTO_SPOT"]);
var CLASS_NAMES = Object.freeze(["bullish", "neutral", "bearish"]);
var ResearchContractError = class extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "ResearchContractError";
    this.code = code;
    this.details = Object.freeze({ ...details });
  }
};
var RESEARCH_MARKET_PROFILES = Object.freeze({
  KR_STOCK: Object.freeze({
    market: "KR_STOCK",
    actions: Object.freeze(["BUY", "SELL"]),
    openingActions: Object.freeze(["BUY"]),
    closingActions: Object.freeze(["SELL"]),
    positionMode: "long_only",
    maximumLeverage: 1,
    fundingApplicable: false,
    taxApplicable: true
  }),
  US_STOCK: Object.freeze({
    market: "US_STOCK",
    actions: Object.freeze(["BUY", "SELL"]),
    openingActions: Object.freeze(["BUY"]),
    closingActions: Object.freeze(["SELL"]),
    positionMode: "long_only",
    maximumLeverage: 1,
    fundingApplicable: false,
    taxApplicable: true
  }),
  CRYPTO_SPOT: Object.freeze({
    market: "CRYPTO_SPOT",
    actions: Object.freeze(["BUY", "SELL"]),
    openingActions: Object.freeze(["BUY"]),
    closingActions: Object.freeze(["SELL"]),
    positionMode: "long_only",
    maximumLeverage: 1,
    fundingApplicable: false,
    taxApplicable: false
  }),
  CRYPTO_FUTURES: Object.freeze({
    market: "CRYPTO_FUTURES",
    actions: Object.freeze(["LONG", "SHORT"]),
    openingActions: Object.freeze(["LONG", "SHORT"]),
    closingActions: Object.freeze([]),
    positionMode: "two_sided",
    maximumLeverage: 10,
    fundingApplicable: true,
    taxApplicable: false
  })
});
function finite2(value, label) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new ResearchContractError("NON_FINITE_NUMBER", `${label} must be finite`, { label, value });
  }
  return value;
}
function nonNegativeRate(value, label) {
  finite2(value, label);
  if (value < 0 || value >= 1) {
    throw new ResearchContractError("INVALID_RATE", `${label} must be between 0 and 1`, { label, value });
  }
  return value;
}
function assertMarket(market) {
  if (!MARKETS.includes(market) || !RESEARCH_MARKET_PROFILES[market]) {
    throw new ResearchContractError("INVALID_MARKET", `unsupported market: ${market}`, { market });
  }
  return RESEARCH_MARKET_PROFILES[market];
}
function normalizeResearchSymbol(market, input) {
  assertMarket(market);
  const symbol = String(input ?? "").trim().toUpperCase();
  if (market === "KR_STOCK") {
    if (!/^\d{6}$/.test(symbol)) throw new ResearchContractError("INVALID_KR_SYMBOL", "KR stock symbol must be six digits");
    return symbol;
  }
  if (market === "US_STOCK") {
    if (!/^[A-Z][A-Z0-9.-]{0,14}$/.test(symbol)) throw new ResearchContractError("INVALID_US_SYMBOL", "US stock symbol is invalid");
    return symbol;
  }
  if (market === "CRYPTO_SPOT") {
    const normalized2 = symbol.replace("/", "-");
    if (!/^(KRW|USDT|BTC)-[A-Z0-9]{2,15}$/.test(normalized2)) {
      throw new ResearchContractError("INVALID_SPOT_SYMBOL", "spot symbol must use quote-base format such as KRW-BTC");
    }
    return normalized2;
  }
  const normalized = symbol.replace(/[-_/]/g, "");
  if (!/^[A-Z0-9]{2,16}USDT$/.test(normalized)) {
    throw new ResearchContractError("INVALID_FUTURES_SYMBOL", "futures symbol must use BTCUSDT style");
  }
  return normalized;
}
function validateResearchAction({ market, action, leverage = 1, hasOpenPosition = false, fundingRate = 0 }) {
  const profile = assertMarket(market);
  if (!ACTIONS.includes(action) || !profile.actions.includes(action)) {
    throw new ResearchContractError("ACTION_NOT_ALLOWED", `${action} is not allowed for ${market}`, { market, action });
  }
  finite2(leverage, "leverage");
  if (leverage < 1 || leverage > profile.maximumLeverage) {
    throw new ResearchContractError("INVALID_LEVERAGE", `leverage must be between 1 and ${profile.maximumLeverage}`, { market, leverage });
  }
  finite2(fundingRate, "fundingRate");
  if (!profile.fundingApplicable && fundingRate !== 0) {
    throw new ResearchContractError("FUNDING_NOT_APPLICABLE", `${market} cannot use funding rates`, { market, fundingRate });
  }
  if (profile.closingActions.includes(action) && !hasOpenPosition) {
    throw new ResearchContractError("SELL_WITHOUT_POSITION", `${market} SELL may only reduce or close an existing position`, { market });
  }
  return Object.freeze({
    market,
    action,
    leverage,
    intent: profile.closingActions.includes(action) ? "REDUCE_OR_EXIT" : "OPEN_OR_ADD",
    positionMode: profile.positionMode
  });
}
function directionForTrade(market, action) {
  assertMarket(market);
  if (CASH_MARKETS2.has(market)) {
    if (action !== "BUY") throw new ResearchContractError("INVALID_ENTRY_ACTION", `${market} backtest entries must use BUY`);
    return 1;
  }
  if (action === "LONG") return 1;
  if (action === "SHORT") return -1;
  throw new ResearchContractError("INVALID_ENTRY_ACTION", "futures entries must use LONG or SHORT");
}
function calculateTradeResult(input) {
  const profile = assertMarket(input.market);
  const direction = directionForTrade(input.market, input.action);
  const leverage = input.leverage ?? 1;
  validateResearchAction({ market: input.market, action: input.action, leverage, fundingRate: 0 });
  const entryPrice = finite2(input.entryPrice, "entryPrice");
  const exitPrice = finite2(input.exitPrice, "exitPrice");
  const quantity = finite2(input.quantity, "quantity");
  if (!(entryPrice > 0 && exitPrice > 0 && quantity > 0)) throw new ResearchContractError("INVALID_TRADE", "prices and quantity must be greater than zero");
  const entryFeeRate = nonNegativeRate(input.entryFeeRate ?? 0, "entryFeeRate");
  const exitFeeRate = nonNegativeRate(input.exitFeeRate ?? 0, "exitFeeRate");
  const slippageRate = nonNegativeRate(input.slippageRate ?? 0, "slippageRate");
  const taxRate = nonNegativeRate(input.taxRate ?? 0, "taxRate");
  if (!profile.taxApplicable && taxRate !== 0) throw new ResearchContractError("TAX_NOT_APPLICABLE", `${input.market} taxRate must be zero`);
  const fundingRates = input.fundingRates ?? [];
  if (!Array.isArray(fundingRates)) throw new ResearchContractError("INVALID_FUNDING", "fundingRates must be an array");
  if (!profile.fundingApplicable && fundingRates.some((rate2) => rate2 !== 0)) {
    throw new ResearchContractError("FUNDING_NOT_APPLICABLE", `${input.market} cannot include funding rates`);
  }
  fundingRates.forEach((rate2, index) => finite2(rate2, `fundingRates[${index}]`));
  const executedEntry = entryPrice * (direction > 0 ? 1 + slippageRate : 1 - slippageRate);
  const executedExit = exitPrice * (direction > 0 ? 1 - slippageRate : 1 + slippageRate);
  const entryNotional = executedEntry * quantity;
  const exitNotional = executedExit * quantity;
  const rawGrossPnl = direction * (exitPrice - entryPrice) * quantity;
  const grossPnl = direction * (executedExit - executedEntry) * quantity;
  const entryFee = entryNotional * entryFeeRate;
  const exitFee = exitNotional * exitFeeRate;
  const tax = exitNotional * taxRate;
  const fundingRateTotal = fundingRates.reduce((sum, value) => sum + value, 0);
  const funding = profile.fundingApplicable ? entryNotional * fundingRateTotal * direction : 0;
  const slippage = rawGrossPnl - grossPnl;
  const netPnl = grossPnl - entryFee - exitFee - tax - funding;
  const margin = entryNotional / leverage;
  return Object.freeze({
    market: input.market,
    action: input.action,
    direction: direction > 0 ? "long" : "short",
    entryPrice,
    exitPrice,
    executedEntry,
    executedExit,
    quantity,
    leverage,
    entryNotional,
    exitNotional,
    rawGrossPnl,
    grossPnl,
    netPnl,
    netReturnOnMargin: margin > 0 ? netPnl / margin : 0,
    costsIncluded: true,
    costs: Object.freeze({ entryFee, exitFee, tax, funding, slippage, total: entryFee + exitFee + tax + funding + slippage })
  });
}
function calculateSignalExcursion({ action, entryPrice, candles }) {
  if (!Array.isArray(candles) || candles.length === 0) throw new ResearchContractError("EMPTY_FUTURE_PATH", "future candles are required");
  const direction = action === "SHORT" ? -1 : action === "LONG" || action === "BUY" ? 1 : 0;
  if (direction === 0) throw new ResearchContractError("INVALID_ENTRY_ACTION", "action must be BUY, LONG or SHORT");
  finite2(entryPrice, "entryPrice");
  let maximumFavorable = -Infinity;
  let maximumAdverse = Infinity;
  for (const [index, candle] of candles.entries()) {
    if (!candle || !Number.isFinite(candle.high) || !Number.isFinite(candle.low) || candle.high <= 0 || candle.low <= 0 || candle.high < candle.low) {
      throw new ResearchContractError("INVALID_FUTURE_CANDLE", `future candle ${index} is invalid`, { index });
    }
    const favorable = direction > 0 ? candle.high / entryPrice - 1 : entryPrice / candle.low - 1;
    const adverse = direction > 0 ? candle.low / entryPrice - 1 : entryPrice / candle.high - 1;
    maximumFavorable = Math.max(maximumFavorable, favorable);
    maximumAdverse = Math.min(maximumAdverse, adverse);
  }
  return Object.freeze({ maximumFavorableExcursion: maximumFavorable, maximumAdverseExcursion: maximumAdverse });
}

// ../market-prediction-lab/src/research-validation-layer.js
import { createHash as createHash8 } from "node:crypto";
var STRATEGY_PROMOTION_PIPELINE = Object.freeze([
  "strategy",
  "historical_backtest",
  "out_of_sample",
  "walk_forward",
  "replay",
  "paper",
  "shadow",
  "approval_live"
]);
var AI_MENTOR_SECTION_ORDER = Object.freeze([
  "marketSituation",
  "assetTrend",
  "technicalAnalysis",
  "volumeLiquidity",
  "supportResistance",
  "positiveFactors",
  "negativeFactors",
  "risks",
  "bearScenario",
  "baseScenario",
  "bullScenario",
  "invalidationCondition",
  "responsePlan"
]);
var GUARANTEE_PATTERNS = Object.freeze([
  /수익\s*보장/iu,
  /원금\s*보장/iu,
  /무조건\s*(오른|상승|수익|번)/iu,
  /반드시\s*(오른|상승|수익|번)/iu,
  /100\s*%\s*(수익|상승|확실|보장)/iu,
  /guaranteed?\s+(profit|return)/iu,
  /risk[- ]?free\s+(profit|return)/iu,
  /certain\s+profit/iu
]);
function finite3(value, label) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new ResearchContractError("NON_FINITE_NUMBER", `${label} must be finite`, { label, value });
  }
  return value;
}
function positive(value, label) {
  finite3(value, label);
  if (!(value > 0)) throw new ResearchContractError("NON_POSITIVE_NUMBER", `${label} must be greater than zero`, { label, value });
  return value;
}
function rate(value, label) {
  finite3(value, label);
  if (value < 0 || value >= 1) throw new ResearchContractError("INVALID_RATE", `${label} must be between 0 and 1`, { label, value });
  return value;
}
function mean2(values) {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;
}
function sampleStd(values) {
  if (values.length < 2) return 0;
  const average = mean2(values);
  return Math.sqrt(values.reduce((sum, value) => sum + (value - average) ** 2, 0) / (values.length - 1));
}
function maximumConsecutiveLosses(trades) {
  let current = 0;
  let maximum2 = 0;
  for (const trade of trades) {
    if (trade.netPnl < 0) {
      current += 1;
      maximum2 = Math.max(maximum2, current);
    } else {
      current = 0;
    }
  }
  return maximum2;
}
function drawdownStats(trades, initialCapital) {
  let equity = initialCapital;
  let peak = initialCapital;
  let maximumDrawdown = 0;
  let maximumDrawdownPercent = 0;
  for (const trade of trades) {
    equity += trade.netPnl;
    peak = Math.max(peak, equity);
    const drawdown = peak - equity;
    const drawdownPercent = peak > 0 ? drawdown / peak : 0;
    maximumDrawdown = Math.max(maximumDrawdown, drawdown);
    maximumDrawdownPercent = Math.max(maximumDrawdownPercent, drawdownPercent);
  }
  return Object.freeze({
    finalCapital: equity,
    maximumDrawdown,
    maximumDrawdownPercent
  });
}
function summarizePerformanceGroup(trades, initialCapital) {
  const wins = trades.filter((trade) => trade.netPnl > 0);
  const losses = trades.filter((trade) => trade.netPnl < 0);
  const grossProfit = wins.reduce((sum, trade) => sum + trade.netPnl, 0);
  const grossLoss = Math.abs(losses.reduce((sum, trade) => sum + trade.netPnl, 0));
  const netPnl = trades.reduce((sum, trade) => sum + trade.netPnl, 0);
  const drawdown = drawdownStats(trades, initialCapital);
  const tradeReturns = trades.map((trade) => {
    if (Number.isFinite(trade.netReturnOnMargin)) return trade.netReturnOnMargin;
    const denominator = Number.isFinite(trade.entryNotional) && trade.entryNotional > 0 ? trade.entryNotional : initialCapital;
    return denominator > 0 ? trade.netPnl / denominator : 0;
  });
  const std = sampleStd(tradeReturns);
  const entryNotional = trades.reduce((sum, trade) => sum + (Number.isFinite(trade.entryNotional) ? Math.abs(trade.entryNotional) : 0), 0);
  const feeCost = trades.reduce((sum, trade) => sum + (trade.costs?.entryFee ?? 0) + (trade.costs?.exitFee ?? 0) + (trade.costs?.tax ?? 0) + (trade.costs?.funding ?? 0), 0);
  const slippageCost = trades.reduce((sum, trade) => sum + (trade.costs?.slippage ?? 0), 0);
  const spreadCost = trades.reduce((sum, trade) => sum + (trade.costs?.spread ?? 0), 0);
  const latencyCost = trades.reduce((sum, trade) => sum + (trade.costs?.latency ?? 0), 0);
  return Object.freeze({
    sampleCount: trades.length,
    totalReturn: initialCapital > 0 ? netPnl / initialCapital : 0,
    netPnl,
    expectancy: trades.length ? netPnl / trades.length : 0,
    profitFactor: grossLoss > 0 ? grossProfit / grossLoss : grossProfit > 0 ? null : 0,
    maximumDrawdown: drawdown.maximumDrawdown,
    maximumDrawdownPercent: drawdown.maximumDrawdownPercent,
    tradeSharpe: std > 0 ? mean2(tradeReturns) / std * Math.sqrt(tradeReturns.length) : null,
    winRate: trades.length ? wins.length / trades.length : 0,
    averageWin: mean2(wins.map((trade) => trade.netPnl)),
    averageLoss: Math.abs(mean2(losses.map((trade) => trade.netPnl))),
    maximumConsecutiveLosses: maximumConsecutiveLosses(trades),
    turnover: initialCapital > 0 ? entryNotional / initialCapital : 0,
    feeCost,
    slippageCost,
    spreadCost,
    latencyCost,
    totalExecutionCost: feeCost + slippageCost + spreadCost + latencyCost,
    finalCapital: drawdown.finalCapital
  });
}
function groupBy(trades, selector, initialCapital) {
  const groups = /* @__PURE__ */ new Map();
  for (const trade of trades) {
    const key2 = String(selector(trade) ?? "unknown");
    if (!groups.has(key2)) groups.set(key2, []);
    groups.get(key2).push(trade);
  }
  return Object.freeze(Object.fromEntries([...groups.entries()].map(([key2, rows2]) => [key2, summarizePerformanceGroup(rows2, initialCapital)])));
}
function calculateExecutionAwareTrade(input) {
  const spreadRate = rate(input.spreadRate ?? 0, "spreadRate");
  const latencyBars = input.latencyBars ?? 0;
  const latencyDriftRate = rate(input.latencyDriftRate ?? 0, "latencyDriftRate");
  if (!Number.isInteger(latencyBars) || latencyBars < 0 || latencyBars > 100) {
    throw new ResearchContractError("INVALID_LATENCY_BARS", "latencyBars must be an integer between 0 and 100");
  }
  const direction = input.action === "SHORT" ? -1 : input.action === "BUY" || input.action === "LONG" ? 1 : 0;
  if (direction === 0) throw new ResearchContractError("INVALID_ENTRY_ACTION", "action must be BUY, LONG or SHORT");
  const entryPrice = positive(input.entryPrice, "entryPrice");
  const exitPrice = positive(input.exitPrice, "exitPrice");
  const quantity = positive(input.quantity, "quantity");
  const latencyRate = Math.min(0.99, latencyBars * latencyDriftRate);
  const spreadEntry = entryPrice * (direction > 0 ? 1 + spreadRate / 2 : 1 - spreadRate / 2);
  const spreadExit = exitPrice * (direction > 0 ? 1 - spreadRate / 2 : 1 + spreadRate / 2);
  const latencyEntry = spreadEntry * (direction > 0 ? 1 + latencyRate : 1 - latencyRate);
  const latencyExit = spreadExit * (direction > 0 ? 1 - latencyRate : 1 + latencyRate);
  const rawGross = direction * (exitPrice - entryPrice) * quantity;
  const spreadGross = direction * (spreadExit - spreadEntry) * quantity;
  const latencyGross = direction * (latencyExit - latencyEntry) * quantity;
  const spreadCost = Math.max(0, rawGross - spreadGross);
  const latencyCost = Math.max(0, spreadGross - latencyGross);
  const result = calculateTradeResult({ ...input, entryPrice: latencyEntry, exitPrice: latencyExit });
  const baseCosts = result.costs;
  return Object.freeze({
    ...result,
    requestedEntryPrice: entryPrice,
    requestedExitPrice: exitPrice,
    preExecutionGrossPnl: rawGross,
    executionModel: Object.freeze({ spreadRate, latencyBars, latencyDriftRate, latencyRate, slippageRate: input.slippageRate ?? 0 }),
    costs: Object.freeze({
      ...baseCosts,
      spread: spreadCost,
      latency: latencyCost,
      total: baseCosts.total + spreadCost + latencyCost
    })
  });
}
function summarizeResearchPerformance(trades, { initialCapital }) {
  positive(initialCapital, "initialCapital");
  if (!Array.isArray(trades)) throw new ResearchContractError("INVALID_TRADES", "trades must be an array");
  for (const [index, trade] of trades.entries()) {
    finite3(trade?.netPnl, `trades[${index}].netPnl`);
    if (typeof trade.market !== "string" || typeof trade.strategy !== "string" || typeof trade.timeframe !== "string" || typeof trade.regime !== "string") {
      throw new ResearchContractError("MISSING_SEGMENT_DIMENSION", `trades[${index}] is missing market, strategy, timeframe or regime`);
    }
  }
  return Object.freeze({
    overall: summarizePerformanceGroup(trades, initialCapital),
    byMarket: groupBy(trades, (trade) => trade.market, initialCapital),
    byStrategy: groupBy(trades, (trade) => trade.strategy, initialCapital),
    byTimeframe: groupBy(trades, (trade) => trade.timeframe, initialCapital),
    byRegime: groupBy(trades, (trade) => trade.regime, initialCapital)
  });
}

// ../market-prediction-lab/src/multi-market-backtest-engine.js
var DAY_MS = 24 * 60 * 60 * 1e3;
var RESEARCH_BACKTEST_PERIOD = Object.freeze({
  startTime: Date.UTC(2020, 0, 1),
  developmentEndTime: Date.UTC(2025, 0, 1) - 1,
  validationStartTime: Date.UTC(2025, 0, 1),
  validationEndTime: Date.UTC(2026, 0, 1) - 1,
  finalHoldoutStartTime: Date.UTC(2026, 0, 1),
  defaultEndTime: Date.UTC(2026, 7, 9, 23, 59, 59, 999),
  initialCapital: 1e6
});
var V1_DEFAULT_PARAMETERS = Object.freeze({
  fastPeriod: 20,
  slowPeriod: 50,
  atrPeriod: 14,
  pullbackTolerancePct: 0.5,
  stopAtrMultiple: 1.5,
  targetRiskMultiple: 2
});
var DEFAULT_RISK_MODEL = Object.freeze({
  riskPerTrade: 0.01,
  maximumCapitalFraction: 1,
  leverage: 1,
  quantityStep: null
});
var ZERO_COST_MODEL = Object.freeze({
  entryFeeRate: 0,
  exitFeeRate: 0,
  taxRate: 0,
  slippageRate: 0,
  spreadRate: 0,
  latencyBars: 0,
  latencyDriftRate: 0,
  schedule: Object.freeze([])
});
var REQUIRED_COST_RATE_FIELDS = Object.freeze([
  "entryFeeRate",
  "exitFeeRate",
  "taxRate",
  "slippageRate",
  "spreadRate",
  "latencyBars",
  "latencyDriftRate"
]);

// ../market-prediction-lab/src/independent-strategy-backtest.js
var MARKETS2 = /* @__PURE__ */ new Set(["KR_STOCK", "US_STOCK", "CRYPTO_SPOT", "CRYPTO_FUTURES"]);
var CASH_MARKETS3 = /* @__PURE__ */ new Set(["KR_STOCK", "US_STOCK", "CRYPTO_SPOT"]);
var SIDES = /* @__PURE__ */ new Set(["long", "short"]);
var FINAL_HOLDOUT_MODE = "final_holdout_evaluation";
function finite4(value, label) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new ResearchContractError("NON_FINITE_NUMBER", `${label} must be finite`, { label, value });
  }
  return value;
}
function positive2(value, label) {
  finite4(value, label);
  if (!(value > 0)) throw new ResearchContractError("NON_POSITIVE_NUMBER", `${label} must be greater than zero`, { label, value });
  return value;
}
function normalizeSide(market, side) {
  if (!SIDES.has(side)) throw new ResearchContractError("INVALID_SIDE", "side must be long or short", { side });
  if (CASH_MARKETS3.has(market) && side !== "long") {
    throw new ResearchContractError("CASH_SHORT_NOT_ALLOWED", `${market} independent backtests are long-only`, { market, side });
  }
  return side;
}
function normalizeRiskModel(market, input = {}) {
  const risk = {
    riskPerTrade: input.riskPerTrade ?? 0.01,
    maximumCapitalFraction: input.maximumCapitalFraction ?? 1,
    leverage: input.leverage ?? 1,
    quantityStep: input.quantityStep ?? null
  };
  positive2(risk.riskPerTrade, "riskModel.riskPerTrade");
  positive2(risk.maximumCapitalFraction, "riskModel.maximumCapitalFraction");
  positive2(risk.leverage, "riskModel.leverage");
  if (risk.riskPerTrade > 1 || risk.maximumCapitalFraction > 1) {
    throw new ResearchContractError("INVALID_RISK_MODEL", "riskPerTrade and maximumCapitalFraction must be <= 1", { risk });
  }
  if (market !== "CRYPTO_FUTURES" && risk.leverage !== 1) {
    throw new ResearchContractError("INVALID_LEVERAGE", `${market} leverage must be 1`, { leverage: risk.leverage });
  }
  if (market === "CRYPTO_FUTURES" && risk.leverage > 10) {
    throw new ResearchContractError("INVALID_LEVERAGE", "CRYPTO_FUTURES leverage must be <= 10", { leverage: risk.leverage });
  }
  if (risk.quantityStep !== null) positive2(risk.quantityStep, "riskModel.quantityStep");
  return Object.freeze(risk);
}
function normalizeCostModel(input = {}) {
  const base = Object.freeze({
    entryFeeRate: input.entryFeeRate ?? 0,
    exitFeeRate: input.exitFeeRate ?? 0,
    taxRate: input.taxRate ?? 0,
    slippageRate: input.slippageRate ?? 0,
    spreadRate: input.spreadRate ?? 0,
    latencyBars: input.latencyBars ?? 0,
    latencyDriftRate: input.latencyDriftRate ?? 0
  });
  const schedule = Array.isArray(input.schedule) ? input.schedule.map((row5) => Object.freeze({ ...base, ...row5 })).sort((a, b) => (a.startTime ?? 0) - (b.startTime ?? 0)) : [];
  return Object.freeze({ ...base, schedule: Object.freeze(schedule) });
}
function costAt(model, timestamp) {
  const matching = model.schedule.filter((row5) => (row5.startTime ?? Number.MIN_SAFE_INTEGER) <= timestamp && timestamp <= (row5.endTime ?? Number.MAX_SAFE_INTEGER));
  if (matching.length > 1) throw new ResearchContractError("OVERLAPPING_COST_SCHEDULE", "multiple cost schedule rows match timestamp", { timestamp });
  return matching[0] ?? model;
}
function normalizeFunding(rows2 = []) {
  if (!Array.isArray(rows2)) throw new ResearchContractError("INVALID_FUNDING", "fundingRates must be an array");
  return Object.freeze(rows2.map((row5) => Object.freeze({ timestamp: row5.timestamp, rate: row5.rate })).sort((a, b) => a.timestamp - b.timestamp));
}
function fundingForTrade(rows2, entryTime, exitTime) {
  return rows2.filter((row5) => row5.timestamp > entryTime && row5.timestamp <= exitTime).map((row5) => row5.rate);
}
function mean3(values) {
  if (!Array.isArray(values) || values.length === 0) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}
function atrSeries(candles, period) {
  const result = new Array(candles.length).fill(null);
  const tr = new Array(candles.length).fill(null);
  for (let index = 1; index < candles.length; index += 1) {
    tr[index] = Math.max(
      candles[index].high - candles[index].low,
      Math.abs(candles[index].high - candles[index - 1].close),
      Math.abs(candles[index].low - candles[index - 1].close)
    );
    if (index >= period) {
      const window = tr.slice(index - period + 1, index + 1);
      if (window.every(Number.isFinite)) result[index] = mean3(window);
    }
  }
  return result;
}
function roundQuantity(quantity, step) {
  if (step === null || step === void 0) return quantity;
  return Math.floor(quantity / step) * step;
}
function positionSize({ equity, entryPrice, stopPrice, riskModel }) {
  const stopDistance = Math.abs(entryPrice - stopPrice);
  if (!(equity > 0 && stopDistance > 0)) return 0;
  const riskBudget = equity * riskModel.riskPerTrade;
  const quantityByRisk = riskBudget / stopDistance;
  const maximumNotional = equity * riskModel.maximumCapitalFraction * riskModel.leverage;
  const quantityByCapital = maximumNotional / entryPrice;
  return roundQuantity(Math.min(quantityByRisk, quantityByCapital), riskModel.quantityStep);
}
function exitForCandle(position, candle, currentIndex) {
  if (position.side === "long") {
    if (candle.open <= position.stopPrice) return { price: candle.open, reason: "stop_loss_gap" };
    if (candle.open >= position.targetPrice) return { price: position.targetPrice, reason: "take_profit" };
    const stopHit = candle.low <= position.stopPrice;
    const targetHit = candle.high >= position.targetPrice;
    if (stopHit && targetHit) return { price: position.stopPrice, reason: "stop_loss_same_bar" };
    if (stopHit) return { price: position.stopPrice, reason: "stop_loss" };
    if (targetHit) return { price: position.targetPrice, reason: "take_profit" };
  } else {
    if (candle.open >= position.stopPrice) return { price: candle.open, reason: "stop_loss_gap" };
    if (candle.open <= position.targetPrice) return { price: position.targetPrice, reason: "take_profit" };
    const stopHit = candle.high >= position.stopPrice;
    const targetHit = candle.low <= position.targetPrice;
    if (stopHit && targetHit) return { price: position.stopPrice, reason: "stop_loss_same_bar" };
    if (stopHit) return { price: position.stopPrice, reason: "stop_loss" };
    if (targetHit) return { price: position.targetPrice, reason: "take_profit" };
  }
  if (position.timeBars !== null && currentIndex - position.entryIndex + 1 >= position.timeBars) {
    return { price: candle.close, reason: "time_exit" };
  }
  return null;
}
function phaseForTimestamp(timestamp) {
  if (timestamp <= RESEARCH_BACKTEST_PERIOD.developmentEndTime) return "development";
  if (timestamp <= RESEARCH_BACKTEST_PERIOD.validationEndTime) return "validation";
  return "final_holdout";
}
function settle({ position, exit, exitCandle, exitIndex, candles, costModel, fundingRates, equity }) {
  const entryCosts = costAt(costModel, position.entryTime);
  const exitCosts = costAt(costModel, exitCandle.timestamp);
  const execution = calculateExecutionAwareTrade({
    market: position.market,
    action: position.action,
    entryPrice: position.entryPrice,
    exitPrice: exit.price,
    quantity: position.quantity,
    leverage: position.leverage,
    entryFeeRate: entryCosts.entryFeeRate,
    exitFeeRate: exitCosts.exitFeeRate,
    taxRate: exitCosts.taxRate,
    slippageRate: Math.max(entryCosts.slippageRate, exitCosts.slippageRate),
    spreadRate: Math.max(entryCosts.spreadRate, exitCosts.spreadRate),
    latencyBars: Math.max(entryCosts.latencyBars, exitCosts.latencyBars),
    latencyDriftRate: Math.max(entryCosts.latencyDriftRate, exitCosts.latencyDriftRate),
    fundingRates: fundingForTrade(fundingRates, position.entryTime, exitCandle.timestamp)
  });
  const excursion = calculateSignalExcursion({
    action: position.action,
    entryPrice: position.entryPrice,
    candles: candles.slice(position.entryIndex, exitIndex + 1)
  });
  return Object.freeze({
    id: `${position.strategyVersion}:${position.market}:${position.symbol}:${position.entryTime}:${exitCandle.timestamp}:${position.side}`,
    market: position.market,
    symbol: position.symbol,
    strategy: position.strategy,
    strategyVersion: position.strategyVersion,
    timeframe: position.timeframe,
    side: position.side,
    action: position.action,
    regime: position.regime,
    phase: phaseForTimestamp(position.signalTime),
    signalTime: position.signalTime,
    entryTime: position.entryTime,
    exitTime: exitCandle.timestamp,
    entryPrice: position.entryPrice,
    requestedExitPrice: exit.price,
    stopPrice: position.stopPrice,
    targetPrice: position.targetPrice,
    quantity: position.quantity,
    leverage: position.leverage,
    riskBudget: position.riskBudget,
    exitReason: exit.reason,
    netPnl: execution.netPnl,
    grossPnl: execution.grossPnl,
    netReturnOnMargin: execution.netReturnOnMargin,
    entryNotional: execution.entryNotional,
    costsIncluded: true,
    costs: execution.costs,
    execution,
    maximumFavorableExcursion: excursion.maximumFavorableExcursion,
    maximumAdverseExcursion: excursion.maximumAdverseExcursion,
    signalContext: position.signalContext,
    equityBefore: equity,
    equityAfter: equity + execution.netPnl
  });
}
function resolvePeriod(period = {}, mode = "selection") {
  const startTime = period.startTime ?? RESEARCH_BACKTEST_PERIOD.startTime;
  const endTime = period.endTime ?? RESEARCH_BACKTEST_PERIOD.validationEndTime;
  if (!Number.isInteger(startTime) || !Number.isInteger(endTime) || startTime >= endTime) {
    throw new ResearchContractError("INVALID_PERIOD", "period must be ascending milliseconds", { startTime, endTime });
  }
  if (mode === FINAL_HOLDOUT_MODE) {
    if (period.includeFinalHoldout !== true) {
      throw new ResearchContractError("FINAL_HOLDOUT_EXPLICIT_OPT_IN_REQUIRED", "final holdout evaluation requires includeFinalHoldout=true");
    }
    if (startTime !== RESEARCH_BACKTEST_PERIOD.finalHoldoutStartTime) {
      throw new ResearchContractError("FINAL_HOLDOUT_START_MISMATCH", "final holdout evaluation must start exactly at 2026-01-01", { startTime });
    }
    if (endTime > RESEARCH_BACKTEST_PERIOD.defaultEndTime) {
      throw new ResearchContractError("FINAL_HOLDOUT_END_EXCEEDED", "final holdout evaluation cannot exceed the predeclared research end", { endTime });
    }
    return Object.freeze({
      startTime,
      endTime,
      includeFinalHoldout: true,
      finalHoldoutLocked: false,
      finalHoldoutEvaluation: true,
      selectionAllowed: false
    });
  }
  if (period.includeFinalHoldout === true || endTime >= RESEARCH_BACKTEST_PERIOD.finalHoldoutStartTime) {
    throw new ResearchContractError("INDEPENDENT_HOLDOUT_LOCKED", "independent strategy selection cannot use the 2026 final holdout");
  }
  return Object.freeze({ startTime, endTime, includeFinalHoldout: false, finalHoldoutLocked: true, finalHoldoutEvaluation: false, selectionAllowed: true });
}
function runIndependentSignalBacktestCore({
  backtestInput,
  strategy,
  strategyVersion,
  parameters,
  signalEvaluator,
  period
} = {}, mode = "selection") {
  if (!backtestInput || typeof backtestInput !== "object") throw new ResearchContractError("INVALID_INDEPENDENT_INPUT", "backtestInput is required");
  if (typeof signalEvaluator !== "function") throw new ResearchContractError("INVALID_SIGNAL_EVALUATOR", "signalEvaluator must be a function");
  const market = String(backtestInput.market ?? "");
  if (!MARKETS2.has(market)) throw new ResearchContractError("INVALID_MARKET", `unsupported market: ${market}`);
  const side = normalizeSide(market, backtestInput.side ?? "long");
  const symbol = normalizeResearchSymbol(market, backtestInput.symbol);
  const timeframe = String(backtestInput.timeframe ?? "1d");
  const initialCapital = backtestInput.initialCapital ?? RESEARCH_BACKTEST_PERIOD.initialCapital;
  positive2(initialCapital, "initialCapital");
  const normalizedPeriod = resolvePeriod(period, mode);
  const atrPeriod = parameters?.atrPeriod ?? 14;
  const stopAtrMultiple = parameters?.stopAtrMultiple ?? 1.5;
  const targetRiskMultiple = parameters?.targetRiskMultiple ?? 2;
  const targetDistance = parameters?.targetDistance ?? null;
  const timeBars = parameters?.timeBars ?? null;
  const explicitTargetRiskMultiple = parameters?.targetRiskMultiple !== void 0;
  if (!Number.isInteger(atrPeriod) || atrPeriod < 2) throw new ResearchContractError("INVALID_ATR_PERIOD", "atrPeriod must be integer >= 2");
  positive2(stopAtrMultiple, "parameters.stopAtrMultiple");
  positive2(targetRiskMultiple, "parameters.targetRiskMultiple");
  if (targetDistance !== null) {
    positive2(targetDistance, "parameters.targetDistance");
    if (targetDistance > 1) throw new ResearchContractError("INVALID_TARGET_DISTANCE", "targetDistance must be <= 1", { targetDistance });
    if (explicitTargetRiskMultiple) throw new ResearchContractError("AMBIGUOUS_TARGET_MODEL", "targetDistance and targetRiskMultiple cannot both be explicit");
  }
  if (timeBars !== null && (!Number.isSafeInteger(timeBars) || timeBars < 1)) {
    throw new ResearchContractError("INVALID_TIME_BARS", "timeBars must be an integer >= 1", { timeBars });
  }
  const formulaExitMode = targetDistance !== null || timeBars !== null;
  const riskModel = normalizeRiskModel(market, backtestInput.riskModel ?? {});
  const costModel = normalizeCostModel(backtestInput.costModel ?? {});
  const fundingRates = normalizeFunding(backtestInput.fundingRates ?? []);
  const candles = Object.freeze([...backtestInput.candles ?? []].filter((candle) => candle.timestamp <= normalizedPeriod.endTime).sort((a, b) => a.timestamp - b.timestamp));
  if (candles.length < atrPeriod + 3) throw new ResearchContractError("INSUFFICIENT_CANDLES", "independent strategy requires more candles");
  const atr = Object.freeze(atrSeries(candles, atrPeriod));
  const action = market === "CRYPTO_FUTURES" ? side === "long" ? "LONG" : "SHORT" : "BUY";
  const trades = [];
  let equity = initialCapital;
  let position = null;
  for (let index = 1; index < candles.length; index += 1) {
    const candle = candles[index];
    if (position) {
      const exit = exitForCandle(position, candle, index);
      if (exit) {
        const trade = settle({ position, exit, exitCandle: candle, exitIndex: index, candles, costModel, fundingRates, equity });
        trades.push(trade);
        equity = trade.equityAfter;
        position = null;
      }
      continue;
    }
    if (equity <= 0) break;
    if (candle.timestamp < normalizedPeriod.startTime || candle.timestamp > normalizedPeriod.endTime) continue;
    if (index + 1 >= candles.length) continue;
    const entryCandle = candles[index + 1];
    if (entryCandle.timestamp > normalizedPeriod.endTime) continue;
    const atrNow = atr[index];
    if (!Number.isFinite(atrNow) || atrNow <= 0) continue;
    const signalContext = signalEvaluator({ market, side, symbol, timeframe, candles, atr, index, atrNow });
    if (!signalContext) continue;
    const entryPrice = entryCandle.open;
    const stopDistance = atrNow * stopAtrMultiple;
    const stopPrice = side === "long" ? entryPrice - stopDistance : entryPrice + stopDistance;
    const targetPrice = targetDistance === null ? side === "long" ? entryPrice + stopDistance * targetRiskMultiple : entryPrice - stopDistance * targetRiskMultiple : side === "long" ? entryPrice * (1 + targetDistance) : entryPrice * (1 - targetDistance);
    if (!(stopPrice > 0 && targetPrice > 0)) continue;
    const quantity = positionSize({ equity, entryPrice, stopPrice, riskModel });
    if (!(quantity > 0)) continue;
    position = Object.freeze({
      market,
      symbol,
      timeframe,
      side,
      action,
      strategy: String(strategy ?? "independent_signal"),
      strategyVersion: String(strategyVersion ?? "INDEPENDENT"),
      signalTime: candle.timestamp,
      entryTime: entryCandle.timestamp,
      entryIndex: index + 1,
      entryPrice,
      stopPrice,
      targetPrice,
      timeBars,
      quantity,
      leverage: riskModel.leverage,
      riskBudget: equity * riskModel.riskPerTrade,
      regime: "independent_structure",
      signalContext: Object.freeze({ ...signalContext })
    });
  }
  if (position) {
    const exitIndex = candles.length - 1;
    const exitCandle = candles[exitIndex];
    if (exitCandle.timestamp >= position.entryTime) {
      const trade = settle({
        position,
        exit: { price: exitCandle.close, reason: "end_of_data" },
        exitCandle,
        exitIndex,
        candles,
        costModel,
        fundingRates,
        equity
      });
      trades.push(trade);
      equity = trade.equityAfter;
    }
  }
  const orderedTrades = Object.freeze([...trades].sort((a, b) => a.exitTime - b.exitTime || a.id.localeCompare(b.id)));
  const performance3 = summarizeResearchPerformance(orderedTrades, { initialCapital });
  const overall = performance3.overall;
  const resolvedParameters = formulaExitMode ? Object.freeze({
    atrPeriod,
    stopAtrMultiple,
    ...targetDistance === null ? { targetRiskMultiple } : { targetDistance },
    ...timeBars === null ? {} : { timeBars }
  }) : Object.freeze({ atrPeriod, stopAtrMultiple, targetRiskMultiple });
  const legacySafeguards = {
    signalUsesClosedCandle: true,
    entryUsesNextCandleOpen: true,
    stopFirstOnAmbiguousBar: true,
    executionUsesSharedCalculateExecutionAwareTrade: true,
    fundingIncludedForFutures: market === "CRYPTO_FUTURES",
    finalHoldoutUsedForSelection: false,
    finalHoldoutEvaluation: normalizedPeriod.finalHoldoutEvaluation,
    selectionAllowed: normalizedPeriod.selectionAllowed,
    orderSubmitted: false,
    privateAccountRequestAllowed: false
  };
  const safeguards = formulaExitMode ? Object.freeze({
    ...legacySafeguards,
    priceFractionTargetUsed: targetDistance !== null,
    timeExitUsed: timeBars !== null,
    stopTargetBeforeTimeExit: true
  }) : Object.freeze(legacySafeguards);
  return Object.freeze({
    ok: true,
    mode: "backtest-only",
    strategy: String(strategy ?? "independent_signal"),
    strategyVersion: String(strategyVersion ?? "INDEPENDENT"),
    market,
    symbol,
    side,
    timeframe,
    initialCapital,
    finalCapital: initialCapital + overall.netPnl,
    totalReturnPercent: overall.totalReturn * 100,
    successRatePercent: overall.winRate * 100,
    profitFactor: overall.profitFactor,
    maximumDrawdownPercent: overall.maximumDrawdownPercent * 100,
    expectancy: overall.expectancy,
    totalTrades: overall.sampleCount,
    parameters: resolvedParameters,
    riskModel,
    costModel,
    period: normalizedPeriod,
    performance: performance3,
    trades: orderedTrades,
    safeguards
  });
}
function runIndependentSignalBacktest(input = {}) {
  return runIndependentSignalBacktestCore(input, "selection");
}
function runIndependentSignalFinalHoldout(input = {}) {
  return runIndependentSignalBacktestCore(input, FINAL_HOLDOUT_MODE);
}

// ../market-prediction-lab/src/research-tournament-engine-v1.js
var RESEARCH_TOURNAMENT_STAGES = Object.freeze([
  "FORMULA_CANDIDATE",
  "SANITY_CHECK",
  "HISTORICAL_BACKTEST",
  "OOS",
  "PURGED_OOS",
  "WALK_FORWARD",
  "COST_STRESS",
  "REGIME_STRESS",
  "STATISTICAL_FIREWALL",
  "FINAL_HOLDOUT",
  "RESEARCH_SURVIVOR"
]);
var RESEARCH_TOURNAMENT_STAGE_STATUSES = Object.freeze([
  "PASS",
  "FAIL",
  "MISSING_EVIDENCE",
  "NOT_EVALUABLE"
]);
var RESEARCH_TOURNAMENT_FAILURE_CODES = Object.freeze([
  "FORMULA_INVALID",
  "DUPLICATE_FORMULA",
  "PARAMETER_OUT_OF_BOUNDS",
  "REQUIRED_DATA_MISSING",
  "DATASET_ROLE_INVALID",
  "TIMEFRAME_INCOMPATIBLE",
  "MARKET_INCOMPATIBLE",
  "DIRECTION_INCOMPATIBLE",
  "IMPOSSIBLE_CONDITION",
  "CONTRADICTORY_ENTRY_RULE",
  "INVALID_EXIT_CONFIGURATION",
  "INSUFFICIENT_DATA",
  "BACKTEST_CONTRACT_INVALID",
  "BACKTEST_FAILED",
  "INSUFFICIENT_SAMPLE",
  "OOS_OVERLAP",
  "PARAMETER_MUTATION",
  "STRATEGY_HASH_MUTATION",
  "OOS_FAILED",
  "PURGED_OOS_INVALID",
  "LEAKAGE_DETECTED",
  "PURGED_OOS_FAILED",
  "WALK_FORWARD_INSUFFICIENT",
  "WALK_FORWARD_INVALID",
  "WALK_FORWARD_FAILED",
  "COST_EVIDENCE_MISSING",
  "COST_FRAGILE",
  "REGIME_EVIDENCE_MISSING",
  "REGIME_COLLAPSE",
  "STATISTICAL_EVIDENCE_MISSING",
  "MULTIPLE_TESTING_FAIL",
  "DSR_FAIL",
  "PBO_FAIL",
  "PARAMETER_INSTABILITY",
  "HOLDOUT_PREACCESS_FORBIDDEN",
  "HOLDOUT_CONTRACT_INVALID",
  "HOLDOUT_FAIL",
  "NOT_EVALUABLE_RESOURCE_LIMIT",
  "MISSING_CANONICAL_CALLBACK",
  "NON_FINITE_EVIDENCE",
  "EVALUATION_RUNTIME_ERROR"
]);
var RESEARCH_TOURNAMENT_COST_SCENARIOS = Object.freeze(["BASE_COST", "MODERATE_STRESS", "HIGH_STRESS"]);
var RESEARCH_TOURNAMENT_REGIMES = Object.freeze([
  "BULL",
  "BEAR",
  "SIDEWAYS",
  "HIGH_VOLATILITY",
  "LOW_VOLATILITY",
  "HIGH_SPREAD",
  "LOW_LIQUIDITY"
]);
var STATUS_SET = new Set(RESEARCH_TOURNAMENT_STAGE_STATUSES);
var STAGE_INDEX = new Map(RESEARCH_TOURNAMENT_STAGES.map((stage, index) => [stage, index]));
var HASH642 = /^[0-9a-f]{64}$/u;
var COST_COMPONENTS = Object.freeze(["commission", "spread", "slippage", "tax", "funding", "latency", "liquidityImpact"]);
function safetyEnvelope() {
  return Object.freeze({
    LIVE_TRADING: false,
    AUTO_TRADING: false,
    REAL_ORDER_ENABLED: false,
    PRIVATE_TRADING_API_ALLOWED: false,
    executionAuthority: "NONE",
    generatedExecutableCodeAllowed: false,
    finalHoldoutPreAccessAllowed: false,
    shadowHindsightTuningAllowed: false,
    profitabilityClaimAllowed: false,
    championPromotionAllowed: false,
    orderSubmitted: false,
    orderCancelled: false,
    orderModified: false,
    transferSubmitted: false,
    withdrawalSubmitted: false
  });
}
function requiredText(value, name) {
  if (typeof value !== "string" || !value.trim()) throw new TypeError(`${name} is required`);
  return value.trim();
}
function finiteOrNull(value, name) {
  if (value === null || value === void 0) return null;
  if (!Number.isFinite(value)) throw new TypeError(`${name} must be finite or null`);
  return value;
}
function canonical2(value, path = "evidence") {
  if (value === null || value === void 0) return value ?? null;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError(`${path} contains NaN/Infinity`);
    return Object.is(value, -0) ? 0 : value;
  }
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (Array.isArray(value)) return value.map((item, index) => canonical2(item, `${path}[${index}]`));
  if (typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.keys(value).sort().map((key2) => [key2, canonical2(value[key2], `${path}.${key2}`)]));
  }
  throw new TypeError(`${path} must contain JSON-compatible values only`);
}
function deepFreeze5(value) {
  if (Array.isArray(value)) {
    value.forEach(deepFreeze5);
    return Object.freeze(value);
  }
  if (value && typeof value === "object") {
    Object.values(value).forEach(deepFreeze5);
    return Object.freeze(value);
  }
  return value;
}
function snapshot(value, path = "evidence") {
  return deepFreeze5(canonical2(value, path));
}
function clamp01(value) {
  return Math.max(0, Math.min(1, value));
}
function returnsFromTrades(trades, initialCapital) {
  return trades.map((trade) => Number.isFinite(trade.netReturnOnMargin) ? trade.netReturnOnMargin : Number.isFinite(trade.entryNotional) && trade.entryNotional > 0 ? trade.netPnl / trade.entryNotional : initialCapital > 0 && Number.isFinite(trade.netPnl) ? trade.netPnl / initialCapital : null).filter(Number.isFinite);
}
function sampleStd2(values) {
  if (values.length < 2) return null;
  const mean4 = values.reduce((sum, value) => sum + value, 0) / values.length;
  return Math.sqrt(values.reduce((sum, value) => sum + (value - mean4) ** 2, 0) / (values.length - 1));
}
function downsideDeviation(values) {
  const downside = values.filter((value) => value < 0);
  if (downside.length < 2) return null;
  return Math.sqrt(downside.reduce((sum, value) => sum + value ** 2, 0) / downside.length);
}
function truthPreservingMetrics(raw = {}) {
  const trades = Array.isArray(raw.trades) ? raw.trades : [];
  const tradeCount = Number.isSafeInteger(raw.totalTrades) ? raw.totalTrades : Number.isSafeInteger(raw.metrics?.tradeCount) ? raw.metrics.tradeCount : Number.isSafeInteger(raw.performance?.overall?.sampleCount) ? raw.performance.overall.sampleCount : trades.length;
  if (tradeCount === 0) return Object.freeze({ trades: 0, capital: finiteOrNull(raw.initialCapital ?? raw.metrics?.capital, "capital"), finalCapital: finiteOrNull(raw.finalCapital ?? raw.metrics?.finalCapital, "finalCapital"), return: null, winRate: null, profitFactor: null, expectancy: null, maximumDrawdown: null, sharpe: null, sortino: null, calmar: null, mfe: null, mae: null, exposure: null, turnover: null, averageHoldingPeriodMs: null, longShortDistribution: null, equityCurve: Object.freeze([]), exitReasons: Object.freeze({}), sampleState: "NO_SAMPLE" });
  const initialCapital = finiteOrNull(raw.initialCapital ?? raw.metrics?.capital, "capital");
  const totalReturn = finiteOrNull(raw.performance?.overall?.totalReturn ?? raw.metrics?.totalReturn ?? (Number.isFinite(raw.totalReturnPercent) ? raw.totalReturnPercent / 100 : null), "return");
  const maximumDrawdown = finiteOrNull(raw.performance?.overall?.maximumDrawdownPercent ?? raw.metrics?.maximumDrawdown ?? (Number.isFinite(raw.maximumDrawdownPercent) ? raw.maximumDrawdownPercent / 100 : null), "maximumDrawdown");
  const tradeReturns = returnsFromTrades(trades, initialCapital ?? 1);
  const standardDeviation = sampleStd2(tradeReturns);
  const meanReturn = tradeReturns.length ? tradeReturns.reduce((sum, value) => sum + value, 0) / tradeReturns.length : null;
  const downside = downsideDeviation(tradeReturns);
  const sharpe = finiteOrNull(raw.performance?.overall?.tradeSharpe ?? raw.metrics?.sharpe ?? (standardDeviation > 0 && meanReturn !== null ? meanReturn / standardDeviation * Math.sqrt(tradeReturns.length) : null), "sharpe");
  const sortino = finiteOrNull(raw.metrics?.sortino ?? (downside > 0 && meanReturn !== null ? meanReturn / downside * Math.sqrt(tradeReturns.length) : null), "sortino");
  const calmar = finiteOrNull(raw.metrics?.calmar ?? (maximumDrawdown > 0 && totalReturn !== null ? totalReturn / maximumDrawdown : null), "calmar");
  const mfeValues = trades.map((trade) => trade.maximumFavorableExcursion).filter(Number.isFinite);
  const maeValues = trades.map((trade) => trade.maximumAdverseExcursion).filter(Number.isFinite);
  const periods = raw.period && Number.isInteger(raw.period.startTime) && Number.isInteger(raw.period.endTime) ? raw.period : null;
  const holding = trades.map((trade) => Number.isInteger(trade.entryTime) && Number.isInteger(trade.exitTime) ? Math.max(0, trade.exitTime - trade.entryTime) : null).filter(Number.isFinite);
  const totalHolding = holding.reduce((sum, value) => sum + value, 0);
  const directions = { LONG: 0, SHORT: 0 };
  const exitReasons = {};
  for (const trade of trades) {
    if (String(trade.side).toLowerCase() === "short" || trade.action === "SHORT") directions.SHORT += 1;
    else directions.LONG += 1;
    const reason = String(trade.exitReason ?? "UNKNOWN");
    exitReasons[reason] = (exitReasons[reason] ?? 0) + 1;
  }
  const equityCurve = [];
  if (Number.isFinite(initialCapital)) equityCurve.push(Object.freeze({ timestamp: periods?.startTime ?? null, equity: initialCapital }));
  for (const trade of trades) if (Number.isFinite(trade.equityAfter)) equityCurve.push(Object.freeze({ timestamp: trade.exitTime ?? null, equity: trade.equityAfter }));
  return Object.freeze({
    trades: tradeCount,
    capital: initialCapital,
    finalCapital: finiteOrNull(raw.finalCapital ?? raw.performance?.overall?.finalCapital ?? raw.metrics?.finalCapital, "finalCapital"),
    return: totalReturn,
    winRate: finiteOrNull(raw.performance?.overall?.winRate ?? raw.metrics?.winRate ?? (Number.isFinite(raw.successRatePercent) ? raw.successRatePercent / 100 : null), "winRate"),
    profitFactor: finiteOrNull(raw.profitFactor ?? raw.performance?.overall?.profitFactor ?? raw.metrics?.profitFactor, "profitFactor"),
    expectancy: finiteOrNull(raw.expectancy ?? raw.performance?.overall?.expectancy ?? raw.metrics?.expectancy, "expectancy"),
    maximumDrawdown,
    sharpe,
    sortino,
    calmar,
    mfe: mfeValues.length ? mfeValues.reduce((sum, value) => sum + value, 0) / mfeValues.length : null,
    mae: maeValues.length ? maeValues.reduce((sum, value) => sum + value, 0) / maeValues.length : null,
    exposure: periods && periods.endTime > periods.startTime ? clamp01(totalHolding / (periods.endTime - periods.startTime)) : null,
    turnover: finiteOrNull(raw.performance?.overall?.turnover ?? raw.metrics?.turnover, "turnover"),
    averageHoldingPeriodMs: holding.length ? totalHolding / holding.length : null,
    longShortDistribution: Object.freeze({ long: directions.LONG, short: directions.SHORT, longRatio: directions.LONG / tradeCount, shortRatio: directions.SHORT / tradeCount }),
    equityCurve: Object.freeze(equityCurve),
    exitReasons: Object.freeze(exitReasons),
    sampleState: "MEASURED"
  });
}
function executionCostEvidence(raw, liquidityImpactEvidence) {
  const overall = raw.performance?.overall ?? {};
  const trades = Array.isArray(raw.trades) ? raw.trades : [];
  const sumCost = (key2) => {
    if (trades.length === 0 || trades.some((trade) => !Number.isFinite(trade.costs?.[key2]))) return null;
    return trades.reduce((sum, trade) => sum + trade.costs[key2], 0);
  };
  return Object.freeze({
    commission: { value: finiteOrNull(overall.feeCost, "commission"), evidenceId: "one-pass:trade-costs:fee" },
    spread: { value: finiteOrNull(overall.spreadCost, "spread"), evidenceId: "one-pass:trade-costs:spread" },
    slippage: { value: finiteOrNull(overall.slippageCost, "slippage"), evidenceId: "one-pass:trade-costs:slippage" },
    tax: { value: sumCost("tax"), evidenceId: "one-pass:trade-costs:tax" },
    funding: { value: sumCost("funding"), evidenceId: "one-pass:trade-costs:funding" },
    latency: { value: finiteOrNull(overall.latencyCost, "latency"), evidenceId: "one-pass:trade-costs:latency" },
    liquidityImpact: liquidityImpactEvidence == null ? null : snapshot(liquidityImpactEvidence, "liquidityImpactEvidence")
  });
}
function runOnePassCandidateBacktestV1({ formulaCandidate, generatedCandidate, datasetIdentity, backtestInput, executionParameters, signalEvaluator, evaluatorContract, period: requestedPeriod, finalHoldout = false, liquidityImpactEvidence = null } = {}) {
  assertFormulaCandidateV1(formulaCandidate);
  if (generatedCandidate?.formulaHash !== formulaCandidate.formulaHash || !HASH642.test(generatedCandidate?.parameterIdentity ?? "")) throw new Error("GENERATED_CANDIDATE_IDENTITY_INVALID");
  if (typeof signalEvaluator !== "function") throw new TypeError("trusted signalEvaluator is required");
  if (evaluatorContract?.source !== "CANONICAL_SAFE_DSL_INTERPRETER" || evaluatorContract?.arbitraryExecutableCodeAllowed !== false || evaluatorContract?.formulaHash !== formulaCandidate.formulaHash) throw new Error("TRUSTED_SAFE_DSL_EVALUATOR_CONTRACT_REQUIRED");
  const raw = finalHoldout ? runIndependentSignalFinalHoldout({ backtestInput, strategy: formulaCandidate.strategyFamily, strategyVersion: "FORMULA_CANDIDATE_V1", parameters: executionParameters, signalEvaluator, period: requestedPeriod }) : runIndependentSignalBacktest({ backtestInput, strategy: formulaCandidate.strategyFamily, strategyVersion: "FORMULA_CANDIDATE_V1", parameters: executionParameters, signalEvaluator, period: requestedPeriod });
  return Object.freeze({
    status: "PASS",
    canonicalBacktestOwner: "#690",
    executionEngine: finalHoldout ? "runIndependentSignalFinalHoldout" : "runIndependentSignalBacktest",
    executionEquivalent: true,
    formulaCandidateId: formulaCandidate.candidateId,
    strategyHash: formulaCandidate.formulaHash,
    parameterIdentity: generatedCandidate.parameterIdentity,
    datasetIdentity: requiredText(datasetIdentity, "datasetIdentity"),
    metrics: truthPreservingMetrics(raw),
    trades: raw.trades,
    performance: raw.performance,
    period: raw.period,
    costEvidence: executionCostEvidence(raw, liquidityImpactEvidence),
    safeguards: raw.safeguards,
    safety: safetyEnvelope()
  });
}

// src/services/trading-risk-engine.service.ts
var TRADING_RISK_POLICY = Object.freeze({
  riskWarningPercent: 0.5,
  maximumRiskPercent: 1,
  minimumRiskReward: 1,
  warningRiskReward: 1.5,
  dailyLossLimitPercent: 1,
  weeklyLossLimitPercent: 3,
  consecutiveLossLimit: 3,
  totalExposureMultiple: 3,
  sameDirectionExposureMultiple: 2,
  defaultMaintenanceMarginRate: 5e-3,
  minimumStopLiquidationBufferPercent: 0.5,
  maximumAdjustmentIterations: 1e3,
  cryptoFuturesAppMaximumLeverage: 10
});
var DATA_STATUSES = /* @__PURE__ */ new Set([
  "live",
  "delayed",
  "cached",
  "disconnected",
  "error",
  "insufficient"
]);
var unique = (values) => [...new Set(values)];
function finite5(value) {
  return typeof value === "number" && Number.isFinite(value);
}
function positiveOptional(value) {
  return value == null || finite5(value) && value > 0;
}
function nonNegativeOptional(value) {
  return value == null || finite5(value) && value >= 0;
}
function validPrecision(value) {
  return value == null || finite5(value) && Number.isInteger(value) && value >= 0 && value <= 12;
}
function decimalPlaces(value) {
  const text3 = value.toString().toLowerCase();
  if (text3.includes("e-")) return Math.min(12, Number(text3.split("e-")[1] ?? 0));
  return Math.min(12, text3.includes(".") ? text3.split(".")[1]?.length ?? 0 : 0);
}
function effectiveQuantityStep(quantityStep, quantityPrecision) {
  const precisionStep = quantityPrecision == null ? null : 10 ** -quantityPrecision;
  const candidates = [quantityStep, precisionStep].filter((value) => finite5(value) && value > 0);
  return candidates.length ? Math.max(...candidates) : null;
}
function floorQuantityToRules(value, quantityStep, quantityPrecision) {
  if (!finite5(value) || value <= 0) return 0;
  const step = effectiveQuantityStep(quantityStep, quantityPrecision);
  if (step == null) return value;
  const decimals = Math.min(
    12,
    Math.max(decimalPlaces(step), quantityPrecision ?? 0)
  );
  const scale = 10 ** decimals;
  const stepUnits = Math.max(1, Math.round(step * scale));
  const valueUnits = Math.floor(value * scale + 1e-9);
  const flooredUnits = Math.floor(valueUnits / stepUnits) * stepUnits;
  return Number((flooredUnits / scale).toFixed(decimals));
}
function baseResult(calculatedAt) {
  return {
    allowed: false,
    blockCodes: [],
    warnings: [],
    maximumRiskAmount: null,
    stopDistance: null,
    stopDistancePercent: null,
    rawQuantity: null,
    recommendedQuantity: null,
    notionalValue: null,
    requiredMargin: null,
    estimatedEntryFee: null,
    estimatedExitFeeAtStop: null,
    estimatedSlippageCost: null,
    estimatedFundingCost: null,
    estimatedMaximumLoss: null,
    actualRiskPercent: null,
    estimatedProfit1: null,
    estimatedProfit2: null,
    riskReward1: null,
    riskReward2: null,
    breakEvenPrice: null,
    estimatedLiquidationPrice: null,
    stopToLiquidationDistancePercent: null,
    effectiveQuantityStep: null,
    appMaximumLeverage: null,
    exchangeMaximumLeverage: null,
    calculatedAt
  };
}
function addBlock(blocks, code) {
  if (!blocks.includes(code)) blocks.push(code);
}
function validateRiskEngineInput(input) {
  const blocks = [];
  if (!finite5(input.accountBalance) || input.accountBalance <= 0) {
    addBlock(blocks, "INVALID_ACCOUNT_BALANCE");
  }
  if (!finite5(input.entryPrice) || input.entryPrice <= 0) {
    addBlock(blocks, "INVALID_ENTRY_PRICE");
  }
  if (!finite5(input.leverage) || input.leverage < 1) {
    addBlock(blocks, "INVALID_LEVERAGE");
  }
  if (!finite5(input.riskPercent) || input.riskPercent <= 0 || input.riskPercent > TRADING_RISK_POLICY.maximumRiskPercent) {
    addBlock(blocks, "INVALID_RISK_PERCENT");
  }
  if (!finite5(input.stopLossPrice) || input.stopLossPrice <= 0) {
    addBlock(blocks, "INVALID_STOP_LOSS");
  } else if (input.side === "long" && input.stopLossPrice >= input.entryPrice || input.side === "short" && input.stopLossPrice <= input.entryPrice) {
    addBlock(blocks, "INVALID_STOP_LOSS");
  }
  for (const target of [input.targetPrice1, input.targetPrice2]) {
    if (target == null) continue;
    if (!finite5(target) || target <= 0 || input.side === "long" && target <= input.entryPrice || input.side === "short" && target >= input.entryPrice) {
      addBlock(blocks, "INVALID_TARGET_PRICE");
    }
  }
  const costRates = [
    input.entryFeeRate,
    input.exitFeeRate,
    input.slippageRate,
    input.estimatedFundingRate
  ];
  if (costRates.some((value) => !finite5(value)) || costRates.slice(0, 3).some((value) => value < 0)) {
    addBlock(blocks, "INVALID_COST_RATE");
  }
  if (!positiveOptional(input.quantityStep) || !validPrecision(input.quantityPrecision)) {
    addBlock(blocks, "MINIMUM_QUANTITY");
  }
  if (!positiveOptional(input.minimumQuantity)) addBlock(blocks, "MINIMUM_QUANTITY");
  if (!positiveOptional(input.minimumNotional)) addBlock(blocks, "MINIMUM_NOTIONAL");
  if (!positiveOptional(input.maximumLeverage) || !positiveOptional(input.appMaximumLeverage)) {
    addBlock(blocks, "INVALID_LEVERAGE");
  }
  if (input.contractRulesStatus != null && !DATA_STATUSES.has(input.contractRulesStatus)) {
    addBlock(blocks, "CONTRACT_RULES_NOT_LIVE");
  }
  if (!nonNegativeOptional(input.openExposure) || !nonNegativeOptional(input.sameDirectionExposure)) {
    addBlock(blocks, "EXPOSURE_LIMIT");
  }
  if (!nonNegativeOptional(input.consecutiveLosses)) {
    addBlock(blocks, "CONSECUTIVE_LOSS_LIMIT");
  }
  if (input.dailyRealizedPnl != null && !finite5(input.dailyRealizedPnl)) {
    addBlock(blocks, "DAILY_LOSS_LIMIT");
  }
  if (input.weeklyRealizedPnl != null && !finite5(input.weeklyRealizedPnl)) {
    addBlock(blocks, "WEEKLY_LOSS_LIMIT");
  }
  return blocks;
}
function calculateBreakEven(input) {
  const entryCostRate = input.entryFeeRate + input.slippageRate;
  const exitCostRate = input.exitFeeRate + input.slippageRate;
  if (input.side === "long") {
    const denominator2 = 1 - exitCostRate;
    if (!(denominator2 > 0)) return null;
    const value2 = input.entryPrice * (1 + entryCostRate) / denominator2;
    return Number.isFinite(value2) && value2 > 0 ? value2 : null;
  }
  const denominator = 1 + exitCostRate;
  if (!(denominator > 0)) return null;
  const value = input.entryPrice * (1 - entryCostRate) / denominator;
  return Number.isFinite(value) && value > 0 ? value : null;
}
function calculateTargetProfit(input, quantity, target, entryFee, fundingCost) {
  if (target == null || !finite5(target) || !(quantity > 0)) return null;
  const gross = input.side === "long" ? (target - input.entryPrice) * quantity : (input.entryPrice - target) * quantity;
  const exitFee = target * quantity * input.exitFeeRate;
  const slippage = (input.entryPrice + target) * quantity * input.slippageRate;
  const profit = gross - entryFee - exitFee - slippage - fundingCost;
  return Number.isFinite(profit) ? profit : null;
}
function liquidationPreview(input) {
  if (input.market !== "crypto-futures") {
    return { price: null, bufferPercent: null, assumedMaintenance: false };
  }
  const suppliedMaintenance = input.maintenanceMarginRate;
  const maintenanceRate = suppliedMaintenance != null && finite5(suppliedMaintenance) && suppliedMaintenance >= 0 && suppliedMaintenance < 1 ? suppliedMaintenance : TRADING_RISK_POLICY.defaultMaintenanceMarginRate;
  const raw = input.side === "long" ? input.entryPrice * (1 - 1 / input.leverage + maintenanceRate) : input.entryPrice * (1 + 1 / input.leverage - maintenanceRate);
  const price = Number.isFinite(raw) ? Math.max(0, raw) : null;
  if (price == null) return { price: null, bufferPercent: null, assumedMaintenance: suppliedMaintenance == null };
  const favorableBuffer = input.side === "long" ? input.stopLossPrice - price : price - input.stopLossPrice;
  const bufferPercent = favorableBuffer / input.entryPrice * 100;
  return {
    price,
    bufferPercent: Number.isFinite(bufferPercent) ? bufferPercent : null,
    assumedMaintenance: suppliedMaintenance == null
  };
}
function calculateTradingRisk(input, now = /* @__PURE__ */ new Date()) {
  const result = baseResult(now.toISOString());
  const blocks = validateRiskEngineInput(input);
  const warnings = [];
  const fatalInputBlocks = [
    "INVALID_ACCOUNT_BALANCE",
    "INVALID_ENTRY_PRICE",
    "INVALID_STOP_LOSS",
    "INVALID_TARGET_PRICE",
    "INVALID_LEVERAGE",
    "INVALID_RISK_PERCENT",
    "INVALID_COST_RATE"
  ];
  if (blocks.some((code) => fatalInputBlocks.includes(code))) {
    result.blockCodes = unique(blocks);
    result.warnings = ["\uC785\uB825\uAC12\uC744 \uC218\uC815\uD55C \uB4A4 \uB2E4\uC2DC \uACC4\uC0B0\uD558\uC138\uC694."];
    return result;
  }
  const appMaximumLeverage = input.market === "crypto-futures" ? input.appMaximumLeverage ?? TRADING_RISK_POLICY.cryptoFuturesAppMaximumLeverage : input.appMaximumLeverage ?? null;
  result.appMaximumLeverage = appMaximumLeverage;
  result.exchangeMaximumLeverage = input.maximumLeverage ?? null;
  if (appMaximumLeverage != null && input.leverage > appMaximumLeverage) {
    addBlock(blocks, "LEVERAGE_EXCEEDS_APP_LIMIT");
  }
  if (input.maximumLeverage != null && input.leverage > input.maximumLeverage) {
    addBlock(blocks, "LEVERAGE_EXCEEDS_EXCHANGE_LIMIT");
  }
  if (input.contractRulesStatus != null && input.contractRulesStatus !== "live") {
    addBlock(blocks, "CONTRACT_RULES_NOT_LIVE");
    warnings.push(
      input.contractRulesStatus === "cached" ? "\uCE90\uC2DC \uACC4\uC57D \uADDC\uCE59\uC740 \uD655\uC778\uC6A9\uC73C\uB85C\uB9CC \uC0AC\uC6A9\uD558\uBA70 \uC9C4\uC785 \uAC00\uB2A5 \uD310\uC815\uC740 \uCC28\uB2E8\uD569\uB2C8\uB2E4." : `\uACC4\uC57D \uADDC\uCE59 \uC0C1\uD0DC\uAC00 ${input.contractRulesStatus}\uC774\uBBC0\uB85C \uC9C4\uC785 \uAC00\uB2A5 \uD310\uC815\uC744 \uCC28\uB2E8\uD569\uB2C8\uB2E4.`
    );
  }
  const maximumRiskAmount = input.accountBalance * (input.riskPercent / 100);
  const stopDistance = input.side === "long" ? input.entryPrice - input.stopLossPrice : input.stopLossPrice - input.entryPrice;
  const stopDistancePercent = stopDistance / input.entryPrice * 100;
  const perUnitEntryFee = input.entryPrice * input.entryFeeRate;
  const perUnitExitFee = input.stopLossPrice * input.exitFeeRate;
  const perUnitSlippage = (input.entryPrice + input.stopLossPrice) * input.slippageRate;
  const perUnitFunding = input.entryPrice * Math.abs(input.estimatedFundingRate);
  const perUnitMaximumLoss = stopDistance + perUnitEntryFee + perUnitExitFee + perUnitSlippage + perUnitFunding;
  result.maximumRiskAmount = maximumRiskAmount;
  result.stopDistance = stopDistance;
  result.stopDistancePercent = stopDistancePercent;
  if (!(perUnitMaximumLoss > 0) || !Number.isFinite(perUnitMaximumLoss)) {
    addBlock(blocks, "INVALID_STOP_LOSS");
    result.blockCodes = unique(blocks);
    result.warnings = ["\uC218\uB7C9\uB2F9 \uCD1D \uC190\uC2E4 \uBE44\uC6A9\uC744 \uACC4\uC0B0\uD560 \uC218 \uC5C6\uC2B5\uB2C8\uB2E4."];
    return result;
  }
  const rawQuantity = maximumRiskAmount / perUnitMaximumLoss;
  const step = effectiveQuantityStep(input.quantityStep, input.quantityPrecision);
  result.effectiveQuantityStep = step;
  let recommendedQuantity = floorQuantityToRules(
    rawQuantity,
    input.quantityStep,
    input.quantityPrecision
  );
  const costsFor = (quantity) => {
    const notional = input.entryPrice * quantity;
    const entryFee = notional * input.entryFeeRate;
    const exitFee = input.stopLossPrice * quantity * input.exitFeeRate;
    const slippage = (input.entryPrice + input.stopLossPrice) * quantity * input.slippageRate;
    const funding = notional * Math.abs(input.estimatedFundingRate);
    const maximumLoss = stopDistance * quantity + entryFee + exitFee + slippage + funding;
    return { notional, entryFee, exitFee, slippage, funding, maximumLoss };
  };
  let costs = costsFor(recommendedQuantity);
  const tolerance = Math.max(1e-10, maximumRiskAmount * 1e-12);
  let iterations = 0;
  while (step != null && recommendedQuantity > 0 && costs.maximumLoss > maximumRiskAmount + tolerance && iterations < TRADING_RISK_POLICY.maximumAdjustmentIterations) {
    recommendedQuantity = floorQuantityToRules(
      recommendedQuantity - step,
      step,
      input.quantityPrecision
    );
    costs = costsFor(recommendedQuantity);
    iterations += 1;
  }
  if (step == null && costs.maximumLoss > maximumRiskAmount + tolerance) {
    recommendedQuantity = rawQuantity * (maximumRiskAmount / costs.maximumLoss) * (1 - 1e-12);
    costs = costsFor(recommendedQuantity);
  }
  result.rawQuantity = Number.isFinite(rawQuantity) ? rawQuantity : null;
  result.recommendedQuantity = Number.isFinite(recommendedQuantity) ? recommendedQuantity : null;
  result.notionalValue = Number.isFinite(costs.notional) ? costs.notional : null;
  result.requiredMargin = Number.isFinite(costs.notional / input.leverage) ? costs.notional / input.leverage : null;
  result.estimatedEntryFee = Number.isFinite(costs.entryFee) ? costs.entryFee : null;
  result.estimatedExitFeeAtStop = Number.isFinite(costs.exitFee) ? costs.exitFee : null;
  result.estimatedSlippageCost = Number.isFinite(costs.slippage) ? costs.slippage : null;
  result.estimatedFundingCost = Number.isFinite(costs.funding) ? costs.funding : null;
  result.estimatedMaximumLoss = Number.isFinite(costs.maximumLoss) ? costs.maximumLoss : null;
  result.actualRiskPercent = Number.isFinite(costs.maximumLoss / input.accountBalance * 100) ? costs.maximumLoss / input.accountBalance * 100 : null;
  if (input.riskPercent > TRADING_RISK_POLICY.riskWarningPercent) {
    warnings.push(
      `1\uD68C \uD5C8\uC6A9 \uC704\uD5D8\uB960 ${input.riskPercent}%\uB294 \uAD8C\uC7A5 \uACBD\uACE0 \uAE30\uC900 ${TRADING_RISK_POLICY.riskWarningPercent}%\uB97C \uCD08\uACFC\uD569\uB2C8\uB2E4.`
    );
  }
  if (input.quantityStep == null || input.minimumQuantity == null || input.minimumNotional == null) {
    warnings.push("\uAC70\uB798\uC18C \uCD5C\uC18C \uC8FC\uBB38 \uADDC\uCE59\uC744 \uD655\uC778\uD560 \uC218 \uC5C6\uC2B5\uB2C8\uB2E4.");
  }
  if (input.minimumQuantity != null && recommendedQuantity < input.minimumQuantity) {
    addBlock(blocks, "MINIMUM_QUANTITY");
  }
  if (input.minimumNotional != null && costs.notional < input.minimumNotional) {
    addBlock(blocks, "MINIMUM_NOTIONAL");
  }
  const dailyPnl = input.dailyRealizedPnl ?? 0;
  const weeklyPnl = input.weeklyRealizedPnl ?? 0;
  const dailyLimitAmount = input.accountBalance * TRADING_RISK_POLICY.dailyLossLimitPercent / 100;
  const weeklyLimitAmount = input.accountBalance * TRADING_RISK_POLICY.weeklyLossLimitPercent / 100;
  if (dailyPnl <= -dailyLimitAmount) addBlock(blocks, "DAILY_LOSS_LIMIT");
  if (weeklyPnl <= -weeklyLimitAmount) addBlock(blocks, "WEEKLY_LOSS_LIMIT");
  if ((input.consecutiveLosses ?? 0) >= TRADING_RISK_POLICY.consecutiveLossLimit) {
    addBlock(blocks, "CONSECUTIVE_LOSS_LIMIT");
  }
  const totalExposure = (input.openExposure ?? 0) + costs.notional;
  const directionExposure = (input.sameDirectionExposure ?? 0) + costs.notional;
  if (totalExposure > input.accountBalance * TRADING_RISK_POLICY.totalExposureMultiple || directionExposure > input.accountBalance * TRADING_RISK_POLICY.sameDirectionExposureMultiple) {
    addBlock(blocks, "EXPOSURE_LIMIT");
  }
  const dataStatus = input.dataStatus ?? "insufficient";
  if (dataStatus !== "live") {
    addBlock(blocks, "DATA_NOT_LIVE");
    warnings.push(
      dataStatus === "cached" ? "\uCE90\uC2DC \uB370\uC774\uD130\uB294 \uD655\uC778\uC6A9\uC73C\uB85C\uB9CC \uC0AC\uC6A9\uD558\uBA70 \uC9C4\uC785 \uAC00\uB2A5 \uD310\uC815\uC740 \uCC28\uB2E8\uD569\uB2C8\uB2E4." : `\uB370\uC774\uD130 \uC0C1\uD0DC\uAC00 ${dataStatus}\uC774\uBBC0\uB85C \uC9C4\uC785 \uAC00\uB2A5 \uD310\uC815\uC744 \uCC28\uB2E8\uD569\uB2C8\uB2E4.`
    );
  }
  if (input.estimatedFundingRate !== 0) {
    const positive6 = input.estimatedFundingRate > 0;
    const likelyPays = positive6 && input.side === "long" || !positive6 && input.side === "short";
    warnings.push(
      `${positive6 ? "\uC591(+)" : "\uC74C(-)"} \uD380\uB529 \uAE30\uC900\uC73C\uB85C ${input.side === "long" ? "\uB871" : "\uC20F"} \uD3EC\uC9C0\uC158\uC740 ${likelyPays ? "\uC9C0\uAE09 \uAC00\uB2A5\uC131" : "\uC218\uCDE8 \uAC00\uB2A5\uC131"}\uC774 \uC788\uC73C\uB098, \uCD5C\uB300 \uC190\uC2E4 \uACC4\uC0B0\uC5D0\uC11C\uB294 \uBCF4\uC218\uC801\uC73C\uB85C \uBE44\uC6A9\uC73C\uB85C \uBC18\uC601\uD588\uC2B5\uB2C8\uB2E4.`
    );
  }
  const profit1 = calculateTargetProfit(
    input,
    recommendedQuantity,
    input.targetPrice1,
    costs.entryFee,
    costs.funding
  );
  const profit2 = calculateTargetProfit(
    input,
    recommendedQuantity,
    input.targetPrice2,
    costs.entryFee,
    costs.funding
  );
  result.estimatedProfit1 = profit1;
  result.estimatedProfit2 = profit2;
  result.riskReward1 = profit1 != null && costs.maximumLoss > 0 ? profit1 / costs.maximumLoss : null;
  result.riskReward2 = profit2 != null && costs.maximumLoss > 0 ? profit2 / costs.maximumLoss : null;
  const primaryRiskReward = result.riskReward1 ?? result.riskReward2;
  if (primaryRiskReward == null) {
    warnings.push("\uBAA9\uD45C\uAC00\uAC00 \uC5C6\uC5B4 \uC190\uC775\uBE44 \uAE30\uBC18 \uC9C4\uC785 \uD310\uC815\uC740 \uC801\uC6A9\uD558\uC9C0 \uC54A\uC558\uC2B5\uB2C8\uB2E4.");
  } else if (primaryRiskReward < TRADING_RISK_POLICY.minimumRiskReward) {
    addBlock(blocks, "RISK_REWARD_TOO_LOW");
  } else if (primaryRiskReward < TRADING_RISK_POLICY.warningRiskReward) {
    warnings.push(
      `\uC190\uC775\uBE44 ${primaryRiskReward.toFixed(2)}\uB294 \uAC15\uD55C \uACBD\uACE0 \uAD6C\uAC04(1.0 \uC774\uC0C1 1.5 \uBBF8\uB9CC)\uC785\uB2C8\uB2E4.`
    );
  }
  const breakEvenPrice = calculateBreakEven(input);
  result.breakEvenPrice = breakEvenPrice;
  if (breakEvenPrice == null) warnings.push("\uC218\uC218\uB8CC\uC640 \uC2AC\uB9AC\uD53C\uC9C0\uB97C \uBC18\uC601\uD55C \uC190\uC775\uBD84\uAE30 \uAC00\uACA9\uC744 \uACC4\uC0B0\uD560 \uC218 \uC5C6\uC2B5\uB2C8\uB2E4.");
  const liquidation = liquidationPreview(input);
  result.estimatedLiquidationPrice = liquidation.price;
  result.stopToLiquidationDistancePercent = liquidation.bufferPercent;
  if (input.market === "crypto-futures") {
    warnings.push("\uC2E4\uC81C \uCCAD\uC0B0\uAC00\uACA9\uC740 \uAC70\uB798\uC18C \uC720\uC9C0\uC99D\uAC70\uAE08, \uACC4\uC815 \uBAA8\uB4DC \uBC0F \uD3EC\uC9C0\uC158 \uC0C1\uD0DC\uC5D0 \uB530\uB77C \uB2EC\uB77C\uC9C8 \uC218 \uC788\uC2B5\uB2C8\uB2E4.");
    if (liquidation.assumedMaintenance) {
      warnings.push(
        `\uC720\uC9C0\uC99D\uAC70\uAE08\uB960 \uC815\uBCF4\uAC00 \uC5C6\uC5B4 ${(TRADING_RISK_POLICY.defaultMaintenanceMarginRate * 100).toFixed(2)}%\uB97C \uC801\uC6A9\uD55C \uB2E8\uC21C \uADFC\uC0AC\uC785\uB2C8\uB2E4.`
      );
    }
    if (liquidation.bufferPercent == null || liquidation.bufferPercent < TRADING_RISK_POLICY.minimumStopLiquidationBufferPercent) {
      addBlock(blocks, "LIQUIDATION_TOO_CLOSE");
    }
  }
  if (result.estimatedMaximumLoss == null || result.maximumRiskAmount == null || result.estimatedMaximumLoss > result.maximumRiskAmount + tolerance) {
    addBlock(blocks, "INVALID_STOP_LOSS");
    warnings.push("\uCD5C\uC885 \uC218\uB7C9\uC758 \uC608\uC0C1 \uCD5C\uB300\uC190\uC2E4\uC774 \uD5C8\uC6A9 \uC190\uC2E4\uC561 \uC774\uB0B4\uC778\uC9C0 \uD655\uC778\uD560 \uC218 \uC5C6\uC2B5\uB2C8\uB2E4.");
  }
  result.blockCodes = unique(blocks);
  result.warnings = unique(warnings);
  result.allowed = result.blockCodes.length === 0;
  return result;
}

// src/services/paper-trading-state-snapshot.service.ts
import { createHash as createHash9 } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";

// src/services/paper-trading-core.service.ts
var PaperTradingError = class extends Error {
  constructor(code, message, statusCode = 400) {
    super(message);
    this.code = code;
    this.statusCode = statusCode;
    this.name = "PaperTradingError";
  }
};
var CONTRACT_FRESHNESS_MS = 20 * 6e4;
var finite6 = (value) => typeof value === "number" && Number.isFinite(value);
function validateState(state) {
  if (!state || state.schemaVersion !== 1 || !state.account) {
    throw new PaperTradingError("INVALID_PAPER_STATE", "\uBAA8\uC758\uAC70\uB798 \uC0C1\uD0DC \uD615\uC2DD\uC774 \uC62C\uBC14\uB974\uC9C0 \uC54A\uC2B5\uB2C8\uB2E4.");
  }
  const accountNumbers = [
    state.account.initialBalance,
    state.account.cashBalance,
    state.account.realizedPnl,
    state.account.unrealizedPnl,
    state.account.equity,
    state.account.usedMargin,
    state.account.availableMargin
  ];
  if (accountNumbers.some((value) => !finite6(value)) || !(state.account.initialBalance > 0)) {
    throw new PaperTradingError("INVALID_PAPER_STATE", "\uBAA8\uC758\uACC4\uC88C \uACC4\uC0B0\uAC12\uC774 \uC62C\uBC14\uB974\uC9C0 \uC54A\uC2B5\uB2C8\uB2E4.");
  }
  if (!Array.isArray(state.orders) || !Array.isArray(state.positions) || !Array.isArray(state.fills) || !Array.isArray(state.journal)) {
    throw new PaperTradingError("INVALID_PAPER_STATE", "\uBAA8\uC758\uAC70\uB798 \uBAA9\uB85D \uD615\uC2DD\uC774 \uC62C\uBC14\uB974\uC9C0 \uC54A\uC2B5\uB2C8\uB2E4.");
  }
}

// src/services/paper-trading-state-snapshot.service.ts
var PAPER_TRADING_STATE_SNAPSHOT_VERSION = "paper-trading-state-snapshot-v2";
function finite7(value) {
  return typeof value === "number" && Number.isFinite(value);
}
function nonEmpty2(value) {
  return typeof value === "string" && value.trim().length > 0;
}
function immutableSha(value) {
  return typeof value === "string" && /^[0-9a-f]{40}$/u.test(value);
}
function sha256Digest(value) {
  return typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
}
function canonicalMarket(value) {
  return typeof value === "string" && /^[A-Z][A-Z0-9_]{1,39}$/u.test(value);
}
function canonicalCurrency(value) {
  return typeof value === "string" && /^[A-Z][A-Z0-9]{1,11}$/u.test(value);
}
function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}
function deepFreeze6(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const nested of Object.values(value)) deepFreeze6(nested);
  }
  return value;
}
function canonicalJson2(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson2).join(",")}]`;
  if (value && typeof value === "object") {
    const object2 = value;
    return `{${Object.keys(object2).sort().map((key2) => `${JSON.stringify(key2)}:${canonicalJson2(object2[key2])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}
function stateDigest(state) {
  return createHash9("sha256").update(canonicalJson2(state)).digest("hex");
}
function assertSnapshotState(state, nowMs, maximumAgeMs) {
  validateState(state);
  if (!nonEmpty2(state.account.id)) throw new Error("PAPER_STATE_ACCOUNT_ID_REQUIRED");
  if (!finite7(state.account.equity) || state.account.equity <= 0) {
    throw new Error("PAPER_STATE_EQUITY_REQUIRED");
  }
  if (!state.riskState || [
    state.riskState.dailyRealizedPnl,
    state.riskState.weeklyRealizedPnl,
    state.riskState.consecutiveLosses
  ].some((value) => !finite7(value))) {
    throw new Error("PAPER_STATE_RISK_STATE_REQUIRED");
  }
  if (!Array.isArray(state.processedEventIds)) throw new Error("PAPER_STATE_EVENT_IDS_REQUIRED");
  for (const position of state.positions) {
    if (!finite7(position.notionalValue) || position.notionalValue < 0) {
      throw new Error("PAPER_STATE_POSITION_EXPOSURE_REQUIRED");
    }
  }
  const stateUpdatedAtMs = Date.parse(state.updatedAt);
  if (!finite7(stateUpdatedAtMs) || stateUpdatedAtMs <= 0 || stateUpdatedAtMs > nowMs) {
    throw new Error("PAPER_STATE_TIMESTAMP_INVALID");
  }
  if (nowMs - stateUpdatedAtMs > maximumAgeMs) throw new Error("PAPER_STATE_STALE");
  return stateUpdatedAtMs;
}
function createImmutablePaperTradingStateSnapshot({
  state,
  sourceOwner,
  sourceSha,
  market,
  currency,
  provenance,
  publisherAccountIdSha256,
  observedAtMs = Date.now(),
  maximumAgeMs = 3e4
}) {
  if (!finite7(observedAtMs) || observedAtMs <= 0) throw new Error("PAPER_STATE_OBSERVED_AT_INVALID");
  if (!finite7(maximumAgeMs) || maximumAgeMs <= 0) throw new Error("PAPER_STATE_MAXIMUM_AGE_INVALID");
  if (!nonEmpty2(sourceOwner)) throw new Error("PAPER_STATE_SOURCE_OWNER_REQUIRED");
  if (!immutableSha(sourceSha)) throw new Error("PAPER_STATE_SOURCE_SHA_REQUIRED");
  if (!canonicalMarket(market)) throw new Error("PAPER_STATE_MARKET_REQUIRED");
  if (!canonicalCurrency(currency)) throw new Error("PAPER_STATE_CURRENCY_REQUIRED");
  if (!sha256Digest(publisherAccountIdSha256)) {
    throw new Error("PAPER_STATE_PUBLISHER_ACCOUNT_BINDING_REQUIRED");
  }
  if (!Array.isArray(provenance) || provenance.length === 0 || provenance.some((value) => !nonEmpty2(value))) {
    throw new Error("PAPER_STATE_PROVENANCE_REQUIRED");
  }
  const clonedState = cloneJson(state);
  const stateUpdatedAtMs = assertSnapshotState(clonedState, observedAtMs, maximumAgeMs);
  const openPositionCount = clonedState.positions.filter((position) => position.status !== "closed").length;
  return deepFreeze6({
    schemaVersion: PAPER_TRADING_STATE_SNAPSHOT_VERSION,
    paperStateSchemaVersion: clonedState.schemaVersion,
    sourceOwner: sourceOwner.trim(),
    sourceSha,
    market,
    currency,
    provenance: [...provenance],
    publisherAccountIdSha256,
    observedAtMs,
    stateUpdatedAtMs,
    maximumAgeMs,
    accountId: clonedState.account.id,
    equity: clonedState.account.equity,
    openPositionCount,
    stateDigestSha256: stateDigest(clonedState),
    state: clonedState,
    immutable: true,
    executionAuthority: "NONE",
    privateApiAllowed: false,
    liveTrading: false,
    financialMutationAllowed: false
  });
}
function validateImmutablePaperTradingStateSnapshot(value, nowMs = Date.now()) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("PAPER_STATE_SNAPSHOT_REQUIRED");
  }
  const snapshot2 = cloneJson(value);
  if (snapshot2.schemaVersion !== PAPER_TRADING_STATE_SNAPSHOT_VERSION || snapshot2.paperStateSchemaVersion !== 1 || snapshot2.immutable !== true || snapshot2.executionAuthority !== "NONE" || snapshot2.privateApiAllowed !== false || snapshot2.liveTrading !== false || snapshot2.financialMutationAllowed !== false) {
    throw new Error("PAPER_STATE_SNAPSHOT_CONTRACT_INVALID");
  }
  const rebuilt = createImmutablePaperTradingStateSnapshot({
    state: snapshot2.state,
    sourceOwner: snapshot2.sourceOwner,
    sourceSha: snapshot2.sourceSha,
    market: snapshot2.market,
    currency: snapshot2.currency,
    provenance: snapshot2.provenance,
    publisherAccountIdSha256: snapshot2.publisherAccountIdSha256,
    observedAtMs: snapshot2.observedAtMs,
    maximumAgeMs: snapshot2.maximumAgeMs
  });
  if (!finite7(nowMs) || nowMs < rebuilt.observedAtMs || nowMs - rebuilt.stateUpdatedAtMs > rebuilt.maximumAgeMs) {
    throw new Error("PAPER_STATE_SNAPSHOT_STALE_OR_FUTURE");
  }
  if (snapshot2.stateUpdatedAtMs !== rebuilt.stateUpdatedAtMs || snapshot2.accountId !== rebuilt.accountId || snapshot2.equity !== rebuilt.equity || snapshot2.openPositionCount !== rebuilt.openPositionCount || snapshot2.stateDigestSha256 !== rebuilt.stateDigestSha256) {
    throw new Error("PAPER_STATE_SNAPSHOT_DIGEST_MISMATCH");
  }
  return rebuilt;
}

// src/services/authoritative-paper-risk-sizing-source.service.ts
var AUTHORITATIVE_PAPER_RISK_SIZING_SOURCE_VERSION = "authoritative-paper-risk-sizing-source-v1";
function record(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}
function finite8(value) {
  return typeof value === "number" && Number.isFinite(value);
}
function positive3(value) {
  return finite8(value) && value > 0;
}
function nonNegative(value) {
  return finite8(value) && value >= 0;
}
function nonEmpty3(value) {
  return typeof value === "string" && value.trim().length > 0;
}
function exactSha2(value) {
  return typeof value === "string" && /^[0-9a-f]{40}$/u.test(value);
}
function normalizeSymbol(value) {
  if (!nonEmpty3(value)) return null;
  const symbol = value.trim().toUpperCase();
  return /^[A-Z0-9._:-]{1,40}$/u.test(symbol) ? symbol : null;
}
function fresh(observedAtMs, maximumAgeMs, nowMs) {
  return positive3(observedAtMs) && positive3(maximumAgeMs) && observedAtMs <= nowMs && nowMs - observedAtMs <= maximumAgeMs;
}
function nonEmptyStrings(value) {
  return Array.isArray(value) && value.length > 0 && value.every(nonEmpty3);
}
function deepFreeze7(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze7(child);
  }
  return value;
}
function marketSupported(value) {
  return value === "KR_STOCK" || value === "US_STOCK" || value === "CRYPTO_SPOT" || value === "CRYPTO_FUTURES";
}
function sideSupported(market, side) {
  if (side !== "LONG" && side !== "SHORT") return false;
  return market === "CRYPTO_FUTURES" || side === "LONG";
}
function tradingRiskMarket(market) {
  if (market === "CRYPTO_FUTURES") return "crypto-futures";
  if (market === "CRYPTO_SPOT") return "crypto-spot";
  return "stock";
}
function toPaperSide(side) {
  return side === "LONG" ? "long" : "short";
}
function blankEvidence(input, nowMs, status, blockers, partial = {}) {
  const market = marketSupported(input.market) ? input.market : null;
  const symbol = normalizeSymbol(input.symbol);
  const side = input.side === "LONG" || input.side === "SHORT" ? input.side : null;
  return deepFreeze7({
    schemaVersion: AUTHORITATIVE_PAPER_RISK_SIZING_SOURCE_VERSION,
    status,
    source: "GENERIC_AUTHORITATIVE_PAPER_RISK_SIZING",
    provenance: [],
    generatedAt: new Date(nowMs).toISOString(),
    observedAtMs: null,
    market,
    symbol,
    strategyScope: nonEmpty3(input.strategyScope) ? input.strategyScope.trim() : null,
    side,
    researchCodeSha: exactSha2(input.researchCodeSha) ? input.researchCodeSha : null,
    paperStateSourceSha: exactSha2(input.paperStateSourceSha) ? input.paperStateSourceSha : null,
    paperAccountId: nonEmpty3(input.paperAccountId) ? input.paperAccountId.trim() : null,
    equity: null,
    riskPercent: null,
    requestedLeverage: null,
    effectiveLeverage: null,
    marginMode: null,
    policyId: null,
    policyVersion: null,
    contractRuleVersion: null,
    entryPrice: null,
    stopLossPrice: null,
    rawQuantity: null,
    roundedQuantity: null,
    targetQuantity: null,
    estimatedNotional: null,
    riskAmount: null,
    valid: false,
    eligible: false,
    blockers: [...new Set(blockers)],
    blockedReason: blockers[0] ?? null,
    riskEngineResult: null,
    executionAuthority: "NONE",
    privateApiAllowed: false,
    liveTrading: false,
    financialMutationAllowed: false,
    privateProviderCallCount: 0,
    realOrderSideEffectCount: 0,
    ...partial
  });
}
function validatePolicy(value, input, nowMs) {
  const blockers = [];
  const object2 = record(value);
  if (!object2) return { policy: null, blockers: ["RISK_POLICY_MISSING"] };
  if (object2.schemaVersion !== "authoritative-paper-generic-risk-policy-evidence-v1") blockers.push("RISK_POLICY_SCHEMA_INVALID");
  if (!nonEmpty3(object2.policyId)) blockers.push("RISK_POLICY_ID_MISSING");
  if (!nonEmpty3(object2.policyVersion)) blockers.push("RISK_POLICY_VERSION_MISSING");
  if (!nonEmpty3(object2.source)) blockers.push("RISK_POLICY_SOURCE_MISSING");
  if (!nonEmptyStrings(object2.provenance)) blockers.push("RISK_POLICY_PROVENANCE_MISSING");
  if (!fresh(Number(object2.observedAtMs), Number(object2.maximumAgeMs), nowMs)) blockers.push("RISK_POLICY_STALE_OR_INVALID");
  if (!exactSha2(object2.researchCodeSha) || object2.researchCodeSha !== input.researchCodeSha) blockers.push("RISK_POLICY_RESEARCH_SHA_MISMATCH");
  if (!Array.isArray(object2.marketScopes) || !object2.marketScopes.includes(input.market)) blockers.push("RISK_POLICY_WRONG_MARKET_SCOPE");
  if (!Array.isArray(object2.strategyScopes) || !object2.strategyScopes.includes(input.strategyScope)) blockers.push("RISK_POLICY_WRONG_STRATEGY_SCOPE");
  const symbolScopes = object2.symbolScopes;
  if (symbolScopes !== "*" && (!Array.isArray(symbolScopes) || !symbolScopes.map(normalizeSymbol).includes(input.symbol))) {
    blockers.push("RISK_POLICY_WRONG_SYMBOL_SCOPE");
  }
  if (!positive3(object2.riskPercent) || object2.riskPercent > TRADING_RISK_POLICY.maximumRiskPercent) blockers.push("RISK_POLICY_RISK_PERCENT_INVALID");
  if (!positive3(object2.requestedLeverage)) blockers.push("RISK_POLICY_REQUESTED_LEVERAGE_MISSING_OR_INVALID");
  if (object2.maximumLeverage != null && !positive3(object2.maximumLeverage)) blockers.push("RISK_POLICY_MAXIMUM_LEVERAGE_INVALID");
  if (positive3(object2.requestedLeverage) && positive3(object2.maximumLeverage) && object2.requestedLeverage > object2.maximumLeverage) blockers.push("RISK_POLICY_REQUESTED_LEVERAGE_EXCEEDS_POLICY");
  if (input.market === "CRYPTO_FUTURES") {
    if (!positive3(object2.maximumLeverage)) blockers.push("RISK_POLICY_MAXIMUM_LEVERAGE_REQUIRED");
    if (object2.marginMode !== "isolated" && object2.marginMode !== "cross") blockers.push("RISK_POLICY_MARGIN_MODE_INVALID");
  } else {
    if (object2.marginMode !== "cash") blockers.push("RISK_POLICY_CASH_MARGIN_MODE_REQUIRED");
    if (object2.requestedLeverage !== 1) blockers.push("RISK_POLICY_CASH_LEVERAGE_MUST_BE_EXPLICIT_ONE");
  }
  return blockers.length > 0 ? { policy: null, blockers } : { policy: value, blockers };
}
function validateContractRulesEvidence(value, market, symbol, nowMs) {
  const blockers = [];
  const object2 = record(value);
  if (!object2) return { evidence: null, blockers: ["CONTRACT_RULES_MISSING"] };
  if (object2.schemaVersion !== "authoritative-paper-contract-rules-evidence-v1") blockers.push("CONTRACT_RULES_SCHEMA_INVALID");
  if (object2.market !== market) blockers.push("CONTRACT_RULES_WRONG_MARKET");
  if (normalizeSymbol(object2.symbol) !== symbol) blockers.push("CONTRACT_RULES_WRONG_SYMBOL");
  if (!nonEmpty3(object2.ruleVersion)) blockers.push("CONTRACT_RULE_VERSION_MISSING");
  if (!nonEmpty3(object2.source)) blockers.push("CONTRACT_RULES_SOURCE_MISSING");
  if (!nonEmptyStrings(object2.provenance)) blockers.push("CONTRACT_RULES_PROVENANCE_MISSING");
  if (!fresh(Number(object2.observedAtMs), Number(object2.maximumAgeMs), nowMs)) blockers.push("CONTRACT_RULES_STALE_OR_INVALID");
  const rules = record(object2.rules);
  if (!rules) return { evidence: null, blockers: [...blockers, "CONTRACT_RULES_INVALID"] };
  if (normalizeSymbol(rules.symbol) !== symbol) blockers.push("CONTRACT_RULES_PAYLOAD_SYMBOL_MISMATCH");
  if (rules.status !== "live") blockers.push("CONTRACT_RULES_NOT_LIVE");
  const updatedAtMs = typeof rules.updatedAt === "string" ? Date.parse(rules.updatedAt) : Number.NaN;
  if (!Number.isFinite(updatedAtMs) || !fresh(updatedAtMs, Number(object2.maximumAgeMs), nowMs)) blockers.push("CONTRACT_RULES_PAYLOAD_STALE");
  if (!positive3(rules.quantityStep)) blockers.push("CONTRACT_RULES_QUANTITY_STEP_REQUIRED");
  if (!finite8(rules.quantityPrecision) || !Number.isInteger(rules.quantityPrecision) || rules.quantityPrecision < 0 || rules.quantityPrecision > 12) blockers.push("CONTRACT_RULES_QUANTITY_PRECISION_REQUIRED");
  if (!positive3(rules.minimumQuantity)) blockers.push("CONTRACT_RULES_MINIMUM_QUANTITY_REQUIRED");
  if (!positive3(rules.minimumNotional)) blockers.push("CONTRACT_RULES_MINIMUM_NOTIONAL_REQUIRED");
  if (market === "CRYPTO_FUTURES") {
    if (!positive3(rules.maximumLeverage)) blockers.push("CONTRACT_RULES_MAXIMUM_LEVERAGE_REQUIRED");
    if (!nonNegative(rules.maintenanceMarginRate) || Number(rules.maintenanceMarginRate) >= 1) {
      blockers.push("CONTRACT_RULES_MAINTENANCE_MARGIN_REQUIRED");
    }
  } else if (rules.maximumLeverage != null && !positive3(rules.maximumLeverage)) {
    blockers.push("CONTRACT_RULES_MAXIMUM_LEVERAGE_INVALID");
  }
  return blockers.length > 0 ? { evidence: null, blockers } : { evidence: value, blockers };
}
function validateMarketEvidence(value, market, symbol, side, nowMs) {
  const blockers = [];
  const object2 = record(value);
  if (!object2) return { evidence: null, blockers: ["MARKET_EVIDENCE_MISSING"] };
  if (object2.schemaVersion !== "authoritative-paper-market-risk-evidence-v1") blockers.push("MARKET_EVIDENCE_SCHEMA_INVALID");
  if (object2.market !== market) blockers.push("MARKET_EVIDENCE_WRONG_MARKET");
  if (normalizeSymbol(object2.symbol) !== symbol) blockers.push("MARKET_EVIDENCE_WRONG_SYMBOL");
  if (!nonEmpty3(object2.source)) blockers.push("MARKET_EVIDENCE_SOURCE_MISSING");
  if (!nonEmptyStrings(object2.provenance)) blockers.push("MARKET_EVIDENCE_PROVENANCE_MISSING");
  if (!fresh(Number(object2.observedAtMs), Number(object2.maximumAgeMs), nowMs)) blockers.push("MARKET_EVIDENCE_STALE_OR_INVALID");
  if (object2.status !== "live") blockers.push("MARKET_EVIDENCE_NOT_LIVE");
  if (!positive3(object2.entryPrice)) blockers.push("MARKET_ENTRY_PRICE_INVALID");
  if (!positive3(object2.stopLossPrice)) blockers.push("MARKET_STOP_PRICE_INVALID");
  if (positive3(object2.entryPrice) && positive3(object2.stopLossPrice)) {
    if (side === "LONG" && object2.stopLossPrice >= object2.entryPrice) blockers.push("MARKET_STOP_DIRECTION_INVALID");
    if (side === "SHORT" && object2.stopLossPrice <= object2.entryPrice) blockers.push("MARKET_STOP_DIRECTION_INVALID");
  }
  return blockers.length > 0 ? { evidence: null, blockers } : { evidence: value, blockers };
}
function validateCostEvidence(value, market, symbol, nowMs) {
  const blockers = [];
  const object2 = record(value);
  if (!object2) return { evidence: null, blockers: ["RISK_COST_EVIDENCE_MISSING"] };
  if (object2.schemaVersion !== "authoritative-paper-risk-cost-evidence-v1") blockers.push("RISK_COST_EVIDENCE_SCHEMA_INVALID");
  if (object2.market !== market) blockers.push("RISK_COST_EVIDENCE_WRONG_MARKET");
  if (normalizeSymbol(object2.symbol) !== symbol) blockers.push("RISK_COST_EVIDENCE_WRONG_SYMBOL");
  if (!nonEmpty3(object2.source)) blockers.push("RISK_COST_EVIDENCE_SOURCE_MISSING");
  if (!nonEmptyStrings(object2.provenance)) blockers.push("RISK_COST_EVIDENCE_PROVENANCE_MISSING");
  if (!fresh(Number(object2.observedAtMs), Number(object2.maximumAgeMs), nowMs)) blockers.push("RISK_COST_EVIDENCE_STALE_OR_INVALID");
  if (!nonNegative(object2.entryFeeRate) || !nonNegative(object2.exitFeeRate) || !nonNegative(object2.slippageRate)) {
    blockers.push("RISK_COST_RATE_INVALID");
  }
  if (!finite8(object2.estimatedFundingRate)) blockers.push("RISK_FUNDING_RATE_INVALID");
  if (market !== "CRYPTO_FUTURES" && object2.estimatedFundingRate !== 0) {
    blockers.push("RISK_FUNDING_MUST_BE_EXPLICIT_ZERO_WHEN_NOT_APPLICABLE");
  }
  return blockers.length > 0 ? { evidence: null, blockers } : { evidence: value, blockers };
}
function buildAuthoritativePaperRiskSizingEvidence(input, nowMs = Date.now()) {
  if (!finite8(nowMs) || nowMs <= 0) {
    throw new TypeError("AUTHORITATIVE_PAPER_RISK_SIZING_CLOCK_INVALID");
  }
  if (!marketSupported(input?.market)) {
    return blankEvidence(input ?? {}, nowMs, "BLOCKED_DATA", ["UNSUPPORTED_MARKET"]);
  }
  const market = input.market;
  const symbol = normalizeSymbol(input.symbol);
  if (!symbol) return blankEvidence(input, nowMs, "BLOCKED_DATA", ["SYMBOL_INVALID"]);
  if (!nonEmpty3(input.strategyScope)) return blankEvidence(input, nowMs, "BLOCKED_DATA", ["STRATEGY_SCOPE_REQUIRED"]);
  if (!sideSupported(market, input.side)) return blankEvidence(input, nowMs, "BLOCKED_DATA", ["UNSUPPORTED_SIDE"]);
  if (!exactSha2(input.researchCodeSha)) return blankEvidence(input, nowMs, "BLOCKED_DATA", ["RESEARCH_SHA_INVALID"]);
  if (!exactSha2(input.paperStateSourceSha)) return blankEvidence(input, nowMs, "BLOCKED_DATA", ["PAPER_STATE_SOURCE_SHA_INVALID"]);
  if (!nonEmpty3(input.paperAccountId)) return blankEvidence(input, nowMs, "BLOCKED_DATA", ["PAPER_ACCOUNT_ID_REQUIRED"]);
  const strategyScope = input.strategyScope.trim();
  const policyCheck = validatePolicy(input.riskPolicy, {
    market,
    symbol,
    strategyScope,
    researchCodeSha: input.researchCodeSha
  }, nowMs);
  if (!policyCheck.policy) return blankEvidence(input, nowMs, "BLOCKED_DATA", policyCheck.blockers);
  const policy = policyCheck.policy;
  let snapshot2;
  try {
    snapshot2 = validateImmutablePaperTradingStateSnapshot(input.paperStateSnapshot, nowMs);
  } catch (error) {
    return blankEvidence(input, nowMs, "BLOCKED_DATA", [
      error instanceof Error && error.message.includes("STALE") ? "PAPER_STATE_STALE" : "PAPER_STATE_MISSING_OR_INVALID"
    ], {
      riskPercent: policy.riskPercent,
      requestedLeverage: policy.requestedLeverage,
      marginMode: policy.marginMode,
      policyId: policy.policyId,
      policyVersion: policy.policyVersion
    });
  }
  const snapshotBlockers = [];
  if (snapshot2.accountId !== input.paperAccountId.trim()) snapshotBlockers.push("PAPER_STATE_WRONG_ACCOUNT");
  if (snapshot2.market !== market) snapshotBlockers.push("PAPER_STATE_WRONG_MARKET");
  if (snapshot2.sourceSha !== input.paperStateSourceSha) snapshotBlockers.push("PAPER_STATE_WRONG_SOURCE_SHA");
  if (!positive3(snapshot2.equity) || snapshot2.equity !== snapshot2.state.account.equity) snapshotBlockers.push("PAPER_STATE_EQUITY_INVALID");
  if (snapshotBlockers.length > 0) {
    return blankEvidence(input, nowMs, "BLOCKED_DATA", snapshotBlockers, {
      equity: positive3(snapshot2.equity) ? snapshot2.equity : null,
      riskPercent: policy.riskPercent,
      requestedLeverage: policy.requestedLeverage,
      marginMode: policy.marginMode,
      policyId: policy.policyId,
      policyVersion: policy.policyVersion
    });
  }
  const contractCheck = validateContractRulesEvidence(input.contractRulesEvidence, market, symbol, nowMs);
  if (!contractCheck.evidence) {
    return blankEvidence(input, nowMs, "BLOCKED_DATA", contractCheck.blockers, {
      equity: snapshot2.equity,
      riskPercent: policy.riskPercent,
      requestedLeverage: policy.requestedLeverage,
      marginMode: policy.marginMode,
      policyId: policy.policyId,
      policyVersion: policy.policyVersion
    });
  }
  const contractEvidence = contractCheck.evidence;
  const rules = contractEvidence.rules;
  if (positive3(rules.maximumLeverage) && policy.requestedLeverage > rules.maximumLeverage) {
    return blankEvidence(input, nowMs, "BLOCKED_DATA", ["REQUESTED_LEVERAGE_EXCEEDS_CONTRACT"], {
      equity: snapshot2.equity,
      riskPercent: policy.riskPercent,
      requestedLeverage: policy.requestedLeverage,
      marginMode: policy.marginMode,
      policyId: policy.policyId,
      policyVersion: policy.policyVersion,
      contractRuleVersion: contractEvidence.ruleVersion
    });
  }
  const marketCheck = validateMarketEvidence(input.marketEvidence, market, symbol, input.side, nowMs);
  if (!marketCheck.evidence) return blankEvidence(input, nowMs, "BLOCKED_DATA", marketCheck.blockers, {
    equity: snapshot2.equity,
    riskPercent: policy.riskPercent,
    requestedLeverage: policy.requestedLeverage,
    marginMode: policy.marginMode,
    policyId: policy.policyId,
    policyVersion: policy.policyVersion,
    contractRuleVersion: contractEvidence.ruleVersion
  });
  const marketEvidence = marketCheck.evidence;
  const costCheck = validateCostEvidence(input.costEvidence, market, symbol, nowMs);
  if (!costCheck.evidence) return blankEvidence(input, nowMs, "BLOCKED_DATA", costCheck.blockers, {
    equity: snapshot2.equity,
    riskPercent: policy.riskPercent,
    requestedLeverage: policy.requestedLeverage,
    marginMode: policy.marginMode,
    policyId: policy.policyId,
    policyVersion: policy.policyVersion,
    contractRuleVersion: contractEvidence.ruleVersion,
    entryPrice: marketEvidence.entryPrice,
    stopLossPrice: marketEvidence.stopLossPrice
  });
  const costEvidence = costCheck.evidence;
  const paperSide = toPaperSide(input.side);
  const openPositions = snapshot2.state.positions.filter((position) => position.status !== "closed");
  const openExposure = openPositions.reduce((sum, position) => sum + position.notionalValue, 0);
  const sameDirectionExposure = openPositions.filter((position) => position.side === paperSide).reduce((sum, position) => sum + position.notionalValue, 0);
  const riskEngineResult = calculateTradingRisk({
    market: tradingRiskMarket(market),
    symbol,
    side: paperSide,
    accountBalance: snapshot2.equity,
    entryPrice: marketEvidence.entryPrice,
    stopLossPrice: marketEvidence.stopLossPrice,
    targetPrice1: null,
    targetPrice2: null,
    leverage: policy.requestedLeverage,
    riskPercent: policy.riskPercent,
    entryFeeRate: costEvidence.entryFeeRate,
    exitFeeRate: costEvidence.exitFeeRate,
    slippageRate: costEvidence.slippageRate,
    estimatedFundingRate: costEvidence.estimatedFundingRate,
    quantityStep: rules.quantityStep,
    quantityPrecision: rules.quantityPrecision,
    minimumQuantity: rules.minimumQuantity,
    minimumNotional: rules.minimumNotional,
    maintenanceMarginRate: market === "CRYPTO_FUTURES" ? rules.maintenanceMarginRate : null,
    maximumLeverage: rules.maximumLeverage,
    appMaximumLeverage: market === "CRYPTO_FUTURES" ? policy.maximumLeverage : null,
    contractRulesStatus: rules.status,
    dailyRealizedPnl: snapshot2.state.riskState.dailyRealizedPnl,
    weeklyRealizedPnl: snapshot2.state.riskState.weeklyRealizedPnl,
    consecutiveLosses: snapshot2.state.riskState.consecutiveLosses,
    openExposure,
    sameDirectionExposure,
    dataStatus: marketEvidence.status
  }, new Date(nowMs));
  const provenance = [
    ...policy.provenance,
    ...snapshot2.provenance,
    ...contractEvidence.provenance,
    ...marketEvidence.provenance,
    ...costEvidence.provenance,
    policy.source,
    contractEvidence.source,
    marketEvidence.source,
    costEvidence.source,
    "trading-risk-engine.service.ts"
  ].filter(nonEmpty3);
  const observedAtMs = Math.min(
    policy.observedAtMs,
    snapshot2.observedAtMs,
    contractEvidence.observedAtMs,
    marketEvidence.observedAtMs,
    costEvidence.observedAtMs
  );
  const common = {
    provenance,
    observedAtMs,
    market,
    symbol,
    strategyScope,
    side: input.side,
    researchCodeSha: input.researchCodeSha,
    paperStateSourceSha: input.paperStateSourceSha,
    paperAccountId: snapshot2.accountId,
    equity: snapshot2.equity,
    riskPercent: policy.riskPercent,
    requestedLeverage: policy.requestedLeverage,
    effectiveLeverage: policy.requestedLeverage,
    marginMode: policy.marginMode,
    policyId: policy.policyId,
    policyVersion: policy.policyVersion,
    contractRuleVersion: contractEvidence.ruleVersion,
    entryPrice: marketEvidence.entryPrice,
    stopLossPrice: marketEvidence.stopLossPrice,
    rawQuantity: riskEngineResult.rawQuantity,
    roundedQuantity: riskEngineResult.recommendedQuantity,
    estimatedNotional: riskEngineResult.notionalValue,
    riskAmount: riskEngineResult.maximumRiskAmount,
    riskEngineResult
  };
  if (!riskEngineResult.allowed || !positive3(riskEngineResult.recommendedQuantity) || !positive3(riskEngineResult.notionalValue) || !positive3(riskEngineResult.maximumRiskAmount)) {
    const blockers = riskEngineResult.blockCodes.length > 0 ? riskEngineResult.blockCodes.map((code) => `RISK_ENGINE_${code}`) : ["RISK_ENGINE_NO_ELIGIBLE_QUANTITY"];
    return blankEvidence(input, nowMs, "NO_TRADE", blockers, {
      ...common,
      targetQuantity: null,
      valid: true,
      eligible: false
    });
  }
  return deepFreeze7({
    schemaVersion: AUTHORITATIVE_PAPER_RISK_SIZING_SOURCE_VERSION,
    status: "PRESENT",
    source: "GENERIC_AUTHORITATIVE_PAPER_RISK_SIZING",
    ...common,
    generatedAt: new Date(nowMs).toISOString(),
    targetQuantity: riskEngineResult.recommendedQuantity,
    valid: true,
    eligible: true,
    blockers: [],
    blockedReason: null,
    executionAuthority: "NONE",
    privateApiAllowed: false,
    liveTrading: false,
    financialMutationAllowed: false,
    privateProviderCallCount: 0,
    realOrderSideEffectCount: 0
  });
}
var AUTHORITATIVE_PAPER_RISK_SIZING_SOURCE_SAFETY = Object.freeze({
  schemaVersion: AUTHORITATIVE_PAPER_RISK_SIZING_SOURCE_VERSION,
  riskPolicyDecisionAuthority: "NONE",
  riskPercentDefaultAllowed: false,
  leverageDefaultAllowed: false,
  equityDefaultAllowed: false,
  minimumQuantityFabricationAllowed: false,
  unknownEvidenceIsZero: false,
  existingTradingRiskEngineRequired: true,
  executionAuthority: "NONE",
  privateApiAllowed: false,
  liveTrading: false,
  financialMutationAllowed: false,
  privateProviderCallCount: 0,
  realOrderSideEffectCount: 0
});

// src/services/authoritative-paper-generic-risk-policy-producer.service.ts
var AUTHORITATIVE_PAPER_GENERIC_RISK_POLICY_PRODUCER_VERSION = "authoritative-paper-generic-risk-policy-producer-v1";
var AUTHORITATIVE_PAPER_GENERIC_RISK_POLICY_RECORD_VERSION = "authoritative-paper-generic-risk-policy-record-v1";
var SUPPORTED_MARKETS2 = /* @__PURE__ */ new Set([
  "KR_STOCK",
  "US_STOCK",
  "CRYPTO_SPOT",
  "CRYPTO_FUTURES"
]);
function record2(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}
function nonEmpty4(value) {
  return typeof value === "string" && value.trim().length > 0;
}
function exactSha3(value) {
  return typeof value === "string" && /^[0-9a-f]{40}$/u.test(value);
}
function positive4(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}
function fresh2(observedAtMs, maximumAgeMs, nowMs) {
  return positive4(observedAtMs) && positive4(maximumAgeMs) && observedAtMs <= nowMs && nowMs - observedAtMs <= maximumAgeMs;
}
function nonEmptyStrings2(value) {
  return Array.isArray(value) && value.length > 0 && value.every(nonEmpty4);
}
function supportedMarketScopes(value) {
  return Array.isArray(value) && value.length > 0 && value.every((market) => SUPPORTED_MARKETS2.has(market));
}
function normalizedSymbolScopes(value) {
  if (value === "*") return "*";
  if (!Array.isArray(value) || value.length === 0) return null;
  const scopes = value.map(normalizeSymbol2);
  return scopes.every((symbol) => symbol != null) ? Object.freeze(scopes) : null;
}
function normalizeSymbol2(value) {
  if (!nonEmpty4(value)) return null;
  const symbol = value.trim().toUpperCase();
  return /^[A-Z0-9._:-]{1,40}$/u.test(symbol) ? symbol : null;
}
function blocked(request, blockers) {
  return Object.freeze({
    schemaVersion: AUTHORITATIVE_PAPER_GENERIC_RISK_POLICY_PRODUCER_VERSION,
    status: "BLOCKED_DATA",
    recordId: null,
    recordVersion: null,
    source: null,
    provenance: Object.freeze([]),
    observedAtMs: null,
    maximumAgeMs: null,
    researchCodeSha: exactSha3(request.researchCodeSha) ? request.researchCodeSha : null,
    policyEvidence: null,
    blockers: Object.freeze([...new Set(blockers)]),
    executionAuthority: "NONE",
    privateApiAllowed: false,
    liveTrading: false,
    realOrderAllowed: false,
    financialMutationAllowed: false
  });
}
function validateRequest(request) {
  const blockers = [];
  if (!SUPPORTED_MARKETS2.has(request?.market)) blockers.push("RISK_POLICY_SOURCE_MARKET_UNSUPPORTED");
  if (!normalizeSymbol2(request?.symbol)) blockers.push("RISK_POLICY_SOURCE_SYMBOL_INVALID");
  if (!nonEmpty4(request?.strategyScope)) blockers.push("RISK_POLICY_SOURCE_STRATEGY_SCOPE_REQUIRED");
  if (!exactSha3(request?.researchCodeSha)) blockers.push("RISK_POLICY_SOURCE_EXACT_RESEARCH_SHA_REQUIRED");
  return blockers;
}
function validateRecordEnvelope(value, request, nowMs) {
  const blockers = [];
  const object2 = record2(value);
  if (!object2) return { record: null, blockers: ["RISK_POLICY_CANONICAL_RECORD_MISSING"] };
  if (object2.schemaVersion !== AUTHORITATIVE_PAPER_GENERIC_RISK_POLICY_RECORD_VERSION) {
    blockers.push("RISK_POLICY_CANONICAL_RECORD_SCHEMA_INVALID");
  }
  if (!nonEmpty4(object2.recordId)) blockers.push("RISK_POLICY_CANONICAL_RECORD_ID_MISSING");
  if (!nonEmpty4(object2.recordVersion)) blockers.push("RISK_POLICY_CANONICAL_RECORD_VERSION_MISSING");
  if (!nonEmpty4(object2.policyId)) blockers.push("RISK_POLICY_CANONICAL_RECORD_POLICY_ID_MISSING");
  if (!nonEmpty4(object2.policyVersion)) blockers.push("RISK_POLICY_CANONICAL_RECORD_POLICY_VERSION_MISSING");
  if (!nonEmpty4(object2.source)) blockers.push("RISK_POLICY_CANONICAL_RECORD_SOURCE_MISSING");
  if (!nonEmptyStrings2(object2.provenance)) blockers.push("RISK_POLICY_CANONICAL_RECORD_PROVENANCE_MISSING");
  if (!fresh2(object2.observedAtMs, object2.maximumAgeMs, nowMs)) {
    blockers.push("RISK_POLICY_CANONICAL_RECORD_STALE_OR_INVALID");
  }
  if (!exactSha3(object2.researchCodeSha) || object2.researchCodeSha !== request.researchCodeSha) {
    blockers.push("RISK_POLICY_CANONICAL_RECORD_RESEARCH_SHA_MISMATCH");
  }
  if (!supportedMarketScopes(object2.marketScopes)) {
    blockers.push("RISK_POLICY_CANONICAL_RECORD_MARKET_SCOPES_INVALID");
  } else if (!object2.marketScopes.includes(request.market)) {
    blockers.push("RISK_POLICY_CANONICAL_RECORD_WRONG_MARKET_SCOPE");
  }
  if (!nonEmptyStrings2(object2.strategyScopes)) {
    blockers.push("RISK_POLICY_CANONICAL_RECORD_STRATEGY_SCOPES_INVALID");
  } else if (!object2.strategyScopes.map((scope) => scope.trim()).includes(request.strategyScope.trim())) {
    blockers.push("RISK_POLICY_CANONICAL_RECORD_WRONG_STRATEGY_SCOPE");
  }
  const symbolScopes = normalizedSymbolScopes(object2.symbolScopes);
  if (!symbolScopes) {
    blockers.push("RISK_POLICY_CANONICAL_RECORD_SYMBOL_SCOPES_INVALID");
  } else if (symbolScopes !== "*" && !symbolScopes.includes(normalizeSymbol2(request.symbol))) {
    blockers.push("RISK_POLICY_CANONICAL_RECORD_WRONG_SYMBOL_SCOPE");
  }
  if (!positive4(object2.riskPercent)) {
    blockers.push("RISK_POLICY_CANONICAL_RECORD_RISK_PERCENT_INVALID");
  }
  if (!positive4(object2.requestedLeverage)) {
    blockers.push("RISK_POLICY_CANONICAL_RECORD_REQUESTED_LEVERAGE_INVALID");
  }
  if (object2.maximumLeverage != null && !positive4(object2.maximumLeverage)) {
    blockers.push("RISK_POLICY_CANONICAL_RECORD_MAXIMUM_LEVERAGE_INVALID");
  }
  if (positive4(object2.requestedLeverage) && positive4(object2.maximumLeverage) && object2.requestedLeverage > object2.maximumLeverage) {
    blockers.push("RISK_POLICY_CANONICAL_RECORD_REQUESTED_LEVERAGE_EXCEEDS_MAXIMUM");
  }
  if (object2.marginMode !== "cash" && object2.marginMode !== "isolated" && object2.marginMode !== "cross") {
    blockers.push("RISK_POLICY_CANONICAL_RECORD_MARGIN_MODE_INVALID");
  }
  return blockers.length > 0 ? { record: null, blockers: Object.freeze(blockers) } : { record: value, blockers: Object.freeze([]) };
}
function createAuthoritativePaperGenericRiskPolicyProducer(input) {
  if (typeof input?.readCanonicalRecord !== "function") {
    throw new TypeError("AUTHORITATIVE_GENERIC_RISK_POLICY_CANONICAL_RECORD_SOURCE_REQUIRED");
  }
  const now = input.now ?? Date.now;
  if (typeof now !== "function") {
    throw new TypeError("AUTHORITATIVE_GENERIC_RISK_POLICY_CLOCK_REQUIRED");
  }
  return async function produceAuthoritativePaperGenericRiskPolicy(request) {
    const requestBlockers = validateRequest(request);
    if (requestBlockers.length > 0) return blocked(request ?? {}, requestBlockers);
    const sourceReadStartedAtMs = now();
    if (!positive4(sourceReadStartedAtMs)) return blocked(request, ["RISK_POLICY_SOURCE_CLOCK_INVALID"]);
    let rawRecord;
    try {
      rawRecord = await input.readCanonicalRecord(Object.freeze({
        market: request.market,
        symbol: normalizeSymbol2(request.symbol),
        strategyScope: request.strategyScope.trim(),
        researchCodeSha: request.researchCodeSha
      }));
    } catch {
      return blocked(request, ["RISK_POLICY_CANONICAL_RECORD_SOURCE_ERROR"]);
    }
    const nowMs = now();
    if (!positive4(nowMs) || nowMs < sourceReadStartedAtMs) {
      return blocked(request, ["RISK_POLICY_SOURCE_CLOCK_INVALID"]);
    }
    const checked = validateRecordEnvelope(rawRecord, request, nowMs);
    if (!checked.record) return blocked(request, checked.blockers);
    const canonicalRecord = checked.record;
    const symbolScopes = normalizedSymbolScopes(canonicalRecord.symbolScopes);
    const policyEvidence = Object.freeze({
      schemaVersion: "authoritative-paper-generic-risk-policy-evidence-v1",
      policyId: canonicalRecord.policyId.trim(),
      policyVersion: canonicalRecord.policyVersion.trim(),
      source: canonicalRecord.source.trim(),
      provenance: Object.freeze(canonicalRecord.provenance.map((item) => item.trim())),
      observedAtMs: canonicalRecord.observedAtMs,
      maximumAgeMs: canonicalRecord.maximumAgeMs,
      researchCodeSha: canonicalRecord.researchCodeSha,
      marketScopes: Object.freeze([...canonicalRecord.marketScopes]),
      strategyScopes: Object.freeze(canonicalRecord.strategyScopes.map((scope) => scope.trim())),
      symbolScopes,
      riskPercent: canonicalRecord.riskPercent,
      requestedLeverage: canonicalRecord.requestedLeverage,
      maximumLeverage: canonicalRecord.maximumLeverage,
      marginMode: canonicalRecord.marginMode
    });
    return Object.freeze({
      schemaVersion: AUTHORITATIVE_PAPER_GENERIC_RISK_POLICY_PRODUCER_VERSION,
      status: "PRESENT",
      recordId: canonicalRecord.recordId.trim(),
      recordVersion: canonicalRecord.recordVersion.trim(),
      source: canonicalRecord.source.trim(),
      provenance: Object.freeze([
        ...canonicalRecord.provenance.map((item) => item.trim()),
        `canonicalRecord:${canonicalRecord.recordId.trim()}`,
        `recordVersion:${canonicalRecord.recordVersion.trim()}`
      ]),
      observedAtMs: canonicalRecord.observedAtMs,
      maximumAgeMs: canonicalRecord.maximumAgeMs,
      researchCodeSha: canonicalRecord.researchCodeSha,
      // Every policy value comes from the explicit canonical record. Merged #769
      // remains the final validator and the sole quantity calculator.
      policyEvidence,
      blockers: Object.freeze([]),
      executionAuthority: "NONE",
      privateApiAllowed: false,
      liveTrading: false,
      realOrderAllowed: false,
      financialMutationAllowed: false
    });
  };
}
var AUTHORITATIVE_PAPER_GENERIC_RISK_POLICY_PRODUCER_SAFETY = Object.freeze({
  schemaVersion: AUTHORITATIVE_PAPER_GENERIC_RISK_POLICY_PRODUCER_VERSION,
  explicitCanonicalRecordRequired: true,
  asyncCanonicalRecordSourceSupported: true,
  engineGuardrailsArePolicyEvidence: false,
  riskPercentDefaultAllowed: false,
  requestedLeverageDefaultAllowed: false,
  marginModeDefaultAllowed: false,
  maximumLeverageDefaultAllowed: false,
  wildcardSymbolDefaultAllowed: false,
  canonicalConsumerValidationRequired: true,
  riskSizingConsumer: "authoritative-paper-risk-sizing-source.service.ts",
  executionAuthority: "NONE",
  privateApiAllowed: false,
  liveTrading: false,
  realOrderAllowed: false,
  financialMutationAllowed: false
});

// ../market-prediction-lab/src/shadow-evidence-handoff-v1.js
import { createHash as createHash10 } from "node:crypto";

// ../market-prediction-lab/src/shadow-feature-drift-diagnostics.js
var CLASSES = Object.freeze(["bullish", "neutral", "bearish"]);
var REGIMES = Object.freeze(["Bull", "Bear", "Sideways"]);

// ../market-prediction-lab/src/canonical-shadow-drift-policy-v1.js
var METRIC_NAMES = Object.freeze([
  "psi",
  "ksStatistic",
  "jsd",
  "standardizedMeanShift",
  "stdRatio",
  "missingRatio",
  "clippingRatio"
]);

// ../market-prediction-lab/src/shadow-evidence-handoff-v1.js
var MODEL_IDENTITY_MAPPING_SCHEMA_VERSION = "prediction-lab-model-identity-mapping-v1";
var FROZEN_BLEND_WEIGHTS = Object.freeze({ rule: 0.65, model: 0.35 });
var CLASSES2 = Object.freeze(["bullish", "neutral", "bearish"]);
var HASH_642 = /^[0-9a-f]{64}$/u;
var SHA_402 = /^[0-9a-f]{40}$/u;
var SAFETY = Object.freeze({
  LIVE_TRADING: false,
  AUTO_TRADING: false,
  REAL_ORDER_ENABLED: false,
  PRIVATE_TRADING_API_ALLOWED: false,
  executionAuthority: "NONE",
  orderSubmitted: false
});
function deepFreeze8(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  if (ArrayBuffer.isView(value)) return value;
  for (const child of Object.values(value)) deepFreeze8(child);
  return Object.freeze(value);
}
function object(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}
function digest(value) {
  return typeof value === "string" && HASH_642.test(value.toLowerCase()) ? value.toLowerCase() : null;
}
function sha(value) {
  return typeof value === "string" && SHA_402.test(value.toLowerCase()) ? value.toLowerCase() : null;
}
function bytes(value) {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (typeof value === "string") return Buffer.from(value, "utf8");
  return null;
}
function sha256Bytes(value) {
  const source = bytes(value);
  return source ? createHash10("sha256").update(source).digest("hex") : null;
}
function iso(value) {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}
function failure2(status, reason, extra = {}) {
  return deepFreeze8({ valid: false, status, reason, ...extra, safety: SAFETY });
}
function resolveProducerStrategyIdentityV1(producerManifest, expectedStrategyInput = null) {
  if (!object(producerManifest)) return failure2("MISSING_EVIDENCE", "PRODUCER_MANIFEST_MISSING");
  const resolved = resolveCanonicalStrategyIdentity(producerManifest.strategyIdentity ?? {});
  if (resolved.status !== "IDENTITY_COMPLETE") {
    return failure2("MISSING_EVIDENCE", "CANONICAL_STRATEGY_IDENTITY_MISSING", {
      missingFields: resolved.missingFields,
      blockers: resolved.blockers
    });
  }
  if (!digest(producerManifest.strategyIdentityDigest)) return failure2("MISSING_EVIDENCE", "STRATEGY_IDENTITY_DIGEST_MISSING");
  if (producerManifest.strategyIdentityDigest.toLowerCase() !== resolved.strategyIdentityDigest) {
    return failure2("IDENTITY_MISMATCH", "STRATEGY_IDENTITY_DIGEST_MISMATCH");
  }
  const identity = resolved.identity;
  const directMismatches = [];
  if (producerManifest.datasetId !== identity.datasetId) directMismatches.push("datasetId");
  if (producerManifest.datasetDigest !== identity.datasetDigest) directMismatches.push("datasetDigest");
  if (producerManifest.researchCodeSha !== identity.researchCodeSha) directMismatches.push("researchCodeSha");
  if (directMismatches.length) {
    return failure2("IDENTITY_MISMATCH", "PRODUCER_STRATEGY_PROVENANCE_MISMATCH", { mismatchedFields: directMismatches });
  }
  if (expectedStrategyInput) {
    const expected = resolveCanonicalStrategyIdentity(expectedStrategyInput);
    if (expected.status !== "IDENTITY_COMPLETE") return failure2("MISSING_EVIDENCE", "EXPECTED_STRATEGY_IDENTITY_MISSING");
    if (expected.strategyIdentityDigest !== resolved.strategyIdentityDigest) {
      return failure2("IDENTITY_MISMATCH", "EXPECTED_STRATEGY_IDENTITY_MISMATCH");
    }
  }
  return deepFreeze8({
    valid: true,
    status: "IDENTITY_COMPLETE",
    reason: null,
    strategyIdentity: identity,
    strategyIdentityDigest: resolved.strategyIdentityDigest,
    safety: SAFETY
  });
}
function trainingRunIdentityFromManifest(producerManifest) {
  const receipt = object(producerManifest.artifactReceipt);
  const required = {
    artifactId: receipt?.artifactId ?? null,
    artifactReference: receipt?.artifactReference ?? null,
    outerArtifactDigest: digest(receipt?.outerArtifactDigest),
    rawArtifactDigest: digest(producerManifest.rawArtifactDigest),
    trainingCodeSha: sha(producerManifest.trainingCodeSha),
    measuredAt: iso(producerManifest.measuredAt)
  };
  if (!required.artifactId || !required.artifactReference || !required.outerArtifactDigest || !required.rawArtifactDigest || !required.trainingCodeSha || !required.measuredAt) return null;
  return deepFreeze8(required);
}
function resolveModelIdentityMappingV1({
  producerManifest,
  exactModelBytes,
  modelArtifact = null,
  strategyResolution,
  expectedModelIdentity = null
} = {}) {
  if (!strategyResolution?.valid) return failure2(strategyResolution?.status ?? "MISSING_EVIDENCE", "STRATEGY_IDENTITY_REQUIRED_FOR_MODEL_IDENTITY");
  if (!object(producerManifest)) return failure2("MISSING_EVIDENCE", "PRODUCER_MANIFEST_MISSING");
  const exactBytes = bytes(exactModelBytes);
  if (!exactBytes) return failure2("MISSING_EVIDENCE", "EXACT_MODEL_BYTES_MISSING");
  const exactModelBytesSha = sha256Bytes(exactBytes);
  const producerExactSha = digest(producerManifest.modelSha);
  if (!producerExactSha) return failure2("MISSING_EVIDENCE", "PRODUCER_EXACT_MODEL_BYTES_SHA_MISSING");
  if (exactModelBytesSha !== producerExactSha) return failure2("IDENTITY_MISMATCH", "EXACT_MODEL_BYTES_SHA_MISMATCH");
  let exactModel;
  try {
    exactModel = JSON.parse(exactBytes.toString("utf8"));
  } catch {
    return failure2("IDENTITY_MISMATCH", "EXACT_MODEL_JSON_MALFORMED");
  }
  const canonicalModelArtifactDigest = sha256Canonical(exactModel);
  const producerCanonicalDigest = digest(producerManifest.modelArtifactCanonicalDigest);
  if (!producerCanonicalDigest) return failure2("MISSING_EVIDENCE", "CANONICAL_MODEL_ARTIFACT_DIGEST_MISSING");
  if (canonicalModelArtifactDigest !== producerCanonicalDigest) {
    return failure2("IDENTITY_MISMATCH", "CANONICAL_MODEL_ARTIFACT_DIGEST_MISMATCH");
  }
  if (modelArtifact && sha256Canonical(modelArtifact?.model ?? modelArtifact) !== canonicalModelArtifactDigest) {
    return failure2("IDENTITY_MISMATCH", "CONSUMER_MODEL_ARTIFACT_DIGEST_MISMATCH");
  }
  const featureOrder = exactModel.featureOrder;
  if (!Array.isArray(featureOrder) || !featureOrder.length) return failure2("MISSING_EVIDENCE", "MODEL_FEATURE_ORDER_MISSING");
  const featureOrderDigest = sha256Canonical(featureOrder);
  if (!digest(producerManifest.featureOrderDigest)) return failure2("MISSING_EVIDENCE", "FEATURE_ORDER_DIGEST_MISSING");
  if (featureOrderDigest !== producerManifest.featureOrderDigest.toLowerCase()) return failure2("IDENTITY_MISMATCH", "FEATURE_ORDER_DIGEST_MISMATCH");
  if (!producerManifest.preprocessingVersion) return failure2("MISSING_EVIDENCE", "PREPROCESSING_VERSION_MISSING");
  const trainingRunIdentity = trainingRunIdentityFromManifest(producerManifest);
  if (!trainingRunIdentity) return failure2("MISSING_EVIDENCE", "TRAINING_RUN_IDENTITY_MISSING");
  const modelSchemaVersion = exactModel.modelSchemaVersion ?? exactModel.schemaVersion ?? exactModel.modelType ?? null;
  if (typeof modelSchemaVersion !== "string" || !modelSchemaVersion) return failure2("MISSING_EVIDENCE", "MODEL_SCHEMA_IDENTITY_MISSING");
  if (!digest(producerManifest.datasetDigest)) return failure2("MISSING_EVIDENCE", "DATASET_IDENTITY_DIGEST_MISSING");
  const mapping = deepFreeze8({
    schemaVersion: MODEL_IDENTITY_MAPPING_SCHEMA_VERSION,
    exactModelBytesSha,
    exactModelBytesShaSemantics: "sha256(exact serialized model bytes)",
    canonicalModelArtifactDigest,
    canonicalModelArtifactDigestSemantics: "sha256(canonical parsed model artifact)",
    trainingRunIdentity,
    trainingRunIdentityDigest: sha256Canonical(trainingRunIdentity),
    strategyIdentityDigest: strategyResolution.strategyIdentityDigest,
    datasetIdentity: Object.freeze({
      datasetId: producerManifest.datasetId,
      datasetDigest: producerManifest.datasetDigest.toLowerCase()
    }),
    datasetIdentityDigest: producerManifest.datasetDigest.toLowerCase(),
    featureOrderDigest,
    preprocessingVersion: producerManifest.preprocessingVersion,
    modelSchemaVersion
  });
  const modelIdentityDigest = sha256Canonical(mapping);
  if (expectedModelIdentity) {
    const expected = object(expectedModelIdentity);
    if (!expected) return failure2("MISSING_EVIDENCE", "EXPECTED_MODEL_IDENTITY_MISSING");
    const fields = [
      "exactModelBytesSha",
      "canonicalModelArtifactDigest",
      "strategyIdentityDigest",
      "datasetIdentityDigest",
      "featureOrderDigest",
      "preprocessingVersion",
      "modelSchemaVersion"
    ];
    const mismatchedFields = fields.filter((field) => expected[field] != null && expected[field] !== mapping[field]);
    if (expected.trainingRunIdentityDigest != null && expected.trainingRunIdentityDigest !== mapping.trainingRunIdentityDigest) mismatchedFields.push("trainingRunIdentityDigest");
    if (mismatchedFields.length) return failure2("IDENTITY_MISMATCH", "EXPECTED_MODEL_IDENTITY_MISMATCH", { mismatchedFields });
  }
  return deepFreeze8({
    valid: true,
    status: "IDENTITY_COMPLETE",
    reason: null,
    modelIdentity: mapping,
    modelIdentityDigest,
    exactModel,
    safety: SAFETY
  });
}

// src/services/research-bundle-model-identity.service.ts
var row = (value) => value !== null && typeof value === "object" && !Array.isArray(value) ? value : {};
var text = (value) => typeof value === "string" && value.trim().length > 0;
var time = (value) => typeof value === "string" ? Date.parse(value) : NaN;
function researchBundleModelIdentity(source, now, allowTestEvidence) {
  const reference = row(source.modelReference), manifest = row(reference.producerManifest);
  const modelBlockers = [], featureBlockers = [];
  let modelIdentityDigest = null, featureOrderDigest = null, preprocessingVersion = null;
  if (!source.modelReference) return {
    modelIdentityDigest,
    featureOrderDigest,
    preprocessingVersion,
    modelBlockers: ["MODEL_REFERENCE_MISSING"],
    featureBlockers: ["FEATURE_IDENTITY_MISSING"]
  };
  try {
    if (!text(reference.exactModelJson) || Buffer.byteLength(reference.exactModelJson, "utf8") > 2e6)
      throw new Error("MODEL_EXACT_BYTES_MISSING_OR_OVERSIZED");
    const strategy = resolveProducerStrategyIdentityV1(manifest, source.strategy);
    if (strategy.valid !== true) modelBlockers.push(String(strategy.reason ?? "MODEL_STRATEGY_IDENTITY_MISMATCH"));
    const mapping = resolveModelIdentityMappingV1({ producerManifest: manifest, exactModelBytes: reference.exactModelJson, strategyResolution: strategy });
    if (mapping.valid !== true) modelBlockers.push(String(mapping.reason ?? "MODEL_IDENTITY_INVALID"));
    const model = row(mapping.exactModel), identity = row(mapping.modelIdentity), order = model.featureOrder;
    if (!Array.isArray(order) || !order.length || !order.every(text) || new Set(order).size !== order.length)
      featureBlockers.push("MODEL_FEATURE_ORDER_INVALID");
    if (!text(manifest.preprocessingVersion)) featureBlockers.push("PREPROCESSING_VERSION_MISSING");
    if (model.normalization != null) {
      const normalization = row(model.normalization);
      for (const key2 of ["mean", "scale"]) {
        const values = normalization[key2];
        if (!Array.isArray(values) || !Array.isArray(order) || values.length !== order.length || values.some((value) => typeof value !== "number" || !Number.isFinite(value) || key2 === "scale" && value <= 0))
          featureBlockers.push("MODEL_NORMALIZATION_INVALID");
      }
    }
    const receipt = row(manifest.artifactReceipt), measuredAt = time(manifest.measuredAt), expiresAt = time(receipt.expiresAt);
    if (!Number.isFinite(measuredAt) || measuredAt > now || !Number.isFinite(expiresAt) || expiresAt <= now || expiresAt <= measuredAt)
      modelBlockers.push("MODEL_REFERENCE_STALE_OR_TIME_INVALID");
    const attestation = row(manifest.sourceAttestation);
    const testOnly = allowTestEvidence && source.evidenceClass === "TEST_ONLY" && attestation.sourceKind === "TEST_ONLY";
    if (manifest.status !== "VALID" || manifest.referenceProvenanceStatus !== "VALID" || !testOnly && attestation.sourceKind !== "GENUINE_MARKET_DATA" || attestation.reconstructed !== false || attestation.synthetic !== testOnly || attestation.shadowDerived !== false || attestation.finalHoldoutIncluded !== false)
      modelBlockers.push("MODEL_REFERENCE_PROVENANCE_INVALID");
    if (mapping.valid === true && !modelBlockers.length && !featureBlockers.length && typeof mapping.modelIdentityDigest === "string" && typeof identity.featureOrderDigest === "string" && text(identity.preprocessingVersion)) {
      modelIdentityDigest = mapping.modelIdentityDigest;
      featureOrderDigest = identity.featureOrderDigest;
      preprocessingVersion = identity.preprocessingVersion;
    }
  } catch {
    modelBlockers.push("MODEL_REFERENCE_INVALID");
  }
  if (!featureOrderDigest && !featureBlockers.length) featureBlockers.push("FEATURE_IDENTITY_UNVERIFIED");
  if (!modelIdentityDigest && !modelBlockers.length) modelBlockers.push("MODEL_IDENTITY_UNVERIFIED");
  return { modelIdentityDigest, featureOrderDigest, preprocessingVersion, modelBlockers, featureBlockers };
}

// src/services/research-bundle.service.ts
var COST_KEYS = ["commission", "tax", "spread", "slippage", "funding", "latency", "liquidityImpact", "partialFillImpact"];
var SCOPE_KEYS = ["datasetId", "datasetDigest", "market", "symbol", "timeframe", "researchCodeSha"];
var row2 = (v) => v !== null && typeof v === "object" && !Array.isArray(v) ? v : {};
var rows = (v) => Array.isArray(v) ? v.map(row2) : [];
var text2 = (v) => typeof v === "string" && v.trim().length > 0;
var finite9 = (v) => typeof v === "number" && Number.isFinite(v);
var positive5 = (v) => finite9(v) && v > 0;
var nonnegative = (v) => finite9(v) && v >= 0;
var times = (v) => Array.isArray(v) && v.length > 0 && v.every((x) => Number.isSafeInteger(x) && x > 0) ? v : [];
var minimum = (v) => v.reduce((a, b) => Math.min(a, b), Infinity);
var maximum = (v) => v.reduce((a, b) => Math.max(a, b), -Infinity);
var fresh3 = (v, now) => positive5(v.observedAtMs) && positive5(v.maximumAgeMs) && v.observedAtMs <= now && now - v.observedAtMs <= v.maximumAgeMs;
var same = (a, b) => a !== void 0 && b !== void 0 && sha256Canonical(a) === sha256Canonical(b);
var scoped = (v, scope) => SCOPE_KEYS.every((key2) => v[key2] === scope[key2]);
function sealed(v) {
  const r = row2(v);
  return text2(r.id) && /^[a-f0-9]{64}$/.test(String(r.digest)) && Object.keys(row2(r.payload)).length > 0 && r.digest === sha256Canonical(r.payload) ? row2(r.payload) : null;
}
function blank() {
  return {
    schemaVersion: "research-bundle-resolution-v1",
    dslValid: false,
    dslDigest: null,
    bundleDigest: null,
    strategyIdentityDigest: null,
    modelIdentityDigest: null,
    featureOrderDigest: null,
    preprocessingVersion: null,
    researchBundleReady: false,
    backtestExecutable: false,
    backtestSubmitted: false,
    backtestCompleted: false,
    backtestStatus: "BLOCKED_DATA",
    backtesterCalls: 0,
    resultArtifactDigest: null,
    publicationStatus: "MISSING_EVIDENCE",
    components: [],
    blockers: [],
    wfStatus: "NOT_EVALUATED",
    oosStatus: "NOT_EVALUATED",
    holdoutStatus: "NOT_EVALUATED",
    wfEvidencePresent: false,
    oosEvidencePresent: false,
    holdoutEvidencePresent: false,
    statisticalFirewallPass: false,
    statisticalFirewallStatus: "MISSING_EVIDENCE",
    promotionEligible: false,
    profitabilityProven: false,
    champion: null,
    evidenceCredit: 0,
    executionAuthority: "NONE",
    receipt: null
  };
}
function block(result, code) {
  return { ...result, backtestExecutable: false, backtestStatus: "BLOCKED_DATA", blockers: [.../* @__PURE__ */ new Set([...result.blockers, code])] };
}
function submissionMaterial(source, result) {
  const strategyIdentity = resolveCanonicalStrategyIdentity(row2(source.strategy)).identity;
  const dataset = row2(source.dataset), risk = row2(source.riskPolicy);
  return {
    strategyIdentity,
    strategyIdentityDigest: result.strategyIdentityDigest,
    dslDigest: result.dslDigest,
    modelIdentityDigest: result.modelIdentityDigest,
    featureOrderDigest: result.featureOrderDigest,
    preprocessingVersion: result.preprocessingVersion,
    bundleDigest: result.bundleDigest,
    datasetIdentity: String(dataset.id),
    datasetDigest: String(row2(dataset.identity).datasetDigest),
    splitReceiptDigest: String(row2(source.splitReceipt).digest),
    riskPolicyId: String(risk.policyId),
    riskPolicyVersion: String(risk.policyVersion),
    costPolicyIdentity: String(row2(source.costPolicy).id),
    researchCodeSha: String(strategyIdentity.researchCodeSha)
  };
}
function resultMatches(raw, source) {
  const formula = row2(source.formulaCandidate), generated = row2(source.generatedCandidate);
  const training = times(row2(row2(row2(source.splitReceipt).payload).assignments).TRAIN);
  const safety = row2(raw.safety), period = row2(raw.period);
  return raw.status === "PASS" && raw.canonicalBacktestOwner === "#690" && raw.executionEquivalent === true && raw.executionEngine === "runIndependentSignalBacktest" && raw.formulaCandidateId === formula.candidateId && raw.strategyHash === formula.formulaHash && raw.parameterIdentity === generated.parameterIdentity && raw.datasetIdentity === row2(source.dataset).id && training.length > 0 && period.startTime === minimum(training) && period.endTime === maximum(training) && period.includeFinalHoldout === false && safety.executionAuthority === "NONE" && [
    "LIVE_TRADING",
    "AUTO_TRADING",
    "REAL_ORDER_ENABLED",
    "PRIVATE_TRADING_API_ALLOWED",
    "finalHoldoutPreAccessAllowed",
    "profitabilityClaimAllowed",
    "championPromotionAllowed",
    "orderSubmitted",
    "orderCancelled",
    "orderModified",
    "transferSubmitted",
    "withdrawalSubmitted"
  ].every((key2) => safety[key2] === false);
}
var ResearchBundleService = class {
  constructor(deps = {}) {
    this.deps = deps;
  }
  async resolve(dsl) {
    return (await this.admit(dsl)).result;
  }
  async readback(request) {
    const input = row2(request);
    if (!["bundleDigest,dsl,strategyIdentityDigest", "bundleDigest,dsl,resultArtifactDigest,strategyIdentityDigest"].includes(Object.keys(input).sort().join(",")) || input.resultArtifactDigest != null && !/^[a-f0-9]{64}$/.test(String(input.resultArtifactDigest))) return block(blank(), "INVALID_RESEARCH_READBACK");
    const { result, source } = await this.admit(input.dsl);
    if (!result.researchBundleReady) return result;
    const reject = (code) => ({ ...block(result, code), publicationStatus: "BLOCKED_DATA" });
    if (input.bundleDigest !== result.bundleDigest || input.strategyIdentityDigest !== result.strategyIdentityDigest) return reject("CANONICAL_READBACK_MISMATCH");
    if (!this.deps.submissions?.read) return { ...result, blockers: ["DURABLE_RESULT_READER_UNAVAILABLE"] };
    const material = submissionMaterial(source, result), requestDigest = sha256Canonical(material);
    try {
      const publication = await this.deps.submissions.read(requestDigest);
      if (!publication) return { ...result, blockers: ["BACKTEST_ARTIFACT_NOT_DURABLY_PUBLISHED"] };
      const saved = row2(publication.receipt), receipt = row2(saved.receipt), { submittedAt, ...savedMaterial } = receipt;
      if (!same(savedMaterial, { ...material, requestDigest }) || !positive5(submittedAt) || submittedAt > (this.deps.now ?? Date.now)() || saved.backtestStatus !== "COMPLETED" || saved.backtestCompleted !== true || saved.backtestSubmitted !== true || saved.backtesterCalls !== 1 || saved.executionAuthority !== "NONE" || saved.profitabilityProven !== false || saved.promotionEligible !== false || saved.champion !== null || saved.evidenceCredit !== 0 || saved.wfStatus !== result.wfStatus || saved.oosStatus !== result.oosStatus || saved.holdoutStatus !== result.holdoutStatus || saved.wfEvidencePresent !== false || saved.oosEvidencePresent !== false || saved.holdoutEvidencePresent !== false || saved.statisticalFirewallPass !== false || saved.statisticalFirewallStatus !== "MISSING_EVIDENCE" || typeof saved.resultArtifactDigest !== "string" || !/^[a-f0-9]{64}$/.test(saved.resultArtifactDigest) || saved.resultArtifactDigest !== sha256Canonical(publication.artifact) || !resultMatches(row2(publication.artifact), source)) return reject("DURABLE_RESULT_READBACK_MISMATCH");
      if (input.resultArtifactDigest != null && input.resultArtifactDigest !== saved.resultArtifactDigest) return reject("CANONICAL_ARTIFACT_DIGEST_MISMATCH");
      const current = await this.admit(input.dsl);
      if (!current.result.researchBundleReady || current.result.bundleDigest !== result.bundleDigest) return reject("CANONICAL_READBACK_MISMATCH");
      return {
        ...result,
        backtestSubmitted: true,
        backtestCompleted: true,
        backtestStatus: "COMPLETED",
        backtesterCalls: 0,
        resultArtifactDigest: saved.resultArtifactDigest,
        publicationStatus: "READBACK_VERIFIED",
        receipt: { ...material, requestDigest, submittedAt }
      };
    } catch {
      return reject("DURABLE_RESULT_READBACK_UNAVAILABLE");
    }
  }
  async admit(rawDsl) {
    const result = blank();
    let source = {}, backtestInput = null;
    const add = (key2, blockers, missing = false) => {
      const unique2 = [...new Set(blockers)];
      result.components.push({ key: key2, status: unique2.length ? missing ? "MISSING_EVIDENCE" : "BLOCKED_DATA" : "READY", blockers: unique2 });
      result.blockers.push(...unique2);
    };
    try {
      if (JSON.stringify(rawDsl).length > 32e3) throw new Error("DSL_TOO_LARGE");
      const dsl = createSafeStrategyDslV1(rawDsl);
      result.dslValid = true;
      result.dslDigest = dsl.dslHash;
      const now = (this.deps.now ?? Date.now)();
      if (!positive5(now)) throw new Error("CLOCK_INVALID");
      try {
        source = row2(structuredClone(await this.deps.readCanonicalBundle?.(dsl.dslHash) ?? null));
      } catch {
        result.blockers.push("CANONICAL_BUNDLE_SOURCE_UNAVAILABLE");
      }
      const strategy = row2(source.strategy), dataset = row2(source.dataset), identity = row2(dataset.identity);
      const formula = row2(source.formulaCandidate), generated = row2(source.generatedCandidate);
      const canonicalIdentity = resolveCanonicalStrategyIdentity(strategy);
      const strategyErrors = [];
      if (canonicalIdentity.status !== "IDENTITY_COMPLETE") strategyErrors.push("STRATEGY_IDENTITY_MISSING_OR_INVALID");
      if (source.schemaVersion !== "research-bundle-source-v1") strategyErrors.push("CANONICAL_BUNDLE_SOURCE_MISSING");
      if (source.evidenceClass !== "CANONICAL" && !(source.evidenceClass === "TEST_ONLY" && this.deps.allowTestEvidence === true) || this.deps.allowTestEvidence !== true && /TEST_ONLY|FIXTURE|SYNTHETIC/i.test(String(identity.sourceType)))
        strategyErrors.push("NON_CANONICAL_EVIDENCE_CLASS");
      try {
        const canonicalDsl = createSafeStrategyDslV1(source.dsl);
        assertFormulaCandidateV1(formula);
        if (canonicalDsl.dslHash !== dsl.dslHash || formula.dslHash !== dsl.dslHash || formula.formulaHash !== strategy.formulaHash || generated.parameterIdentity !== strategy.parameterHash || formula.market !== strategy.market || formula.direction !== strategy.direction || formula.timeframe !== strategy.timeframe || strategy.market !== dsl.market || strategy.timeframe !== dsl.timeframe || strategy.direction !== dsl.direction || formula.strategyFamily !== strategy.strategyFamily) strategyErrors.push("STRATEGY_DSL_IDENTITY_MISMATCH");
        buildEvidenceBackedFormulaExecutionParametersV1({ formulaCandidate: formula, generatedCandidate: generated });
        createEvidenceBackedFormulaSignalEvaluatorV1({ formulaCandidate: formula, generatedCandidate: generated });
      } catch {
        strategyErrors.push("CANONICAL_FORMULA_BINDING_INVALID");
      }
      result.strategyIdentityDigest = canonicalIdentity.strategyIdentityDigest;
      add("strategy", source.strategy ? strategyErrors : ["STRATEGY_IDENTITY_MISSING_OR_INVALID", "CANONICAL_BUNDLE_SOURCE_MISSING"], !source.strategy);
      const model = researchBundleModelIdentity(source, now, this.deps.allowTestEvidence === true);
      result.modelIdentityDigest = model.modelIdentityDigest;
      result.featureOrderDigest = model.featureOrderDigest;
      result.preprocessingVersion = model.preprocessingVersion;
      add("model", model.modelBlockers, !source.modelReference);
      add("feature", model.featureBlockers, !source.modelReference);
      const scope = {
        datasetId: dataset.id,
        datasetDigest: identity.datasetDigest,
        market: dsl.market,
        symbol: identity.symbol,
        timeframe: dsl.timeframe,
        researchCodeSha: strategy.researchCodeSha
      };
      const dataErrors = [], candles = rows(dataset.rows);
      if (!text2(dataset.id) || !text2(identity.datasetDigest)) dataErrors.push("DATASET_IDENTITY_MISSING");
      if (identity.market !== dsl.market || identity.symbol !== row2(source.riskSizingInput).symbol || dataset.purpose !== "STRATEGY_OHLCV" || /PUBLIC_FORWARD|LIQUIDITY_CALIBRATION/i.test(String(identity.sourceType)))
        dataErrors.push("DATASET_SCOPE_MISMATCH");
      if (identity.timeframe !== dsl.timeframe) dataErrors.push("DATASET_TIMEFRAME_MISMATCH");
      if (dataset.immutable !== true) dataErrors.push("DATASET_NOT_IMMUTABLE");
      const receipt = sealed(dataset.receipt);
      if (!receipt || !scoped(receipt, scope) || receipt.datasetIdentityId !== identity.datasetIdentityId || receipt.rowCount !== candles.length || dataset.id !== strategy.datasetId || identity.datasetDigest !== strategy.datasetDigest || identity.researchCodeSha !== strategy.researchCodeSha) dataErrors.push("DATASET_RECEIPT_INVALID");
      try {
        const rebuilt = buildResearchDatasetIdentity({ ...identity, rows: dataset.rows });
        if (rebuilt.datasetIdentityId !== identity.datasetIdentityId || !text2(identity.sourceDigest)) dataErrors.push("DATASET_RECEIPT_INVALID");
      } catch {
        dataErrors.push("DATASET_RECEIPT_INVALID");
      }
      if (dataset.pointInTimeSafe !== true || dataset.leakageStatus !== "CLEAR" || identity.dataQualityStatus !== "VERIFIED" || identity.missingIntervalCount !== 0 || identity.duplicateRowCount !== 0 || !positive5(dataset.observedAtMs) || dataset.observedAtMs > now) dataErrors.push("DATASET_RECEIPT_INVALID");
      const candleTimes = candles.map((c) => c.timestamp), candleSet = new Set(candleTimes);
      if (!positive5(dataset.observationIntervalMs) || dataset.observationIntervalMs !== Number(dsl.timeframe.slice(0, -1)) * ({ m: 6e4, h: 36e5, d: 864e5 }[dsl.timeframe.slice(-1)] ?? NaN))
        dataErrors.push("DATASET_TIMEFRAME_MISMATCH");
      if (!candles.length || candles.length > 25e4 || candles.some((c, i) => !positive5(c.timestamp) || !Number.isSafeInteger(c.timestamp) || c.timestamp > now || i > 0 && Number(c.timestamp) <= Number(candles[i - 1].timestamp) || !["open", "high", "low", "close"].every((k) => positive5(c[k])) || !nonnegative(c.volume) || Number(c.high) < Math.max(Number(c.open), Number(c.close), Number(c.low)) || Number(c.low) > Math.min(Number(c.open), Number(c.close)))) dataErrors.push("DATASET_RECEIPT_INVALID");
      if (candles[0]?.timestamp !== identity.actualStart || candles.at(-1)?.timestamp !== identity.actualEnd || Date.parse(String(strategy.datasetStart)) !== identity.actualStart || Date.parse(String(strategy.datasetEnd)) !== identity.actualEnd)
        dataErrors.push("DATASET_RECEIPT_INVALID");
      add("dataset", source.dataset ? dataErrors : ["DATASET_IDENTITY_MISSING"], !source.dataset);
      const splitPolicy = sealed(source.splitPolicy), split = sealed(source.splitReceipt), splitErrors = [];
      if (!source.splitPolicy) splitErrors.push("FROZEN_SPLIT_POLICY_MISSING");
      if (!source.splitReceipt) splitErrors.push("FROZEN_SPLIT_RECEIPT_MISSING");
      if (!splitPolicy || !split || !scoped(splitPolicy, scope) || !scoped(split, scope) || split?.policyDigest !== row2(source.splitPolicy).digest) splitErrors.push("FROZEN_SPLIT_RECEIPT_INVALID");
      const assignment = row2(split?.assignments);
      const train = times(assignment.TRAIN), validation = times(assignment.VALIDATION), oos = times(assignment.OOS);
      const all = [...train, ...validation, ...oos];
      if (!train.length || !validation.length || !oos.length || !same(splitPolicy?.assignments, split?.assignments) || !same(identity.splitContract, split?.assignments) || all.length !== candleTimes.length || all.some((t) => !candleSet.has(t)) || split?.untouchedOos !== true) splitErrors.push("FROZEN_SPLIT_RECEIPT_INVALID");
      if (new Set(all).size !== all.length || maximum(train) >= minimum(validation) || maximum(validation) >= minimum(oos))
        splitErrors.push("ASSIGNMENT_OVERLAP");
      if (!positive5(splitPolicy?.frozenAtMs) || !positive5(splitPolicy?.firstOutcomeObservedAtMs) || !positive5(split?.observedAtMs) || Number(splitPolicy?.frozenAtMs) >= Number(splitPolicy?.firstOutcomeObservedAtMs) || Number(splitPolicy?.frozenAtMs) >= Number(split?.observedAtMs) || Number(split?.observedAtMs) > now || Number(splitPolicy?.firstOutcomeObservedAtMs) > Number(split?.observedAtMs) || Number(splitPolicy?.frozenAtMs) >= Number(dataset.observedAtMs)) splitErrors.push("SPLIT_RETROSPECTIVE");
      const splitMissing = !source.splitPolicy || !source.splitReceipt;
      add("split", splitMissing ? splitErrors.filter((code) => code.endsWith("_MISSING")) : splitErrors, splitMissing);
      const riskErrors = [], risk = row2(source.riskPolicy), sizingInput = row2(source.riskSizingInput);
      if (!source.riskPolicy) riskErrors.push("RISK_POLICY_RECORD_MISSING");
      const producer = createAuthoritativePaperGenericRiskPolicyProducer({ now: () => now, readCanonicalRecord: async () => source.riskPolicy });
      const policy = await producer({
        market: dsl.market,
        symbol: String(identity.symbol ?? ""),
        strategyScope: String(strategy.strategyId ?? ""),
        researchCodeSha: String(strategy.researchCodeSha ?? "")
      });
      if (!fresh3(risk, now)) riskErrors.push("RISK_POLICY_STALE");
      if (risk.researchCodeSha !== strategy.researchCodeSha) riskErrors.push("RISK_POLICY_RESEARCH_SHA_MISMATCH");
      if (policy.blockers.some((b) => /SCOPE|SYMBOL|MARKET/.test(b))) riskErrors.push("RISK_POLICY_SCOPE_MISMATCH");
      if (policy.status !== "PRESENT") riskErrors.push(...policy.blockers);
      if (risk.policyId !== formula.riskPolicyIdentity || risk.policyVersion !== strategy.riskPolicyVersion || sizingInput.market !== dsl.market || sizingInput.symbol !== identity.symbol || sizingInput.strategyScope !== strategy.strategyId || sizingInput.researchCodeSha !== strategy.researchCodeSha || sizingInput.side !== dsl.direction) riskErrors.push("RISK_POLICY_SCOPE_MISMATCH");
      const sizing = buildAuthoritativePaperRiskSizingEvidence({ ...sizingInput, riskPolicy: policy.policyEvidence }, now);
      if (sizing.status !== "PRESENT" || !sizing.valid || !sizing.eligible) riskErrors.push("RISK_SIZING_VALIDATION_BLOCKED", ...sizing.blockers);
      add("risk", source.riskPolicy ? riskErrors : ["RISK_POLICY_RECORD_MISSING"], !source.riskPolicy);
      const costErrors = [], cost = sealed(source.costPolicy), components = row2(cost?.components);
      if (!cost || row2(source.costPolicy).id !== formula.costPolicyIdentity || strategy.costPolicyVersion !== row2(source.costPolicy).id)
        costErrors.push("FULL_COST_LINEAGE_MISMATCH");
      if (!cost || !scoped(cost, scope) || !text2(cost.bucket)) costErrors.push("FULL_COST_SCOPE_MISMATCH");
      for (const key2 of COST_KEYS) {
        const component = row2(components[key2]);
        if (!Object.hasOwn(components, key2)) costErrors.push("FULL_COST_COMPONENT_MISSING:" + key2);
        if (!scoped(component, scope) || component.bucket !== cost?.bucket) costErrors.push("FULL_COST_SCOPE_MISMATCH");
        if (!text2(component.source) || !Array.isArray(component.provenance) || !component.provenance.length || !component.provenance.every(text2) || !fresh3(component, now)) costErrors.push("FULL_COST_LINEAGE_MISMATCH");
        const v = component.value;
        const valid = key2 === "commission" ? nonnegative(row2(v).entryFeeRate) && nonnegative(row2(v).exitFeeRate) : key2 === "latency" ? Number.isSafeInteger(row2(v).bars) && nonnegative(row2(v).bars) && nonnegative(row2(v).driftRate) : key2 === "funding" ? Array.isArray(v) && v.every((f) => positive5(row2(f).timestamp) && finite9(row2(f).rate)) : nonnegative(v);
        if (!valid) costErrors.push("FULL_COST_INCOMPLETE");
      }
      add("fullCost", source.costPolicy ? costErrors : ["FULL_COST_INCOMPLETE"], !source.costPolicy);
      const oosPolicy = sealed(source.oosPolicy), wf = sealed(source.wfPolicy), holdout = sealed(source.holdoutPolicy);
      const frozen = (p) => p && positive5(p.frozenAtMs) && p.frozenAtMs <= Number(splitPolicy?.frozenAtMs) && p.frozenAtMs < Number(splitPolicy?.firstOutcomeObservedAtMs);
      const oosErrors = !oosPolicy ? ["OOS_HORIZON_POLICY_MISSING"] : [];
      if (oosPolicy && (!scoped(oosPolicy, scope) || !frozen(oosPolicy) || oosPolicy.untouched !== true || oosPolicy.splitReceiptDigest !== row2(source.splitReceipt).digest || oosPolicy.startTime !== minimum(oos) || oosPolicy.endTime !== maximum(oos))) oosErrors.push("CONTAMINATION_RISK");
      add("oos", oosErrors, !source.oosPolicy);
      const wfErrors = !wf ? ["WF_POLICY_MISSING"] : [], windows = rows(wf?.windows);
      if (wf && (!scoped(wf, scope) || !frozen(wf) || !windows.length || windows.some((w) => {
        const t = times(w.train), v = times(w.validation);
        return !t.length || !v.length || t.some((n) => !train.includes(n)) || v.some((n) => !validation.includes(n)) || maximum(t) >= minimum(v);
      }))) wfErrors.push("CONTAMINATION_RISK");
      add("wf", wfErrors, !source.wfPolicy);
      const holdoutErrors = !holdout ? ["HOLDOUT_IDENTITY_MISSING"] : [], held = times(holdout?.assignments);
      if (holdout && (!text2(holdout.datasetId) || holdout.datasetId === dataset.id || !text2(holdout.firewallIdentity) || !frozen(holdout) || holdout.locked !== true || !held.length || held.some((t) => all.includes(t)) || minimum(held) <= maximum(all) || holdout.startTime !== minimum(held) || holdout.endTime !== maximum(held) || ["market", "symbol", "timeframe", "researchCodeSha"].some((k) => holdout[k] !== scope[k]) || ["outcomes", "metrics", "results"].some((k) => Object.hasOwn(holdout, k)))) holdoutErrors.push("CONTAMINATION_RISK");
      add("holdout", holdoutErrors, !source.holdoutPolicy);
      result.holdoutStatus = holdout && !holdoutErrors.length ? "LOCKED" : "NOT_EVALUATED";
      result.blockers = [...new Set(result.blockers)];
      result.researchBundleReady = result.blockers.length === 0;
      if (result.researchBundleReady) {
        result.bundleDigest = sha256Canonical(source);
        const bt = row2(source.backtest), costs = (key2) => row2(components[key2]).value, executionErrors = [];
        if (!positive5(bt.initialCapital) || !positive5(bt.maximumCapitalFraction) || bt.maximumCapitalFraction > 1 || !positive5(bt.quantityStep) || bt.initialCapital !== sizing.equity || bt.quantityStep !== row2(row2(sizingInput.contractRulesEvidence).rules).quantityStep) executionErrors.push("BACKTEST_EXPLICIT_RISK_INPUT_MISSING");
        if (costs("liquidityImpact") !== 0 || costs("partialFillImpact") !== 0) executionErrors.push("BACKTEST_COST_ADAPTER_UNSUPPORTED");
        if (!this.deps.submissions) executionErrors.push("DURABLE_SUBMISSION_STORE_MISSING");
        result.blockers.push(...executionErrors);
        result.backtestExecutable = executionErrors.length === 0;
        result.backtestStatus = result.backtestExecutable ? "NOT_SUBMITTED" : "BLOCKED_DATA";
        if (result.backtestExecutable) backtestInput = {
          market: dsl.market,
          symbol: identity.symbol,
          timeframe: dsl.timeframe,
          side: dsl.direction.toLowerCase(),
          candles: candles.filter((c) => train.includes(Number(c.timestamp))),
          initialCapital: bt.initialCapital,
          riskModel: {
            riskPerTrade: Number(risk.riskPercent) / 100,
            leverage: risk.requestedLeverage,
            maximumCapitalFraction: bt.maximumCapitalFraction,
            quantityStep: bt.quantityStep
          },
          costModel: {
            ...row2(costs("commission")),
            taxRate: costs("tax"),
            spreadRate: costs("spread"),
            slippageRate: costs("slippage"),
            latencyBars: row2(costs("latency")).bars,
            latencyDriftRate: row2(costs("latency")).driftRate
          },
          fundingRates: costs("funding")
        };
      }
      return { result, source, backtestInput };
    } catch {
      return { result: block({ ...result, researchBundleReady: false }, result.dslValid ? "CANONICAL_BUNDLE_INVALID" : "DSL_INVALID"), source: {}, backtestInput: null };
    }
  }
  async submit(userId, request) {
    const input = row2(request);
    if (!text2(userId) || Object.keys(input).sort().join(",") !== "bundleDigest,dsl,strategyIdentityDigest")
      return block(blank(), "INVALID_RESEARCH_SUBMISSION");
    const { result, source, backtestInput } = await this.admit(input.dsl);
    if (!result.backtestExecutable || !backtestInput) return result;
    if (input.bundleDigest !== result.bundleDigest || input.strategyIdentityDigest !== result.strategyIdentityDigest)
      return block(result, "CANONICAL_READBACK_MISMATCH");
    const material = submissionMaterial(source, result), { strategyIdentity } = material, dataset = row2(source.dataset);
    const requestDigest = sha256Canonical(material), store = this.deps.submissions;
    const running = {
      ...result,
      backtestSubmitted: true,
      backtestStatus: "RUNNING",
      receipt: { ...material, requestDigest, submittedAt: (this.deps.now ?? Date.now)() }
    };
    let reservation;
    try {
      reservation = await store.reserve(requestDigest, structuredClone(running));
    } catch {
      return block(result, "SUBMISSION_PERSISTENCE_UNAVAILABLE");
    }
    if (!reservation || typeof reservation.acquired !== "boolean") return block(result, "SUBMISSION_RECEIPT_MISMATCH");
    if (!reservation.acquired) {
      const prior = row2(reservation.receipt), saved = row2(prior.receipt), { submittedAt, ...savedMaterial } = saved;
      const safetyKeys = [
        "executionAuthority",
        "promotionEligible",
        "profitabilityProven",
        "champion",
        "evidenceCredit",
        "wfEvidencePresent",
        "oosEvidencePresent",
        "holdoutEvidencePresent",
        "statisticalFirewallPass",
        "statisticalFirewallStatus",
        "wfStatus",
        "oosStatus"
      ];
      if (!same(savedMaterial, { ...material, requestDigest }) || !positive5(submittedAt) || submittedAt > (this.deps.now ?? Date.now)() || !safetyKeys.every((k) => prior[k] === result[k]) || prior.holdoutStatus !== result.holdoutStatus || !["RUNNING", "COMPLETED", "FAILED", "BLOCKED_DATA"].includes(String(prior.backtestStatus)) || ![0, 1].includes(Number(prior.backtesterCalls)) || prior.backtestSubmitted !== true || prior.backtestCompleted !== (prior.backtestStatus === "COMPLETED") || prior.backtestCompleted && (prior.backtesterCalls !== 1 || !/^[a-f0-9]{64}$/.test(String(prior.resultArtifactDigest))))
        return block(result, "SUBMISSION_RECEIPT_MISMATCH");
      return {
        ...result,
        backtestSubmitted: true,
        backtestCompleted: prior.backtestCompleted,
        backtestStatus: prior.backtestStatus,
        backtesterCalls: Number(prior.backtesterCalls),
        receipt: { ...material, requestDigest, submittedAt },
        resultArtifactDigest: prior.backtestCompleted ? String(prior.resultArtifactDigest) : null,
        blockers: prior.backtestStatus === "FAILED" || prior.backtestStatus === "BLOCKED_DATA" ? ["PRIOR_SUBMISSION_BLOCKED_OR_FAILED"] : []
      };
    }
    let completed, calls = 0, artifact;
    try {
      const rechecked = await this.admit(input.dsl);
      if (!rechecked.result.backtestExecutable || rechecked.result.bundleDigest !== result.bundleDigest) {
        const blocked2 = block(running, "CANONICAL_READBACK_MISMATCH");
        await store.complete(requestDigest, blocked2);
        return blocked2;
      }
      const formulaCandidate = row2(source.formulaCandidate), generatedCandidate = row2(source.generatedCandidate);
      const parameters = buildEvidenceBackedFormulaExecutionParametersV1({ formulaCandidate, generatedCandidate });
      const evaluator = createEvidenceBackedFormulaSignalEvaluatorV1({ formulaCandidate, generatedCandidate });
      const training = times(row2(row2(row2(source.splitReceipt).payload).assignments).TRAIN);
      calls += 1;
      const raw = row2(await (this.deps.runBacktest ?? runOnePassCandidateBacktestV1)({
        formulaCandidate,
        generatedCandidate,
        datasetIdentity: dataset.id,
        backtestInput,
        executionParameters: parameters,
        ...evaluator,
        period: { startTime: minimum(training), endTime: maximum(training), includeFinalHoldout: false },
        finalHoldout: false,
        liquidityImpactEvidence: row2(row2(row2(source.costPolicy).payload).components).liquidityImpact,
        strategyIdentity,
        researchBundleIdentity: result.bundleDigest,
        dslDigest: result.dslDigest
      }));
      const success = resultMatches(raw, source);
      if (success) artifact = structuredClone(raw);
      completed = {
        ...running,
        backtesterCalls: 1,
        backtestCompleted: success,
        backtestStatus: success ? "COMPLETED" : "FAILED",
        resultArtifactDigest: success ? sha256Canonical(raw) : null,
        blockers: success ? [] : [raw.status === "PASS" ? "BACKTEST_RESULT_IDENTITY_MISMATCH" : "CANONICAL_BACKTEST_FAILED"]
      };
    } catch {
      completed = { ...running, backtesterCalls: calls, backtestStatus: "FAILED", blockers: ["CANONICAL_BACKTEST_FAILED"] };
    }
    try {
      await store.complete(requestDigest, structuredClone(completed), artifact);
    } catch {
      return { ...completed, backtestStatus: "FAILED", backtestCompleted: false, blockers: ["SUBMISSION_COMPLETION_UNCONFIRMED"] };
    }
    return completed;
  }
};

// src/services/research-bundle-file-store.service.ts
var row3 = (value) => value !== null && typeof value === "object" && !Array.isArray(value) ? value : {};
var digest2 = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
var errno = (error, code) => row3(error).code === code;
var MAX_BYTES = 64 * 1024 * 1024;
function key(value) {
  if (!digest2(value)) throw new Error("RESEARCH_STORAGE_KEY_INVALID");
  return value;
}
async function directory(path) {
  if (!isAbsolute2(path)) throw new Error("RESEARCH_STORAGE_ROOT_MUST_BE_ABSOLUTE");
  const normalized = resolve(path), info = await lstat(normalized);
  if (!info.isDirectory() || info.isSymbolicLink() || resolve(await realpath(normalized)) !== normalized)
    throw new Error("RESEARCH_STORAGE_DIRECTORY_UNSAFE");
  return normalized;
}
async function readJson(path) {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink() || info.size <= 0 || info.size > MAX_BYTES)
    throw new Error("RESEARCH_STORAGE_FILE_INVALID");
  return JSON.parse(await readFile2(path, "utf8"));
}
async function syncDirectory(path) {
  if (process.platform === "win32") return;
  const handle = await open2(path, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}
async function publishOnce(path, name, value) {
  const bytes2 = JSON.stringify(value) + "\n";
  if (Buffer.byteLength(bytes2) > MAX_BYTES) throw new Error("RESEARCH_STORAGE_RECORD_TOO_LARGE");
  const temporary = join(path, `.pending-${randomUUID()}`);
  const handle = await open2(temporary, "wx", 384);
  try {
    await handle.writeFile(bytes2, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await link(temporary, join(path, name));
    await syncDirectory(path);
  } finally {
    await unlink(temporary);
  }
}
function receiptFor(value, expectedKey) {
  const r = row3(value), receipt = row3(r.receipt), { requestDigest, submittedAt, ...material } = receipt;
  if (r.schemaVersion !== "research-bundle-resolution-v1" || requestDigest !== expectedKey || sha256Canonical(material) !== expectedKey || typeof submittedAt !== "number" || !Number.isSafeInteger(submittedAt) || submittedAt <= 0 || r.executionAuthority !== "NONE" || r.profitabilityProven !== false || r.promotionEligible !== false || r.champion !== null || r.evidenceCredit !== 0 || r.wfEvidencePresent !== false || r.oosEvidencePresent !== false || r.holdoutEvidencePresent !== false || r.statisticalFirewallPass !== false || r.statisticalFirewallStatus !== "MISSING_EVIDENCE" || r.wfStatus !== "NOT_EVALUATED" || r.oosStatus !== "NOT_EVALUATED" || r.holdoutStatus !== "LOCKED" || r.backtestSubmitted !== true || !["RUNNING", "COMPLETED", "FAILED", "BLOCKED_DATA"].includes(String(r.backtestStatus)) || r.backtesterCalls !== 0 && r.backtesterCalls !== 1 || r.backtestCompleted !== (r.backtestStatus === "COMPLETED") || ["strategyIdentityDigest", "dslDigest", "bundleDigest", "datasetDigest", "splitReceiptDigest", "modelIdentityDigest", "featureOrderDigest"].some((k) => !digest2(receipt[k])) || ["strategyIdentityDigest", "dslDigest", "bundleDigest", "modelIdentityDigest", "featureOrderDigest", "preprocessingVersion"].some((k) => r[k] !== receipt[k]))
    throw new Error("RESEARCH_STORAGE_RECEIPT_INVALID");
  return value;
}
function createResearchBundleFileStore(stateRoot) {
  async function submissionDirectory(requestKey, create = false) {
    const root = await directory(stateRoot), submissions = join(root, "submissions");
    if (create) await mkdir2(submissions, { recursive: true, mode: 448 });
    await directory(submissions);
    return join(submissions, key(requestKey));
  }
  async function completed(path, requestKey) {
    let value;
    try {
      value = await readJson(join(path, "completion.json"));
    } catch (error) {
      if (errno(error, "ENOENT")) return null;
      throw error;
    }
    const record3 = row3(value), receipt = receiptFor(record3.receipt, requestKey);
    if (record3.schemaVersion !== "research-submission-publication-v1" || record3.requestKey !== requestKey || receipt.backtestStatus === "RUNNING" || receipt.backtestCompleted && (receipt.backtesterCalls !== 1 || !digest2(receipt.resultArtifactDigest) || receipt.resultArtifactDigest !== sha256Canonical(record3.artifact)))
      throw new Error("RESEARCH_STORAGE_PUBLICATION_INVALID");
    return { receipt, artifact: record3.artifact };
  }
  return {
    async readCanonicalBundle(dslDigest) {
      const root = await directory(stateRoot), catalog = await directory(join(root, "catalog"));
      let value;
      try {
        value = await readJson(join(catalog, key(dslDigest) + ".json"));
      } catch (error) {
        if (errno(error, "ENOENT")) return null;
        throw error;
      }
      const envelope = row3(value);
      if (envelope.schemaVersion !== "research-bundle-catalog-entry-v1" || envelope.dslDigest !== dslDigest || !digest2(envelope.bundleDigest) || envelope.bundleDigest !== sha256Canonical(envelope.bundle) || row3(envelope.bundle).evidenceClass !== "CANONICAL")
        throw new Error("RESEARCH_CATALOG_BINDING_INVALID");
      return envelope.bundle;
    },
    submissions: {
      async reserve(requestKey, supplied) {
        const receipt = receiptFor(supplied, key(requestKey));
        if (receipt.backtestStatus !== "RUNNING" || receipt.backtesterCalls !== 0 || receipt.resultArtifactDigest !== null)
          throw new Error("RESEARCH_STORAGE_RESERVATION_INVALID");
        const path = await submissionDirectory(requestKey, true);
        try {
          await mkdir2(path, { mode: 448 });
        } catch (error) {
          if (!errno(error, "EEXIST")) throw error;
          await directory(path);
          const reservation = receiptFor(await readJson(join(path, "reservation.json")), requestKey);
          const prior = await completed(path, requestKey);
          if (prior && sha256Canonical(prior.receipt.receipt) !== sha256Canonical(reservation.receipt)) throw new Error("RESEARCH_STORAGE_RESERVATION_MISMATCH");
          return { acquired: false, receipt: prior?.receipt ?? reservation };
        }
        await syncDirectory(join(path, ".."));
        await publishOnce(path, "reservation.json", receipt);
        return { acquired: true, receipt };
      },
      async complete(requestKey, supplied, artifact) {
        const path = await directory(await submissionDirectory(requestKey));
        const reservation = receiptFor(await readJson(join(path, "reservation.json")), requestKey), receipt = receiptFor(supplied, requestKey);
        if (sha256Canonical(reservation.receipt) !== sha256Canonical(receipt.receipt) || receipt.backtestStatus === "RUNNING" || (receipt.backtestCompleted ? !artifact || receipt.resultArtifactDigest !== sha256Canonical(artifact) || receipt.backtesterCalls !== 1 : artifact !== void 0))
          throw new Error("RESEARCH_STORAGE_COMPLETION_INVALID");
        await publishOnce(path, "completion.json", { schemaVersion: "research-submission-publication-v1", requestKey, receipt, artifact: artifact ?? null });
      },
      async read(requestKey) {
        let path;
        try {
          path = await directory(await submissionDirectory(requestKey));
        } catch (error) {
          if (errno(error, "ENOENT")) return null;
          throw error;
        }
        const reservation = receiptFor(await readJson(join(path, "reservation.json")), requestKey);
        const publication = await completed(path, requestKey);
        if (publication && sha256Canonical(reservation.receipt) !== sha256Canonical(publication.receipt.receipt)) throw new Error("RESEARCH_STORAGE_RESERVATION_MISMATCH");
        return publication?.receipt.backtestCompleted ? publication : null;
      }
    }
  };
}
async function publishResearchCanonicalBundleSource(input) {
  const root = await directory(input.stateRoot), catalog = await directory(join(root, "catalog"));
  const bundle = structuredClone(input.bundle);
  const storage = createResearchBundleFileStore(root);
  const service = new ResearchBundleService({
    readCanonicalBundle: async () => {
      const candidate = row3(bundle);
      return candidate.schemaVersion === "research-bundle-source-v1" && candidate.evidenceClass === "CANONICAL" ? structuredClone(candidate) : null;
    },
    submissions: storage.submissions,
    now: input.now
  });
  const resolution = await service.resolve(input.dsl);
  if (!resolution.dslValid || !digest2(resolution.dslDigest) || !digest2(resolution.bundleDigest) || !resolution.researchBundleReady || !resolution.backtestExecutable || resolution.blockers.length !== 0 || resolution.components.some((component) => component.status !== "READY") || resolution.evidenceCredit !== 0 || resolution.profitabilityProven !== false || resolution.executionAuthority !== "NONE") throw new Error("RESEARCH_CATALOG_SOURCE_INVALID");
  const dslDigest = resolution.dslDigest, bundleDigest = sha256Canonical(bundle);
  if (bundleDigest !== resolution.bundleDigest) throw new Error("RESEARCH_CATALOG_SOURCE_CHANGED");
  const envelope = {
    schemaVersion: "research-bundle-catalog-entry-v1",
    dslDigest,
    bundleDigest,
    bundle
  };
  try {
    await publishOnce(catalog, dslDigest + ".json", envelope);
  } catch (error) {
    if (errno(error, "EEXIST")) throw new Error("RESEARCH_CATALOG_ENTRY_EXISTS");
    throw error;
  }
  const readback = await storage.readCanonicalBundle(dslDigest);
  if (sha256Canonical(readback) !== bundleDigest) throw new Error("RESEARCH_CATALOG_READBACK_MISMATCH");
  return {
    schemaVersion: "research-canonical-bundle-publication-v1",
    dslDigest,
    bundleDigest,
    publicationStatus: "READBACK_VERIFIED",
    evidenceCredit: 0,
    profitabilityProven: false,
    executionAuthority: "NONE"
  };
}

// ../market-prediction-lab/src/adaptive-runtime-owner-capabilities-v1.js
import { createHash as createHash16 } from "node:crypto";

// ../market-prediction-lab/src/adaptive-multi-market-tournament-runtime-adapter-v1.js
import { createHash as createHash13 } from "node:crypto";

// ../market-prediction-lab/src/adaptive-multi-market-tournament-orchestrator-v1.js
import { createHash as createHash11 } from "node:crypto";
var ADAPTIVE_TOURNAMENT_STAGES_V1 = Object.freeze([
  "FORMULA_CANDIDATE",
  "SANITY_CHECK",
  "DEVELOPMENT_BACKTEST",
  "DEVELOPMENT_BASE_COST",
  "BLIND_OOS",
  "PURGED_OOS",
  "WALK_FORWARD",
  "COST_STRESS",
  "REGIME_STRESS",
  "STATISTICAL_FIREWALL",
  "SHADOW_CANDIDATE",
  "FORWARD_CANDIDATE",
  "PAPER_ELIGIBLE"
]);
var HORIZONS = Object.freeze({
  SHORT: Object.freeze({ timeframe: "15m" }),
  SWING: Object.freeze({ timeframe: "1h" }),
  POSITION: Object.freeze({ timeframe: "1d" })
});
var MARKET_DEFINITIONS = Object.freeze({
  KR_STOCK: Object.freeze({
    directions: Object.freeze(["BUY"]),
    requirements: Object.freeze([
      "POINT_IN_TIME_UNIVERSE",
      "DELISTED_UNIVERSE_INCLUDED",
      "CORPORATE_ACTIONS",
      "SESSION_CALENDAR",
      "EXACT_TIMEFRAME_CLOSED_OHLCV",
      "IMMUTABLE_DATASET_IDENTITY",
      "COST_POLICY_IDENTITY"
    ])
  }),
  US_STOCK: Object.freeze({
    directions: Object.freeze(["BUY"]),
    requirements: Object.freeze([
      "POINT_IN_TIME_UNIVERSE",
      "DELISTED_UNIVERSE_INCLUDED",
      "CORPORATE_ACTIONS",
      "SESSION_CALENDAR",
      "EXACT_TIMEFRAME_CLOSED_OHLCV",
      "IMMUTABLE_DATASET_IDENTITY",
      "COST_POLICY_IDENTITY"
    ])
  }),
  CRYPTO_SPOT: Object.freeze({
    directions: Object.freeze(["BUY"]),
    requirements: Object.freeze([
      "PUBLIC_ONLY_SOURCE",
      "LISTING_HISTORY",
      "DELISTING_HISTORY",
      "EXACT_TIMEFRAME_CLOSED_OHLCV",
      "IMMUTABLE_DATASET_IDENTITY",
      "COST_POLICY_IDENTITY"
    ])
  }),
  CRYPTO_FUTURES: Object.freeze({
    directions: Object.freeze(["LONG", "SHORT"]),
    requirements: Object.freeze([
      "PUBLIC_ONLY_SOURCE",
      "EXACT_TIMEFRAME_CLOSED_OHLCV",
      "MARK_PRICE",
      "INDEX_PRICE",
      "FUNDING",
      "OPEN_INTEREST",
      "BASIS",
      "LIQUIDATION_RISK",
      "IMMUTABLE_DATASET_IDENTITY",
      "COST_POLICY_IDENTITY"
    ])
  })
});
var DIAGNOSTIC_FIELDS = Object.freeze([
  "dataCompleteness",
  "signalCoverage",
  "costCoverage",
  "familyDiversity",
  "computeCapacity"
]);
var MAXIMIZE_OBJECTIVES = Object.freeze([
  "netExpectancy",
  "profitFactor",
  "independentN",
  "walkForwardConsistency",
  "regimeCoverage"
]);
var MINIMIZE_OBJECTIVES = Object.freeze([
  "maximumDrawdown",
  "costSensitivity",
  "turnover",
  "parameterInstability",
  "concentration"
]);
function deepFreeze9(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  Object.values(value).forEach(deepFreeze9);
  return Object.freeze(value);
}
function buildProfiles() {
  const profiles = [];
  for (const [market, definition] of Object.entries(MARKET_DEFINITIONS)) {
    for (const [horizon, horizonDefinition] of Object.entries(HORIZONS)) {
      profiles.push(deepFreeze9({
        profileId: `${market}:${horizon}`,
        market,
        horizon,
        timeframe: horizonDefinition.timeframe,
        directions: definition.directions,
        requiredEvidence: definition.requirements
      }));
    }
  }
  return deepFreeze9(profiles.sort((left, right) => left.profileId.localeCompare(right.profileId)));
}
var ADAPTIVE_MULTI_MARKET_PROFILES_V1 = buildProfiles();
var PROFILE_BY_ID = new Map(ADAPTIVE_MULTI_MARKET_PROFILES_V1.map((profile) => [profile.profileId, profile]));

// ../market-prediction-lab/src/phase3-strategy-tournament-core-v1.js
import { createHash as createHash12 } from "node:crypto";
var PHASE3_SEARCH_STAGES = Object.freeze(["COARSE", "NARROW", "FINE"]);
var PHASE3_ELIMINATION_REASONS = Object.freeze([
  "BACKTEST_RUNTIME_ERROR",
  "BACKTEST_RESULT_INVALID",
  "BACKTEST_IDENTITY_MISMATCH",
  "CANONICAL_BACKTEST_OWNER_MISMATCH",
  "CANONICAL_BACKTEST_ENGINE_MISMATCH",
  "EXECUTION_EQUIVALENCE_MISSING",
  "TRAIN_DATASET_IDENTITY_MISMATCH",
  "VALIDATION_OR_OOS_LEAKAGE",
  "COST_EVIDENCE_MISSING",
  "COST_POLICY_IDENTITY_MISMATCH",
  "INSUFFICIENT_TRADES",
  "MAXIMUM_DRAWDOWN_EXCEEDED",
  "HARD_FILTER_METRIC_MISSING",
  "RANKING_METRIC_MISSING",
  "NON_FINITE_EVIDENCE",
  "NOT_SELECTED_FOR_NEXT_STAGE",
  "STATISTICAL_FIREWALL_FAIL",
  "STATISTICAL_EVIDENCE_INVALID"
]);
var BACKTEST_METRICS = Object.freeze([
  "grossReturn",
  "netReturn",
  "tradeCount",
  "winRate",
  "profitFactor",
  "maxDrawdown",
  "volatility",
  "sharpeLike"
]);

// ../market-prediction-lab/src/phase4-frozen-challenger-core-v1.js
var PHASE4_REASON_CODES = Object.freeze([
  "FINALIST_MISSING",
  "FINALIST_IDENTITY_INVALID",
  "FINALIST_SELECTION_POLICY_MISSING",
  "FINALIST_NOT_ADMISSIBLE",
  "FREEZE_POLICY_MISSING",
  "FREEZE_IDENTITY_MISMATCH",
  "PARAMETER_DIGEST_MISMATCH",
  "TOURNAMENT_LINEAGE_MISSING",
  "STATISTICAL_POLICY_MISSING",
  "PROSPECTIVE_BOUNDARY_MISSING",
  "RETROACTIVE_CREDIT_REJECTED",
  "HANDOFF_IDENTITY_MISMATCH",
  "VALIDATION_LEAKAGE_REJECTED",
  "OOS_LEAKAGE_REJECTED",
  "EXECUTION_LEDGER_CONTAMINATION",
  "FULL_COST_NOT_READY"
]);
var REQUIRED_FINALIST_FIELDS = Object.freeze([
  "candidateId",
  "strategyFamilyId",
  "strategyVersion",
  "parameterDigest",
  "parameters",
  "datasetIdentity",
  "datasetDigest",
  "searchPolicyDigest",
  "rankingPolicyDigest",
  "statisticalPolicyDigest",
  "tournamentRunId",
  "rank",
  "selectionReason"
]);
var ECONOMIC_IDENTITY_FIELDS = Object.freeze([
  "candidateId",
  "strategyFamily",
  "strategyVersion",
  "canonicalParameters",
  "parameterDigest",
  "marketType",
  "market",
  "provider",
  "symbol",
  "timeframe",
  "sidePolicy",
  "accountMode",
  "tournamentRunId",
  "rankingPolicyDigest",
  "statisticalPolicyDigest",
  "sourceFinalistDigest"
]);

// ../market-prediction-lab/src/phase4-prospective-runtime-handoff-v1.js
var STAGES = Object.freeze({
  prospective: "PROSPECTIVE_SAMPLE_ADMISSION",
  forward: "FORWARD",
  shadow: "SHADOW",
  paper: "PAPER"
});

// ../market-prediction-lab/src/adaptive-multi-market-tournament-runtime-adapter-v1.js
var CALLABLE_STAGES = Object.freeze(ADAPTIVE_TOURNAMENT_STAGES_V1.slice(0, 10));
var COMMON_PROPERTIES = Object.freeze({
  runtimeActivationAllowed: false,
  scheduleMutationAllowed: false,
  deploymentAllowed: false,
  finalHoldoutAccessAllowed: false,
  liveTradingAllowed: false,
  executionAuthority: "NONE"
});
var BINDING_REQUIREMENTS = Object.freeze({
  stageCheckpointExecutor: Object.freeze({
    ownerRefs: Object.freeze(["#551"]),
    capability: "TOURNAMENT_STAGE_CHECKPOINT_RESUME_V1",
    firstZero: "RESEARCH_TOURNAMENT_STAGE_CHECKPOINT_RESUME_PORT_MISSING",
    properties: Object.freeze({
      ...COMMON_PROPERTIES,
      checkpointResumeSupported: true,
      monolithicFullDepthOnly: false,
      finalHoldoutCallable: false,
      supportedStages: CALLABLE_STAGES
    })
  }),
  canonicalBundleSource: Object.freeze({
    ownerRefs: Object.freeze(["#821", "#833"]),
    capability: "AUTHENTIC_CANONICAL_BUNDLE_SOURCE_V1",
    firstZero: "AUTHENTIC_CANONICAL_BUNDLE_SOURCE_MISSING",
    properties: Object.freeze({
      ...COMMON_PROPERTIES,
      authenticOwnerPublishedCatalogRequired: true,
      testFixtureCreditAllowed: false,
      syntheticBundleAllowed: false
    })
  }),
  formulaCompiler: Object.freeze({
    ownerRefs: Object.freeze(["#550"]),
    capability: "BOUNDED_FORMULA_COMPILER_V1",
    firstZero: "BOUNDED_FORMULA_COMPILER_PORT_MISSING",
    properties: Object.freeze({
      ...COMMON_PROPERTIES,
      boundedDslOnly: true,
      arbitraryExecutableCodeAllowed: false,
      finalHoldoutFeedbackAllowed: false
    })
  }),
  canonicalBacktester: Object.freeze({
    ownerRefs: Object.freeze(["#690"]),
    capability: "ONE_PASS_EXECUTION_EQUIVALENT_BACKTESTER_V1",
    firstZero: "CANONICAL_BACKTESTER_PORT_MISSING",
    properties: Object.freeze({
      ...COMMON_PROPERTIES,
      onePassExecutionEquivalent: true,
      duplicateBacktesterAllowed: false,
      resultIdentityRequired: true
    })
  }),
  statisticalFirewall: Object.freeze({
    ownerRefs: Object.freeze(["#547"]),
    capability: "CANONICAL_STATISTICAL_FIREWALL_V1",
    firstZero: "CANONICAL_STATISTICAL_FIREWALL_PORT_MISSING",
    properties: Object.freeze({
      ...COMMON_PROPERTIES,
      originalCandidateFamilySizeRequired: true,
      dsrAndPboRequired: true,
      aiNumericAuthorityAllowed: false
    })
  })
});
var ADAPTIVE_TOURNAMENT_RUNTIME_BINDING_KEYS_V1 = Object.freeze(
  Object.keys(BINDING_REQUIREMENTS)
);
function deepFreeze10(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  Object.values(value).forEach(deepFreeze10);
  return Object.freeze(value);
}
function stagePortDefinitions() {
  const callable = {
    FORMULA_CANDIDATE: {
      mode: "CHECKPOINT_EXECUTOR_REQUIRED",
      bindingKeys: ["formulaCompiler", "stageCheckpointExecutor"],
      ownerRefs: ["#550", "#551"],
      canonicalOwnerStage: "FORMULA_CANDIDATE"
    },
    SANITY_CHECK: {
      mode: "CHECKPOINT_EXECUTOR_REQUIRED",
      bindingKeys: ["stageCheckpointExecutor"],
      ownerRefs: ["#551"],
      canonicalOwnerStage: "SANITY_CHECK"
    },
    DEVELOPMENT_BACKTEST: {
      mode: "CHECKPOINT_EXECUTOR_REQUIRED",
      bindingKeys: ["stageCheckpointExecutor", "canonicalBacktester"],
      ownerRefs: ["#551", "#690"],
      canonicalOwnerStage: "HISTORICAL_BACKTEST"
    },
    DEVELOPMENT_BASE_COST: {
      mode: "CHECKPOINT_EXECUTOR_REQUIRED",
      bindingKeys: ["stageCheckpointExecutor", "canonicalBacktester"],
      ownerRefs: ["#551", "#690"],
      canonicalOwnerStage: "HISTORICAL_BACKTEST_COST_EVIDENCE"
    },
    BLIND_OOS: {
      mode: "CHECKPOINT_EXECUTOR_REQUIRED",
      bindingKeys: ["stageCheckpointExecutor"],
      ownerRefs: ["#551"],
      canonicalOwnerStage: "OOS"
    },
    PURGED_OOS: {
      mode: "CHECKPOINT_EXECUTOR_REQUIRED",
      bindingKeys: ["stageCheckpointExecutor"],
      ownerRefs: ["#551"],
      canonicalOwnerStage: "PURGED_OOS"
    },
    WALK_FORWARD: {
      mode: "CHECKPOINT_EXECUTOR_REQUIRED",
      bindingKeys: ["stageCheckpointExecutor"],
      ownerRefs: ["#551"],
      canonicalOwnerStage: "WALK_FORWARD"
    },
    COST_STRESS: {
      mode: "CHECKPOINT_EXECUTOR_REQUIRED",
      bindingKeys: ["stageCheckpointExecutor", "canonicalBacktester"],
      ownerRefs: ["#551", "#690"],
      canonicalOwnerStage: "COST_STRESS"
    },
    REGIME_STRESS: {
      mode: "CHECKPOINT_EXECUTOR_REQUIRED",
      bindingKeys: ["stageCheckpointExecutor"],
      ownerRefs: ["#551"],
      canonicalOwnerStage: "REGIME_STRESS"
    },
    STATISTICAL_FIREWALL: {
      mode: "CHECKPOINT_EXECUTOR_REQUIRED",
      bindingKeys: ["stageCheckpointExecutor", "statisticalFirewall"],
      ownerRefs: ["#551", "#547"],
      canonicalOwnerStage: "STATISTICAL_FIREWALL"
    }
  };
  return ADAPTIVE_TOURNAMENT_STAGES_V1.map((stage, index) => {
    const priorStage = index === 0 ? null : ADAPTIVE_TOURNAMENT_STAGES_V1[index - 1];
    if (callable[stage]) {
      return deepFreeze10({
        stage,
        stageIndex: index,
        priorStage,
        ...callable[stage],
        executionAuthorized: false,
        automaticPromotionAllowed: false
      });
    }
    const handoffTarget = stage === "SHADOW_CANDIDATE" ? "CANONICAL_SHADOW_OWNER" : stage === "FORWARD_CANDIDATE" ? "CANONICAL_FORWARD_OWNER_CHAIN" : "CANONICAL_PAPER_OWNER_CHAIN";
    return deepFreeze10({
      stage,
      stageIndex: index,
      priorStage,
      mode: "HANDOFF_ONLY_EXISTING_OWNER_REQUIRED",
      bindingKeys: [],
      ownerRefs: [],
      canonicalOwnerStage: null,
      handoffTarget,
      executionAuthorized: false,
      automaticPromotionAllowed: false
    });
  });
}
var ADAPTIVE_TOURNAMENT_RUNTIME_STAGE_PORTS_V1 = deepFreeze10(stagePortDefinitions());
var PHASE4_ADAPTIVE_RUNTIME_OWNER_ROUTES_V1 = deepFreeze10({
  forward: {
    stage: "FORWARD",
    tournamentStage: "FORWARD_CANDIDATE",
    ownerTarget: "CANONICAL_FORWARD_OWNER_CHAIN"
  },
  shadow: {
    stage: "SHADOW",
    tournamentStage: "SHADOW_CANDIDATE",
    ownerTarget: "CANONICAL_SHADOW_OWNER"
  },
  paper: {
    stage: "PAPER",
    tournamentStage: "PAPER_ELIGIBLE",
    ownerTarget: "CANONICAL_PAPER_OWNER_CHAIN"
  }
});

// ../market-prediction-lab/src/research-tournament-stage-checkpoint-resume-v1.js
import { createHash as createHash14 } from "node:crypto";
var RESEARCH_TOURNAMENT_STAGE_CHECKPOINT_RESUME_STAGES_V1 = Object.freeze([
  "FORMULA_CANDIDATE",
  "SANITY_CHECK",
  "DEVELOPMENT_BACKTEST",
  "DEVELOPMENT_BASE_COST",
  "BLIND_OOS",
  "PURGED_OOS",
  "WALK_FORWARD",
  "COST_STRESS",
  "REGIME_STRESS",
  "STATISTICAL_FIREWALL"
]);
var STATUS_SET2 = new Set(RESEARCH_TOURNAMENT_STAGE_STATUSES);
var STAGE_INDEX2 = new Map(
  RESEARCH_TOURNAMENT_STAGE_CHECKPOINT_RESUME_STAGES_V1.map((stage, index) => [stage, index])
);
var COST_COMPONENTS2 = Object.freeze([
  "commission",
  "spread",
  "slippage",
  "tax",
  "funding",
  "latency",
  "liquidityImpact"
]);
var STAGE_DEFINITIONS = Object.freeze({
  FORMULA_CANDIDATE: Object.freeze({
    mode: "INTERNAL_IDENTITY_CHECK",
    canonicalOwnerStage: "FORMULA_CANDIDATE",
    ownerRefs: Object.freeze(["#550", "#551"]),
    callback: null
  }),
  SANITY_CHECK: Object.freeze({
    mode: "SINGLE_CANONICAL_CALLBACK",
    canonicalOwnerStage: "SANITY_CHECK",
    ownerRefs: Object.freeze(["#551"]),
    callback: "runSanityCheck"
  }),
  DEVELOPMENT_BACKTEST: Object.freeze({
    mode: "SINGLE_CANONICAL_CALLBACK",
    canonicalOwnerStage: "HISTORICAL_BACKTEST",
    ownerRefs: Object.freeze(["#551", "#690"]),
    callback: "runDevelopmentBacktest"
  }),
  DEVELOPMENT_BASE_COST: Object.freeze({
    mode: "DERIVE_FROM_PRIOR_STAGE",
    canonicalOwnerStage: "HISTORICAL_BACKTEST_COST_EVIDENCE",
    ownerRefs: Object.freeze(["#551", "#690"]),
    callback: null
  }),
  BLIND_OOS: Object.freeze({
    mode: "SINGLE_CANONICAL_CALLBACK",
    canonicalOwnerStage: "OOS",
    ownerRefs: Object.freeze(["#551"]),
    callback: "runBlindOos"
  }),
  PURGED_OOS: Object.freeze({
    mode: "SINGLE_CANONICAL_CALLBACK",
    canonicalOwnerStage: "PURGED_OOS",
    ownerRefs: Object.freeze(["#551"]),
    callback: "runPurgedOos"
  }),
  WALK_FORWARD: Object.freeze({
    mode: "SINGLE_CANONICAL_CALLBACK",
    canonicalOwnerStage: "WALK_FORWARD",
    ownerRefs: Object.freeze(["#551"]),
    callback: "runWalkForward"
  }),
  COST_STRESS: Object.freeze({
    mode: "SINGLE_CANONICAL_CALLBACK",
    canonicalOwnerStage: "COST_STRESS",
    ownerRefs: Object.freeze(["#551", "#690"]),
    callback: "runCostStress"
  }),
  REGIME_STRESS: Object.freeze({
    mode: "SINGLE_CANONICAL_CALLBACK",
    canonicalOwnerStage: "REGIME_STRESS",
    ownerRefs: Object.freeze(["#551"]),
    callback: "runRegimeStress"
  }),
  STATISTICAL_FIREWALL: Object.freeze({
    mode: "SINGLE_CANONICAL_CALLBACK",
    canonicalOwnerStage: "STATISTICAL_FIREWALL",
    ownerRefs: Object.freeze(["#551", "#547"]),
    callback: "runStatisticalFirewall"
  })
});
var RESEARCH_TOURNAMENT_STAGE_CHECKPOINT_RESUME_CAPABILITY_V1 = deepFreeze11({
  ownerRefs: ["#551"],
  capability: "TOURNAMENT_STAGE_CHECKPOINT_RESUME_V1",
  properties: {
    runtimeActivationAllowed: false,
    scheduleMutationAllowed: false,
    deploymentAllowed: false,
    finalHoldoutAccessAllowed: false,
    liveTradingAllowed: false,
    executionAuthority: "NONE",
    checkpointResumeSupported: true,
    monolithicFullDepthOnly: false,
    finalHoldoutCallable: false,
    supportedStages: RESEARCH_TOURNAMENT_STAGE_CHECKPOINT_RESUME_STAGES_V1
  }
});
function deepFreeze11(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  Object.values(value).forEach(deepFreeze11);
  return Object.freeze(value);
}

// ../market-prediction-lab/src/backtester-strategy-evidence-adapter-v1.js
import { createHash as createHash15 } from "node:crypto";

// ../market-prediction-lab/src/strategy-evidence-envelope-v1.js
var STRATEGY_EVIDENCE_STAGES = Object.freeze([
  "RESEARCH",
  "HISTORICAL_BACKTEST",
  "OOS",
  "PURGED_OOS",
  "WALK_FORWARD",
  "COST_STRESS",
  "REGIME_STRESS",
  "STATISTICAL_FIREWALL",
  "FINAL_HOLDOUT",
  "SHADOW",
  "NATURAL_PAPER",
  "SETTLEMENT",
  "STRATEGY_HEALTH"
]);
var METRIC_FIELDS = Object.freeze([
  "netReturn",
  "cagr",
  "winRate",
  "profitFactor",
  "expectancy",
  "mdd",
  "sharpe",
  "sortino",
  "mae",
  "mfe",
  "turnover",
  "tailLoss",
  "costAdjustedReturn",
  "positiveWindowRatio",
  "dsr",
  "pbo"
]);
var SELF_ATTESTATION_FIELDS2 = Object.freeze([
  "validated",
  "validatedChampion",
  "champion",
  "provisionalChampion",
  "profitabilityProven",
  "liveTradingEligible"
]);

// ../market-prediction-lab/src/backtester-strategy-evidence-adapter-v1.js
var BACKTESTER_ADAPTER_SAFETY = Object.freeze({
  LIVE_TRADING: false,
  AUTO_TRADING: false,
  REAL_ORDER_ENABLED: false,
  PRIVATE_TRADING_API_ALLOWED: false,
  executionAuthority: "NONE",
  orderSubmitted: false
});
var REQUIRED_STAGES = Object.freeze(["OOS", "WALK_FORWARD", "COST_STRESS", "STATISTICAL_FIREWALL"]);
function deepFreeze12(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze12(child);
  return Object.freeze(value);
}
var COST_POLICY = deepFreeze12({
  costAssumption: "conservative_generic_perpetual_taker_assumption_not_historical_binance_fee_claim",
  entryFeeRate: 6e-4,
  exitFeeRate: 6e-4,
  taxRate: 0,
  slippageRate: 2e-4,
  spreadRate: 2e-4,
  latencyBars: 0,
  latencyDriftRate: 0,
  funding: "actual_same_venue_binance_usdm"
});
var RISK_POLICY = deepFreeze12({ riskPerTrade: 0.01, maximumCapitalFraction: 1, leverage: 1 });
var PR191_BACKTESTER_EVIDENCE_CONTRACT_V1 = deepFreeze12({
  researchCodeSha: "930857fdd41f629f4c7bb0510f075dfc85b68f3b",
  historicalHarnessSha: "ba181123e6b03c880d9c70174b16ae6eb528700b",
  workflowRunId: 32635101962,
  artifactNumericId: 9492152080,
  artifactArchiveDigest: "93dfe9c78a709ddee42cde7a547f5d58a27e03e44e92af469106ca2f3b447f22",
  costPolicy: COST_POLICY,
  riskPolicy: RISK_POLICY,
  costPolicyVersion: `pr191-cost-policy-v1:${sha256Canonical(COST_POLICY)}`,
  riskPolicyVersion: `pr191-risk-policy-v1:${sha256Canonical(RISK_POLICY)}`,
  resultContracts: {
    V3: {
      file: "V3.raw.json",
      artifactDigest: "39b3275050be798df3fa3922a29a3761d782257c5c2ef49530fccf0a9bbfb3f9",
      legacyResultDigest: "908ea8034d6bdb8062916a0001521c22f132c47dd1e3bcc6189197303b72a4a3"
    },
    V4: {
      file: "V4.raw.json",
      artifactDigest: "a20e652b0730f9dfd938162a7187fd7f5a5ec6db546465dd10ead5209708bb91",
      legacyResultDigest: "b6f2376553e7445dbc4054b7aa29d333b0f48b3843505c1f339eae811023a994"
    }
  }
});

// ../market-prediction-lab/src/adaptive-runtime-owner-capabilities-v1.js
var SHA402 = /^[0-9a-f]{40}$/u;
var HASH643 = /^[0-9a-f]{64}$/u;
function canonical3(value) {
  if (Array.isArray(value)) return value.map(canonical3);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.keys(value).sort().map((key2) => [key2, canonical3(value[key2])]));
}
function digest3(value) {
  return createHash16("sha256").update(JSON.stringify(canonical3(value)), "utf8").digest("hex");
}
function freeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) freeze(child);
  }
  return value;
}
function exactSha4(value) {
  const normalized = String(value ?? "").trim().toLowerCase();
  if (!SHA402.test(normalized)) throw new TypeError("sourceSha must be exact 40-character SHA");
  return normalized;
}
var CANONICAL_BUNDLE_OFFLINE_PUBLICATION_RECEIPT_CONTRACT_V1 = "research-canonical-bundle-offline-publication-receipt/v1";
function validateRawCanonicalBundlePublication(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value) && value.schemaVersion === "research-canonical-bundle-publication-v1" && HASH643.test(value.dslDigest ?? "") && HASH643.test(value.bundleDigest ?? "") && value.publicationStatus === "READBACK_VERIFIED" && value.evidenceCredit === 0 && value.profitabilityProven === false && value.executionAuthority === "NONE";
}
function createCanonicalBundleOfflinePublicationReceiptV1({
  researchCodeSha,
  publication,
  publishedAt
} = {}) {
  const sha2 = exactSha4(researchCodeSha);
  if (!validateRawCanonicalBundlePublication(publication)) {
    throw new Error("CANONICAL_BUNDLE_RAW_PUBLICATION_INVALID");
  }
  const at = String(publishedAt ?? "");
  const parsed = Date.parse(at);
  if (!Number.isFinite(parsed) || new Date(parsed).toISOString() !== at) {
    throw new TypeError("publishedAt must be canonical ISO-8601 UTC");
  }
  const core = {
    schemaVersion: 1,
    contract: CANONICAL_BUNDLE_OFFLINE_PUBLICATION_RECEIPT_CONTRACT_V1,
    researchCodeSha: sha2,
    publishedAt: at,
    publisherMode: "OFFLINE_OWNER_CONTROLLED",
    catalogReadbackVerified: true,
    dslDigest: publication.dslDigest,
    bundleDigest: publication.bundleDigest,
    publicationStatus: publication.publicationStatus,
    evidenceCredit: publication.evidenceCredit,
    profitabilityProven: publication.profitabilityProven,
    executionAuthority: publication.executionAuthority
  };
  return freeze({ ...core, receiptDigest: digest3(core) });
}
function validateCanonicalBundlePublicationV1(value, expectedSourceSha = null) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  if (value.schemaVersion !== 1 || value.contract !== CANONICAL_BUNDLE_OFFLINE_PUBLICATION_RECEIPT_CONTRACT_V1 || !SHA402.test(value.researchCodeSha ?? "") || typeof value.publishedAt !== "string" || !Number.isFinite(Date.parse(value.publishedAt)) || new Date(Date.parse(value.publishedAt)).toISOString() !== value.publishedAt || value.publisherMode !== "OFFLINE_OWNER_CONTROLLED" || value.catalogReadbackVerified !== true || !HASH643.test(value.dslDigest ?? "") || !HASH643.test(value.bundleDigest ?? "") || value.publicationStatus !== "READBACK_VERIFIED" || value.evidenceCredit !== 0 || value.profitabilityProven !== false || value.executionAuthority !== "NONE" || !HASH643.test(value.receiptDigest ?? "")) {
    return false;
  }
  if (expectedSourceSha != null) {
    const expected = String(expectedSourceSha).trim().toLowerCase();
    if (!SHA402.test(expected) || value.researchCodeSha !== expected) return false;
  }
  const core = { ...value };
  delete core.receiptDigest;
  return digest3(core) === value.receiptDigest;
}

// src/services/research-canonical-bundle-offline-publisher.service.ts
var RESEARCH_CANONICAL_BUNDLE_OFFLINE_PUBLICATION_RECORD_V1 = "research-canonical-bundle-offline-publication-record-v1";
var MAX_INPUT_BYTES = 64 * 1024 * 1024;
var DIGEST = /^[0-9a-f]{64}$/u;
var SHA403 = /^[0-9a-f]{40}$/u;
function offlinePublicationValid(value, sha2) {
  const r = row4(value);
  return typeof r.researchCodeSha === "string" && typeof r.publishedAt === "string" && typeof r.dslDigest === "string" && typeof r.bundleDigest === "string" && typeof r.receiptDigest === "string" && validateCanonicalBundlePublicationV1(value, sha2);
}
function row4(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : {};
}
function canonical4(value) {
  if (Array.isArray(value)) return value.map(canonical4);
  const r = row4(value);
  if (Object.keys(r).length === 0) return value;
  return Object.fromEntries(Object.keys(r).sort().map((key2) => [key2, canonical4(r[key2])]));
}
function digest4(value) {
  return createHash17("sha256").update(JSON.stringify(canonical4(value))).digest("hex");
}
async function safeDirectory(pathValue, name) {
  if (!isAbsolute3(pathValue)) throw new Error(`${name}_MUST_BE_ABSOLUTE`);
  const normalized = resolve2(pathValue);
  const info = await lstat2(normalized);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`${name}_UNSAFE`);
  if (resolve2(await realpath2(normalized)) !== normalized) throw new Error(`${name}_UNSAFE`);
  return normalized;
}
async function safeInputFile(root, pathValue, name) {
  const absolute = resolve2(pathValue);
  const rel = relative(root, absolute);
  if (!isAbsolute3(absolute) || rel === "" || rel === ".." || rel.startsWith(`..${sep}`)) {
    throw new Error(`${name}_OUTSIDE_INPUT_ROOT`);
  }
  const info = await lstat2(absolute);
  if (!info.isFile() || info.isSymbolicLink() || info.size <= 0 || info.size > MAX_INPUT_BYTES) {
    throw new Error(`${name}_FILE_INVALID`);
  }
  if (resolve2(await realpath2(absolute)) !== absolute) throw new Error(`${name}_PATH_UNSAFE`);
  return JSON.parse(await readFile3(absolute, "utf8"));
}
function rawPublicationValid(value) {
  const r = row4(value);
  return r.schemaVersion === "research-canonical-bundle-publication-v1" && typeof r.dslDigest === "string" && DIGEST.test(r.dslDigest) && typeof r.bundleDigest === "string" && DIGEST.test(r.bundleDigest) && r.publicationStatus === "READBACK_VERIFIED" && r.evidenceCredit === 0 && r.profitabilityProven === false && r.executionAuthority === "NONE";
}
function exactResearchSha(value) {
  const sha2 = String(value ?? "").trim().toLowerCase();
  if (!SHA403.test(sha2)) throw new Error("RESEARCH_CODE_SHA_INVALID");
  return sha2;
}
function bundleResearchSha(value) {
  const strategy = row4(row4(value).strategy);
  const sha2 = exactResearchSha(strategy.researchCodeSha);
  return sha2;
}
async function syncDirectory2(path) {
  if (process.platform === "win32") return;
  const handle = await open3(path, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}
async function readPublication(pathValue) {
  const info = await lstat2(pathValue);
  if (!info.isFile() || info.isSymbolicLink() || info.size <= 0 || info.size > MAX_INPUT_BYTES || resolve2(await realpath2(pathValue)) !== pathValue) {
    throw new Error("PUBLICATION_RECEIPT_PATH_UNSAFE");
  }
  const handle = await open3(pathValue, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.dev !== info.dev || before.ino !== info.ino || before.size !== info.size) throw new Error("PUBLICATION_RECEIPT_PATH_UNSAFE");
    const buffer = Buffer.alloc(before.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    const after = await handle.stat(), current = await lstat2(pathValue);
    if (length !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs || !current.isFile() || current.isSymbolicLink() || current.dev !== before.dev || current.ino !== before.ino) {
      throw new Error("PUBLICATION_RECEIPT_PATH_UNSAFE");
    }
    return JSON.parse(buffer.subarray(0, length).toString("utf8"));
  } finally {
    await handle.close();
  }
}
async function readPublicationOptional(pathValue) {
  try {
    return await readPublication(pathValue);
  } catch (error) {
    if (row4(error).code === "ENOENT") return null;
    throw error;
  }
}
async function publishWriteOnce(directoryPath, fileName, value, acceptExisting) {
  await mkdir3(directoryPath, { recursive: true, mode: 448 });
  await safeDirectory(directoryPath, "PUBLICATION_DIRECTORY");
  const finalPath = join2(directoryPath, basename(fileName));
  const bytes2 = JSON.stringify(value) + "\n";
  if (Buffer.byteLength(bytes2) > MAX_INPUT_BYTES) throw new Error("PUBLICATION_RECORD_TOO_LARGE");
  const temporary = join2(directoryPath, `.pending-${randomUUID2()}`);
  try {
    const handle = await open3(temporary, "wx", 384);
    try {
      await handle.writeFile(bytes2, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await link2(temporary, finalPath);
    } catch (error) {
      if (row4(error).code !== "EEXIST") throw error;
      const existing = await readPublication(finalPath);
      const accepted = acceptExisting ? acceptExisting(existing) : value;
      if (!acceptExisting && digest4(existing) !== digest4(value)) {
        throw new Error("PUBLICATION_RECEIPT_CONFLICT");
      }
      await syncDirectory2(directoryPath);
      return Object.freeze({ status: "already_present", path: finalPath, value: accepted });
    }
    await syncDirectory2(directoryPath);
    return Object.freeze({ status: "created", path: finalPath, value });
  } finally {
    try {
      await unlink2(temporary);
    } catch {
    }
  }
}
async function verifyExistingCatalog(stateRoot, dsl, bundle, now) {
  const storage = createResearchBundleFileStore(stateRoot);
  const service = new ResearchBundleService({ ...storage, now });
  const resolution = await service.resolve(dsl);
  if (!resolution.dslValid || !DIGEST.test(String(resolution.dslDigest ?? "")) || !DIGEST.test(String(resolution.bundleDigest ?? "")) || !resolution.researchBundleReady || !resolution.backtestExecutable || resolution.blockers.length !== 0 || resolution.components.some((component) => component.status !== "READY") || resolution.evidenceCredit !== 0 || resolution.profitabilityProven !== false || resolution.executionAuthority !== "NONE") {
    throw new Error("EXISTING_CANONICAL_CATALOG_READBACK_INVALID");
  }
  const readback = await storage.readCanonicalBundle(resolution.dslDigest);
  if (sha256Canonical(readback) !== resolution.bundleDigest || sha256Canonical(bundle) !== resolution.bundleDigest) {
    throw new Error("EXISTING_CANONICAL_CATALOG_INPUT_MISMATCH");
  }
  return Object.freeze({
    schemaVersion: "research-canonical-bundle-publication-v1",
    dslDigest: resolution.dslDigest,
    bundleDigest: resolution.bundleDigest,
    publicationStatus: "READBACK_VERIFIED",
    evidenceCredit: 0,
    profitabilityProven: false,
    executionAuthority: "NONE"
  });
}
async function publishResearchCanonicalBundleOfflineV1(input) {
  const stateRoot = await safeDirectory(input.stateRoot, "RESEARCH_BUNDLE_STATE_ROOT");
  const inputRoot = await safeDirectory(input.inputRoot, "RESEARCH_CANONICAL_BUNDLE_INPUT_ROOT");
  const dsl = await safeInputFile(inputRoot, input.dslPath, "DSL");
  const bundle = await safeInputFile(inputRoot, input.bundlePath, "BUNDLE");
  const researchCodeSha = exactResearchSha(input.researchCodeSha);
  const embeddedResearchCodeSha = bundleResearchSha(bundle);
  if (embeddedResearchCodeSha !== researchCodeSha) {
    throw new Error("BUNDLE_RESEARCH_CODE_SHA_MISMATCH");
  }
  let rawPublication;
  let recoveredExistingCatalog = false;
  try {
    rawPublication = await publishResearchCanonicalBundleSource({
      stateRoot,
      dsl,
      bundle,
      now: input.validationNow
    });
  } catch (error) {
    if (String(row4(error).message ?? error) !== "RESEARCH_CATALOG_ENTRY_EXISTS") throw error;
    rawPublication = await verifyExistingCatalog(stateRoot, dsl, bundle, input.validationNow);
    recoveredExistingCatalog = true;
  }
  if (!rawPublicationValid(rawPublication)) throw new Error("CANONICAL_BUNDLE_PUBLICATION_INVALID");
  const publishedAt = new Date(input.validationNow?.() ?? Date.now()).toISOString();
  const proposedPublication = createCanonicalBundleOfflinePublicationReceiptV1({
    researchCodeSha,
    publication: rawPublication,
    publishedAt
  });
  if (!offlinePublicationValid(proposedPublication, researchCodeSha)) {
    throw new Error("CANONICAL_BUNDLE_OFFLINE_PUBLICATION_RECEIPT_INVALID");
  }
  const receiptDirectory = join2(stateRoot, "publication-receipts");
  const recordDirectory = join2(stateRoot, "publication-records");
  for (const directoryPath of [receiptDirectory, recordDirectory]) {
    await mkdir3(directoryPath, { recursive: true, mode: 448 });
    await safeDirectory(directoryPath, "PUBLICATION_DIRECTORY");
  }
  const fileName = `${rawPublication.dslDigest}.json`;
  const receiptPath = join2(receiptDirectory, fileName);
  if (await readPublicationOptional(receiptPath) === null && await readPublicationOptional(join2(recordDirectory, fileName)) !== null && await readPublicationOptional(receiptPath) === null) {
    throw new Error("PUBLICATION_RECEIPT_MISSING");
  }
  const receiptWrite = await publishWriteOnce(receiptDirectory, fileName, proposedPublication, (existing) => {
    if (!offlinePublicationValid(existing, researchCodeSha)) {
      throw new Error("PUBLICATION_RECEIPT_CONFLICT");
    }
    const expected = createCanonicalBundleOfflinePublicationReceiptV1({
      researchCodeSha,
      publication: rawPublication,
      publishedAt: existing.publishedAt
    });
    if (!offlinePublicationValid(expected, researchCodeSha) || digest4(existing) !== digest4(expected)) {
      throw new Error("PUBLICATION_RECEIPT_CONFLICT");
    }
    return expected;
  });
  const publication = receiptWrite.value;
  if (!offlinePublicationValid(publication, researchCodeSha)) {
    throw new Error("CANONICAL_BUNDLE_OFFLINE_PUBLICATION_RECEIPT_INVALID");
  }
  const inputDigest = digest4({ dsl, bundle, researchCodeSha });
  const publicationDigest = digest4(publication);
  const recordCore = Object.freeze({
    schemaVersion: 1,
    contract: RESEARCH_CANONICAL_BUNDLE_OFFLINE_PUBLICATION_RECORD_V1,
    researchCodeSha,
    dslDigest: publication.dslDigest,
    bundleDigest: publication.bundleDigest,
    inputDigest,
    publicationDigest,
    publicationStatus: publication.publicationStatus,
    evidenceCredit: 0,
    profitabilityProven: false,
    executionAuthority: "NONE"
  });
  const record3 = Object.freeze({ ...recordCore, recordDigest: digest4(recordCore) });
  const recordWrite = await publishWriteOnce(recordDirectory, fileName, record3);
  if (digest4(await readPublication(receiptWrite.path)) !== publicationDigest || digest4(await readPublication(recordWrite.path)) !== digest4(record3)) {
    throw new Error("PUBLICATION_RECEIPT_CONFLICT");
  }
  return Object.freeze({
    schemaVersion: 1,
    contract: "research-canonical-bundle-offline-publisher/v1",
    status: recoveredExistingCatalog ? "verified_existing_catalog" : "published",
    recoveredExistingCatalog,
    researchCodeSha,
    publication,
    receiptStatus: receiptWrite.status,
    recordStatus: recordWrite.status,
    receiptPath: receiptWrite.path,
    recordPath: recordWrite.path,
    inputDigest,
    publicationDigest,
    recordDigest: record3.recordDigest,
    safety: Object.freeze({
      httpWriter: false,
      allowTestEvidence: false,
      syntheticBundleAllowed: false,
      evidenceCredit: 0,
      profitabilityProven: false,
      runtimeActivationAllowed: false,
      scheduleMutationAllowed: false,
      liveTrading: false,
      privateTradingApi: false,
      realOrder: false,
      executionAuthority: "NONE"
    })
  });
}

// scripts/publish-research-canonical-bundle.ts
function requiredEnv(name) {
  const value = String(process.env[name] ?? "").trim();
  if (!value) throw new Error(`${name}_REQUIRED`);
  return value;
}
function requiredArg(name) {
  const index = process.argv.indexOf(name);
  if (index < 0 || !process.argv[index + 1]) throw new Error(`${name}_REQUIRED`);
  return String(process.argv[index + 1]);
}
try {
  const result = await publishResearchCanonicalBundleOfflineV1({
    stateRoot: resolve3(requiredEnv("RESEARCH_BUNDLE_STATE_ROOT")),
    inputRoot: resolve3(requiredEnv("RESEARCH_CANONICAL_BUNDLE_INPUT_ROOT")),
    dslPath: resolve3(requiredArg("--dsl")),
    bundlePath: resolve3(requiredArg("--bundle")),
    researchCodeSha: requiredEnv("RESEARCH_CODE_SHA")
  });
  process.stdout.write(`${JSON.stringify({
    status: result.status,
    researchCodeSha: result.researchCodeSha,
    dslDigest: result.publication.dslDigest,
    bundleDigest: result.publication.bundleDigest,
    publicationStatus: result.publication.publicationStatus,
    receiptDigest: result.publication.receiptDigest,
    receiptPath: result.receiptPath,
    recordPath: result.recordPath,
    recoveredExistingCatalog: result.recoveredExistingCatalog,
    evidenceCredit: 0,
    profitabilityProven: false,
    executionAuthority: "NONE"
  }, null, 2)}
`);
} catch (error) {
  process.stderr.write(`${JSON.stringify({
    schemaVersion: 1,
    contract: "research-canonical-bundle-offline-publisher/v1",
    status: "failed_closed",
    error: String(error?.message ?? error).replace(/[\r\n]/g, "_").slice(0, 500),
    evidenceCredit: 0,
    profitabilityProven: false,
    executionAuthority: "NONE"
  })}
`);
  process.exitCode = 1;
}
//# sourceMappingURL=publish-research-canonical-bundle.mjs.map
