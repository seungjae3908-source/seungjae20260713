#!/usr/bin/env node

import { createRequire as __createRequire } from 'node:module';
const require = __createRequire(import.meta.url);


// scripts/register-research-canonical-component.ts
import { readFile as readFile4 } from "node:fs/promises";
import { resolve as resolve3 } from "node:path";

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
var SAFE_OWNER = /^[A-Za-z0-9._:/#-]{1,180}$/u;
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
function ownerRef(value) {
  const owner = String(value ?? "").trim();
  if (!SAFE_OWNER.test(owner)) throw new Error("COMPONENT_OWNER_REF_INVALID");
  return owner;
}
function componentKey(value) {
  const key = String(value ?? "");
  if (!RESEARCH_CANONICAL_BUNDLE_COMPONENT_KEYS_V1.includes(key)) {
    throw new Error("CANONICAL_COMPONENT_KEY_INVALID");
  }
  return key;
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
async function safePayloadFile(inputRoot, pathValue) {
  const raw = String(pathValue ?? "").trim();
  if (!raw || !isAbsolute3(raw)) throw new Error("COMPONENT_PAYLOAD_PATH_MUST_BE_ABSOLUTE");
  const path = resolve2(raw);
  const rel = relative2(inputRoot, path);
  if (!isAbsolute3(path) || rel === "" || rel === ".." || rel.startsWith(`..${sep2}`)) {
    throw new Error("COMPONENT_PAYLOAD_OUTSIDE_INPUT_ROOT");
  }
  const info = await lstat2(path);
  if (!info.isFile() || info.isSymbolicLink() || info.size <= 0 || info.size > MAX_BYTES) {
    throw new Error("COMPONENT_PAYLOAD_FILE_INVALID");
  }
  if (resolve2(await realpath2(path)) !== path) throw new Error("COMPONENT_PAYLOAD_PATH_UNSAFE");
  const bytes = await readFile3(path);
  let payload;
  try {
    payload = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new Error("COMPONENT_PAYLOAD_JSON_INVALID");
  }
  return { path, payload, bytes };
}
async function syncDirectory(path) {
  if (process.platform === "win32") return;
  const handle = await open3(path, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}
async function ensureSafeChildDirectory(root, pathValue, name) {
  const path = resolve2(pathValue);
  const rel = relative2(root, path);
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep2}`)) {
    throw new Error(`${name}_OUTSIDE_ROOT`);
  }
  try {
    await mkdir3(path, { mode: 448 });
  } catch (error) {
    if (row(error).code !== "EEXIST") throw error;
  }
  const info = await lstat2(path);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`${name}_UNSAFE`);
  const canonical2 = resolve2(await realpath2(path));
  const canonicalRel = relative2(root, canonical2);
  if (canonical2 !== path || canonicalRel === "" || canonicalRel === ".." || canonicalRel.startsWith(`..${sep2}`)) {
    throw new Error(`${name}_UNSAFE`);
  }
  return path;
}
async function publishBytesOnce(directoryPath, fileName, bytes) {
  const finalPath = join2(directoryPath, basename2(fileName));
  if (bytes.byteLength <= 0 || bytes.byteLength > MAX_BYTES) throw new Error("COMPONENT_PAYLOAD_BYTES_INVALID");
  const temporary = join2(directoryPath, `.pending-${randomUUID2()}`);
  const handle = await open3(temporary, "wx", 384);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await link2(temporary, finalPath);
    await syncDirectory(directoryPath);
    return Object.freeze({ status: "created", path: finalPath });
  } catch (error) {
    if (row(error).code !== "EEXIST") throw error;
    const info = await lstat2(finalPath);
    if (!info.isFile() || info.isSymbolicLink() || resolve2(await realpath2(finalPath)) !== finalPath) {
      throw new Error("COMPONENT_REGISTRY_EXISTING_PATH_UNSAFE");
    }
    const existing = await readFile3(finalPath);
    if (digestBytes(existing) !== digestBytes(bytes)) throw new Error("COMPONENT_REGISTRY_CONTENT_CONFLICT");
    return Object.freeze({ status: "already_present", path: finalPath });
  } finally {
    try {
      await unlink2(temporary);
    } catch {
    }
  }
}
async function publishWriteOnce(directoryPath, fileName, value) {
  const finalPath = join2(directoryPath, basename2(fileName));
  const bytes = JSON.stringify(value) + "\n";
  if (Buffer.byteLength(bytes) > MAX_BYTES) throw new Error("COMPONENT_REGISTRY_RECORD_TOO_LARGE");
  const temporary = join2(directoryPath, `.pending-${randomUUID2()}`);
  const handle = await open3(temporary, "wx", 384);
  try {
    await handle.writeFile(bytes, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await link2(temporary, finalPath);
    await syncDirectory(directoryPath);
    return Object.freeze({ status: "created", path: finalPath });
  } catch (error) {
    if (row(error).code !== "EEXIST") throw error;
    const info = await lstat2(finalPath);
    if (!info.isFile() || info.isSymbolicLink() || resolve2(await realpath2(finalPath)) !== finalPath) {
      throw new Error("COMPONENT_REGISTRY_EXISTING_PATH_UNSAFE");
    }
    const existing = JSON.parse(await readFile3(finalPath, "utf8"));
    if (digest(existing) !== digest(value)) throw new Error("COMPONENT_REGISTRY_CONTENT_CONFLICT");
    return Object.freeze({ status: "already_present", path: finalPath });
  } finally {
    try {
      await unlink2(temporary);
    } catch {
    }
  }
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
async function registerCanonicalBundleComponentV1(input) {
  const inputRoot = await safeDirectory(input.inputRoot, "RESEARCH_CANONICAL_BUNDLE_INPUT_ROOT");
  const key = componentKey(input.key);
  const owner = ownerRef(input.ownerRef);
  const bindingDigest = canonicalBundleComponentBindingDigestV1(input.binding);
  const { payload, bytes } = await safePayloadFile(inputRoot, input.payloadPath);
  const payloadDigest = digest(payload);
  const sourceByteDigest = digestBytes(bytes);
  const binding = Object.freeze({
    researchCodeSha: exactSha(input.binding.researchCodeSha),
    strategyIdentityDigest: exactDigest(input.binding.strategyIdentityDigest, "STRATEGY_IDENTITY_DIGEST"),
    datasetDigest: exactDigest(input.binding.datasetDigest, "DATASET_DIGEST"),
    parameterHash: exactDigest(input.binding.parameterHash, "PARAMETER_HASH")
  });
  const componentCore = Object.freeze({
    schemaVersion: 1,
    contract: RESEARCH_CANONICAL_COMPONENT_REGISTRY_CONTRACT_V1,
    binding,
    bindingDigest,
    key,
    ownerRef: owner,
    payloadDigest,
    sourceByteDigest,
    executionAuthority: "NONE"
  });
  const envelope = Object.freeze({
    ...componentCore,
    envelopeDigest: digest(componentCore)
  });
  const registryRoot = await ensureSafeChildDirectory(
    inputRoot,
    join2(inputRoot, "registry"),
    "COMPONENT_REGISTRY_ROOT"
  );
  const registryDir = await ensureSafeChildDirectory(
    registryRoot,
    join2(registryRoot, bindingDigest),
    "COMPONENT_REGISTRY_BINDING_DIR"
  );
  const payloadRoot = await ensureSafeChildDirectory(
    inputRoot,
    join2(inputRoot, "registered-components"),
    "COMPONENT_PAYLOAD_ROOT"
  );
  const payloadDir = await ensureSafeChildDirectory(
    payloadRoot,
    join2(payloadRoot, bindingDigest),
    "COMPONENT_PAYLOAD_BINDING_DIR"
  );
  const payloadWrite = await publishBytesOnce(payloadDir, `${key}.json`, bytes);
  const envelopeWrite = await publishWriteOnce(registryDir, `${key}.json`, envelope);
  return Object.freeze({
    schemaVersion: 1,
    contract: "research-canonical-component-registration/v1",
    status: payloadWrite.status === "created" || envelopeWrite.status === "created" ? "registered" : "already_present",
    bindingDigest,
    key,
    ownerRef: owner,
    payloadDigest,
    sourceByteDigest,
    payloadPath: payloadWrite.path,
    envelopePath: envelopeWrite.path,
    executionAuthority: "NONE"
  });
}

// scripts/register-research-canonical-component.ts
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
  const result = await registerCanonicalBundleComponentV1({
    inputRoot,
    binding,
    key: requiredArg("--key"),
    ownerRef: requiredArg("--owner"),
    payloadPath: requiredArg("--payload")
  });
  process.stdout.write(`${JSON.stringify({
    status: result.status,
    bindingDigest: result.bindingDigest,
    key: result.key,
    ownerRef: result.ownerRef,
    payloadDigest: result.payloadDigest,
    payloadPath: result.payloadPath,
    executionAuthority: "NONE"
  }, null, 2)}
`);
} catch (error) {
  process.stderr.write(`${JSON.stringify({
    schemaVersion: 1,
    contract: "research-canonical-component-registration/v1",
    status: "failed_closed",
    error: String(error?.message ?? error).replace(/[\r\n]/g, "_").slice(0, 500),
    executionAuthority: "NONE"
  })}
`);
  process.exitCode = 1;
}
//# sourceMappingURL=register-research-canonical-component.mjs.map
