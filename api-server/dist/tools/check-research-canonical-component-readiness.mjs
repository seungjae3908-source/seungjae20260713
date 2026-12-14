#!/usr/bin/env node

import { createRequire as __createRequire } from 'node:module';
const require = __createRequire(import.meta.url);


// scripts/check-research-canonical-component-readiness.ts
import { readFile as readFile4, writeFile } from "node:fs/promises";
import { dirname as dirname3, resolve as resolve3 } from "node:path";

// src/services/research-canonical-component-registry.service.ts
import { createHash as createHash12, randomUUID as randomUUID2 } from "node:crypto";
import { lstat as lstat2, link as link2, mkdir as mkdir3, open as open3, readFile as readFile3, realpath as realpath2, unlink as unlink2 } from "node:fs/promises";
import { basename as basename2, isAbsolute as isAbsolute3, join as join2, relative as relative2, resolve as resolve2, sep as sep2 } from "node:path";

// src/services/research-canonical-bundle-assembler.service.ts
import { createHash as createHash11, randomUUID } from "node:crypto";
import { lstat, link, mkdir as mkdir2, open as open2, readFile as readFile2, realpath, unlink } from "node:fs/promises";
import { basename, isAbsolute as isAbsolute2, join, relative, resolve, sep } from "node:path";

// ../market-prediction-lab/src/autonomous-strategy-formula-generator-v1.js
import { createHash as createHash4 } from "node:crypto";
import { performance } from "node:perf_hooks";

// ../packages/strategy-hypothesis/src/contract.js
import { createHash as createHash2 } from "node:crypto";

// ../packages/external-research/src/canonical-json.js
import { createHash } from "node:crypto";
function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const entry of Object.values(value)) deepFreeze(entry);
  }
  return value;
}

// ../packages/external-research/src/policies.js
var PROVIDER_POLICIES = deepFreeze({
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
import { createHash as createHash3 } from "node:crypto";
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
var SAFE_STRATEGY_PRICE_FIELDS = Object.freeze(["open", "high", "low", "close"]);

// ../market-prediction-lab/src/research-cache-provenance.js
import { createHash as createHash5 } from "node:crypto";
var CACHE_REUSE_STATUS = Object.freeze({
  EXACT_IDENTITY_MATCH: "EXACT_IDENTITY_MATCH",
  MISSING_EVIDENCE: "MISSING_EVIDENCE",
  IDENTITY_MISMATCH: "IDENTITY_MISMATCH"
});
var REFERENCE_EVIDENCE_STATUS = Object.freeze({
  EXACT_IDENTITY_MATCH: CACHE_REUSE_STATUS.EXACT_IDENTITY_MATCH,
  MISSING_EVIDENCE: CACHE_REUSE_STATUS.MISSING_EVIDENCE,
  IDENTITY_MISMATCH: CACHE_REUSE_STATUS.IDENTITY_MISMATCH,
  REFERENCE_EXPIRED: "REFERENCE_EXPIRED"
});

// ../market-prediction-lab/src/canonical-strategy-identity-v1.js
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

// ../market-prediction-lab/src/evidence-backed-formula-entry-evaluator-v1.js
import { createHash as createHash6 } from "node:crypto";
var CASH_MARKETS = /* @__PURE__ */ new Set(["KR_STOCK", "US_STOCK", "CRYPTO_SPOT"]);
var SUPPORTED_MARKETS = /* @__PURE__ */ new Set([...CASH_MARKETS, "CRYPTO_FUTURES"]);
var REQUIRED_EXIT_TYPES = Object.freeze(["ATR_STOP", "TARGET", "TIME_EXIT"]);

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
var CLASS_NAMES = Object.freeze(["bullish", "neutral", "bearish"]);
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
var COST_COMPONENTS = Object.freeze(["commission", "spread", "slippage", "tax", "funding", "latency", "liquidityImpact"]);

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

// src/services/paper-trading-state-snapshot.service.ts
import { createHash as createHash9 } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";

// src/services/paper-trading-core.service.ts
var CONTRACT_FRESHNESS_MS = 20 * 6e4;

// src/services/authoritative-paper-risk-sizing-source.service.ts
var AUTHORITATIVE_PAPER_RISK_SIZING_SOURCE_VERSION = "authoritative-paper-risk-sizing-source-v1";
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
var FROZEN_BLEND_WEIGHTS = Object.freeze({ rule: 0.65, model: 0.35 });
var CLASSES2 = Object.freeze(["bullish", "neutral", "bearish"]);
var SAFETY = Object.freeze({
  LIVE_TRADING: false,
  AUTO_TRADING: false,
  REAL_ORDER_ENABLED: false,
  PRIVATE_TRADING_API_ALLOWED: false,
  executionAuthority: "NONE",
  orderSubmitted: false
});

// src/services/research-canonical-bundle-assembler.service.ts
var MAX_COMPONENT_BYTES = 64 * 1024 * 1024;
var RESEARCH_CANONICAL_BUNDLE_COMPONENT_KEYS_V1 = Object.freeze([
  "dsl",
  "formulaCandidate",
  "generatedCandidate",
  "strategy",
  "dataset",
  "splitPolicy",
  "splitReceipt",
  "riskPolicy",
  "riskSizingInput",
  "costPolicy",
  "oosPolicy",
  "wfPolicy",
  "holdoutPolicy",
  "backtest",
  "modelReference"
]);

// src/services/research-canonical-component-registry.service.ts
var RESEARCH_CANONICAL_COMPONENT_REGISTRY_CONTRACT_V1 = "research-canonical-component-registry/v1";
var HASH64 = /^[0-9a-f]{64}$/u;
var SHA40 = /^[0-9a-f]{40}$/u;
var MAX_BYTES = 64 * 1024 * 1024;
function row(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : {};
}
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  const r = row(value);
  if (Object.keys(r).length === 0) return value;
  return Object.fromEntries(Object.keys(r).sort().map((key) => [key, canonical(r[key])]));
}
function digest(value) {
  return createHash12("sha256").update(JSON.stringify(canonical(value))).digest("hex");
}
function digestBytes(value) {
  return createHash12("sha256").update(value).digest("hex");
}
function exactSha(value) {
  const sha = String(value ?? "").trim().toLowerCase();
  if (!SHA40.test(sha)) throw new Error("COMPONENT_RESEARCH_CODE_SHA_INVALID");
  return sha;
}
function exactDigest(value, name) {
  const hash = String(value ?? "").trim().toLowerCase();
  if (!HASH64.test(hash)) throw new Error(`${name}_INVALID`);
  return hash;
}
async function safeDirectory(pathValue, name) {
  if (!isAbsolute3(pathValue)) throw new Error(`${name}_MUST_BE_ABSOLUTE`);
  const normalized = resolve2(pathValue);
  const info = await lstat2(normalized);
  if (!info.isDirectory() || info.isSymbolicLink() || resolve2(await realpath2(normalized)) !== normalized) {
    throw new Error(`${name}_UNSAFE`);
  }
  return normalized;
}
function canonicalBundleComponentBindingDigestV1(binding) {
  const normalized = Object.freeze({
    researchCodeSha: exactSha(binding?.researchCodeSha),
    strategyIdentityDigest: exactDigest(binding?.strategyIdentityDigest, "STRATEGY_IDENTITY_DIGEST"),
    datasetDigest: exactDigest(binding?.datasetDigest, "DATASET_DIGEST"),
    parameterHash: exactDigest(binding?.parameterHash, "PARAMETER_HASH")
  });
  return digest(normalized);
}
async function readRegisteredComponent(inputRoot, bindingDigest, key) {
  const registryPath = join2(inputRoot, "registry", bindingDigest, `${key}.json`);
  const payloadPath = join2(inputRoot, "registered-components", bindingDigest, `${key}.json`);
  try {
    const [envelopeInfo, payloadInfo] = await Promise.all([lstat2(registryPath), lstat2(payloadPath)]);
    if (!envelopeInfo.isFile() || envelopeInfo.isSymbolicLink() || !payloadInfo.isFile() || payloadInfo.isSymbolicLink()) {
      throw new Error("COMPONENT_REGISTRY_PATH_UNSAFE");
    }
  } catch (error) {
    if (row(error).code === "ENOENT") return null;
    throw error;
  }
  if (resolve2(await realpath2(registryPath)) !== registryPath || resolve2(await realpath2(payloadPath)) !== payloadPath) {
    throw new Error("COMPONENT_REGISTRY_PATH_UNSAFE");
  }
  const envelope = row(JSON.parse(await readFile3(registryPath, "utf8")));
  const payload = JSON.parse(await readFile3(payloadPath, "utf8"));
  const envelopeCore = { ...envelope };
  delete envelopeCore.envelopeDigest;
  if (envelope.schemaVersion !== 1 || envelope.contract !== RESEARCH_CANONICAL_COMPONENT_REGISTRY_CONTRACT_V1 || envelope.bindingDigest !== bindingDigest || envelope.key !== key || envelope.executionAuthority !== "NONE" || !HASH64.test(String(envelope.payloadDigest ?? "")) || !HASH64.test(String(envelope.sourceByteDigest ?? "")) || !HASH64.test(String(envelope.envelopeDigest ?? "")) || digest(envelopeCore) !== envelope.envelopeDigest || digest(payload) !== envelope.payloadDigest || digestBytes(await readFile3(payloadPath)) !== envelope.sourceByteDigest) {
    throw new Error("COMPONENT_REGISTRY_TAMPER_DETECTED");
  }
  return Object.freeze({
    envelope,
    payloadPath
  });
}
async function buildCanonicalBundleComponentReadinessV1(input) {
  const inputRoot = await safeDirectory(input.inputRoot, "RESEARCH_CANONICAL_BUNDLE_INPUT_ROOT");
  const bindingDigest = canonicalBundleComponentBindingDigestV1(input.binding);
  const present = [];
  const missing = [];
  const componentPaths = {};
  const ownerRefs = {};
  const payloadDigests = {};
  for (const key of RESEARCH_CANONICAL_BUNDLE_COMPONENT_KEYS_V1) {
    const row2 = await readRegisteredComponent(inputRoot, bindingDigest, key);
    if (!row2) {
      missing.push(key);
      continue;
    }
    present.push(key);
    componentPaths[key] = row2.payloadPath;
    ownerRefs[key] = String(row2.envelope.ownerRef);
    payloadDigests[key] = String(row2.envelope.payloadDigest);
  }
  const core = Object.freeze({
    schemaVersion: 1,
    contract: "research-canonical-component-readiness/v1",
    bindingDigest,
    status: missing.length === 0 ? "COMPLETE" : "BLOCKED_MISSING_COMPONENTS",
    presentKeys: Object.freeze(present),
    missingKeys: Object.freeze(missing),
    componentPaths: Object.freeze(componentPaths),
    ownerRefs: Object.freeze(ownerRefs),
    payloadDigests: Object.freeze(payloadDigests),
    executionAuthority: "NONE"
  });
  return Object.freeze({ ...core, readinessDigest: digest(core) });
}

// scripts/check-research-canonical-component-readiness.ts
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
  const inputRoot = requiredEnv("RESEARCH_CANONICAL_BUNDLE_INPUT_ROOT");
  const binding = JSON.parse(await readFile4(resolve3(requiredArg("--binding")), "utf8"));
  const result = await buildCanonicalBundleComponentReadinessV1({ inputRoot, binding });
  const outputIndex = process.argv.indexOf("--output");
  if (outputIndex >= 0 && process.argv[outputIndex + 1]) {
    const output = resolve3(String(process.argv[outputIndex + 1]));
    if (!output.startsWith(inputRoot + "/")) throw new Error("READINESS_OUTPUT_OUTSIDE_INPUT_ROOT");
    await import("node:fs/promises").then(({ mkdir: mkdir4 }) => mkdir4(dirname3(output), { recursive: true, mode: 448 }));
    await writeFile(output, `${JSON.stringify(result.componentPaths, null, 2)}
`, { mode: 384 });
  }
  process.stdout.write(`${JSON.stringify({
    status: result.status,
    bindingDigest: result.bindingDigest,
    presentKeys: result.presentKeys,
    missingKeys: result.missingKeys,
    readinessDigest: result.readinessDigest,
    assemblerSpecReady: result.status === "COMPLETE",
    executionAuthority: "NONE"
  }, null, 2)}
`);
  if (result.status !== "COMPLETE") process.exitCode = 2;
} catch (error) {
  process.stderr.write(`${JSON.stringify({
    schemaVersion: 1,
    contract: "research-canonical-component-readiness/v1",
    status: "failed_closed",
    error: String(error?.message ?? error).replace(/[\r\n]/g, "_").slice(0, 500),
    executionAuthority: "NONE"
  })}
`);
  process.exitCode = 1;
}
//# sourceMappingURL=check-research-canonical-component-readiness.mjs.map
