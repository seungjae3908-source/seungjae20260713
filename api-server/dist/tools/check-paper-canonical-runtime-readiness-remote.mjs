
import { createRequire as __createRequire } from 'node:module';
const require = __createRequire(import.meta.url);


// scripts/check-paper-canonical-runtime-readiness-remote.ts
import { execFileSync } from "node:child_process";

// src/services/manual-paper-canonical-runtime-readiness.service.ts
import { constants as fsConstants } from "node:fs";
import { access, readFile as readFile2 } from "node:fs/promises";
import { dirname as dirname2, isAbsolute as isAbsolute2, join as join2, resolve } from "node:path";

// ../market-prediction-lab/src/recurring-paper-loop-v1.js
import { createHash as createHash15 } from "node:crypto";

// ../market-prediction-lab/src/four-market-paper-sampler-v1.js
import { createHash as createHash2 } from "node:crypto";

// ../market-prediction-lab/src/four-market-execution-v2.js
import { createHash } from "node:crypto";
var EXECUTION_MARKETS = Object.freeze([
  "KR_STOCK",
  "US_STOCK",
  "CRYPTO_SPOT",
  "CRYPTO_FUTURES"
]);
var EXECUTION_STAGES = Object.freeze(["BACKTEST", "SHADOW", "PAPER"]);
var EXECUTION_STYLES = Object.freeze(["SCALPING", "SWING", "MID_LONG"]);
var EXECUTION_FILL_MODELS = Object.freeze(["BAR_PROXY", "TOP_OF_BOOK", "DEPTH_PARTICIPATION"]);
var EXECUTION_ORDER_TYPES = Object.freeze(["MARKET", "LIMIT", "STOP_MARKET"]);
var EXECUTION_PURPOSES = Object.freeze(["ENTRY", "SETTLEMENT"]);
var FOUR_MARKET_EXECUTION_PROFILES = Object.freeze({
  KR_STOCK: Object.freeze({
    marketAdapter: Object.freeze({ id: "kr-stock-toss-execution", version: "v2" }),
    provider: "toss",
    settlementCurrency: "KRW",
    directions: Object.freeze(["BUY", "SELL_EXIT"]),
    continuousTrading: false,
    requiresSessionEvidence: true,
    requiresCorporateActionEvidenceForBacktest: true,
    requiresVolatilityInterruptionEvidence: true
  }),
  US_STOCK: Object.freeze({
    marketAdapter: Object.freeze({ id: "us-stock-toss-execution", version: "v2" }),
    provider: "toss",
    settlementCurrency: "USD",
    directions: Object.freeze(["BUY", "SELL_EXIT"]),
    continuousTrading: false,
    requiresSessionEvidence: true,
    requiresCorporateActionEvidenceForBacktest: true,
    requiresVolatilityInterruptionEvidence: false
  }),
  CRYPTO_SPOT: Object.freeze({
    marketAdapter: Object.freeze({ id: "crypto-spot-upbit-execution", version: "v2" }),
    provider: "upbit",
    settlementCurrency: "KRW",
    directions: Object.freeze(["BUY", "SELL_EXIT"]),
    continuousTrading: true,
    requiresSessionEvidence: false,
    requiresCorporateActionEvidenceForBacktest: false,
    requiresVolatilityInterruptionEvidence: false
  }),
  CRYPTO_FUTURES: Object.freeze({
    marketAdapter: Object.freeze({ id: "crypto-futures-bitget-execution", version: "v2" }),
    provider: "bitget",
    settlementCurrency: "USDT",
    directions: Object.freeze(["LONG", "SHORT"]),
    continuousTrading: true,
    requiresSessionEvidence: false,
    requiresCorporateActionEvidenceForBacktest: false,
    requiresVolatilityInterruptionEvidence: false
  })
});
var MARKET_SET = new Set(EXECUTION_MARKETS);
var STAGE_SET = new Set(EXECUTION_STAGES);
var STYLE_SET = new Set(EXECUTION_STYLES);
var FILL_MODEL_SET = new Set(EXECUTION_FILL_MODELS);
var ORDER_TYPE_SET = new Set(EXECUTION_ORDER_TYPES);
var PURPOSE_SET = new Set(EXECUTION_PURPOSES);
var NON_NEGATIVE_COST_FIELDS = Object.freeze([
  "commissionRate",
  "taxRate",
  "spreadRate",
  "slippageRate",
  "latencyRate",
  "liquidityImpactRate",
  "partialFillImpactRate",
  "fundingRate"
]);

// ../market-prediction-lab/src/four-market-paper-settlement-v1.js
import { createHash as createHash3 } from "node:crypto";

// ../market-prediction-lab/src/authoritative-natural-paper-accounting-v1.js
import { createHash as createHash4 } from "node:crypto";
var SCHEMA_VERSION = "authoritative-natural-paper-account-ledger-v1";
var MARKET = "CRYPTO_FUTURES";
var CURRENCY = "USDT";
var EPSILON = 1e-8;
var AUTHORITATIVE_NATURAL_PAPER_ACCOUNTING_CONTRACT = Object.freeze({
  schemaVersion: SCHEMA_VERSION,
  market: MARKET,
  currency: CURRENCY,
  authenticatedSeedRequired: true,
  exactAccountBindingRequired: true,
  syntheticSeedAllowed: false,
  recurringLedgerDerivationAllowed: false,
  entryMarginReservationRequired: true,
  settlementMarginReleaseRequired: true,
  nativeCostAccountingRequired: true,
  fxEvidenceRequiredForKrwReporting: true,
  executionAuthority: "NONE",
  privateApiAllowed: false,
  liveTrading: false,
  financialMutationAllowed: false
});
function finite(value) {
  return typeof value === "number" && Number.isFinite(value);
}
function positive(value) {
  return finite(value) && value > 0;
}
function nonNegative(value) {
  return finite(value) && value >= 0;
}
function nonEmpty(value) {
  return typeof value === "string" && value.trim().length > 0;
}
function digest(value) {
  return typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
}
function immutableSha(value) {
  return typeof value === "string" && /^[0-9a-f]{40}$/u.test(value);
}
function accountError(code) {
  return Object.assign(new Error(code), { code });
}
function validatePaperState(state) {
  if (!state || state.schemaVersion !== 1 || !state.account) {
    throw accountError("AUTHORITATIVE_NATURAL_PAPER_STATE_INVALID");
  }
  const account = state.account;
  for (const value of [
    account.initialBalance,
    account.cashBalance,
    account.realizedPnl,
    account.unrealizedPnl,
    account.equity,
    account.usedMargin,
    account.availableMargin
  ]) {
    if (!finite(value)) throw accountError("AUTHORITATIVE_NATURAL_PAPER_ACCOUNT_VALUE_INVALID");
  }
  if (!positive(account.initialBalance) || !positive(account.equity) || !nonEmpty(account.id)) {
    throw accountError("AUTHORITATIVE_NATURAL_PAPER_ACCOUNT_IDENTITY_INVALID");
  }
  if (!Array.isArray(state.orders) || !Array.isArray(state.positions) || !Array.isArray(state.fills) || !Array.isArray(state.journal) || !Array.isArray(state.processedEventIds) || !state.riskState) {
    throw accountError("AUTHORITATIVE_NATURAL_PAPER_STATE_COLLECTION_INVALID");
  }
  if ([
    state.riskState.dailyRealizedPnl,
    state.riskState.weeklyRealizedPnl,
    state.riskState.consecutiveLosses
  ].some((value) => !finite(value))) {
    throw accountError("AUTHORITATIVE_NATURAL_PAPER_RISK_STATE_INVALID");
  }
}
function isAuthoritativeNaturalPaperLedger(value) {
  return value?.schemaVersion === SCHEMA_VERSION;
}
function validateAuthoritativeNaturalPaperLedger(value, { expectedPublisherAccountIdSha256 = null, expectedSourceSha = null } = {}) {
  if (!isAuthoritativeNaturalPaperLedger(value) || value.status !== "READY" || value.market !== MARKET || value.baseCurrency !== CURRENCY || value.executionAuthority !== "NONE" || value.privateApiAllowed !== false || value.liveTrading !== false || value.financialMutationAllowed !== false) {
    throw accountError("AUTHORITATIVE_NATURAL_PAPER_LEDGER_INVALID");
  }
  if (!value.accountBinding || !digest(value.accountBinding.publisherAccountIdSha256) || !immutableSha(value.accountBinding.sourceSha) || !digest(value.accountBinding.seedStateDigestSha256) || !nonEmpty(value.accountBinding.accountId)) {
    throw accountError("AUTHORITATIVE_NATURAL_PAPER_LEDGER_BINDING_INVALID");
  }
  if (expectedPublisherAccountIdSha256 != null && value.accountBinding.publisherAccountIdSha256 !== expectedPublisherAccountIdSha256) {
    throw accountError("AUTHORITATIVE_NATURAL_PAPER_ACCOUNT_BINDING_MISMATCH");
  }
  if (expectedSourceSha != null && value.accountBinding.sourceSha !== expectedSourceSha) {
    throw accountError("AUTHORITATIVE_NATURAL_PAPER_SOURCE_SHA_MISMATCH");
  }
  if (!Array.isArray(value.reservations) || !Array.isArray(value.appliedEntryIds) || !Array.isArray(value.appliedSettlementIds)) {
    throw accountError("AUTHORITATIVE_NATURAL_PAPER_LEDGER_COLLECTION_INVALID");
  }
  validatePaperState(value.paperState);
  const active = value.reservations.filter((reservation) => reservation?.status === "OPEN");
  for (const reservation of active) {
    if (!nonEmpty(reservation.paperSampleId) || !nonEmpty(reservation.positionId) || !positive(reservation.requiredMargin) || !positive(reservation.entryNotional) || !nonNegative(reservation.entryCost) || !positive(reservation.quantity)) {
      throw accountError("AUTHORITATIVE_NATURAL_PAPER_RESERVATION_INVALID");
    }
  }
  const expectedUsedMargin = active.reduce((sum, reservation) => sum + reservation.requiredMargin, 0);
  if (Math.abs(value.paperState.account.usedMargin - expectedUsedMargin) > Math.max(EPSILON, expectedUsedMargin * 1e-9)) {
    throw accountError("AUTHORITATIVE_NATURAL_PAPER_MARGIN_RECONCILIATION_FAILED");
  }
  if (value.paperState.account.availableMargin < -EPSILON) {
    throw accountError("AUTHORITATIVE_NATURAL_PAPER_NEGATIVE_AVAILABLE_MARGIN");
  }
  return value;
}

// ../market-prediction-lab/src/natural-paper-position-settlement-lifecycle-v1.js
import { createHash as createHash14 } from "node:crypto";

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

// ../market-prediction-lab/src/adaptive-multi-evidence-point-in-time-v2.js
import { createHash as createHash6 } from "node:crypto";
var ADAPTIVE_MULTI_EVIDENCE_FAMILIES = Object.freeze([
  "PRICE_STRUCTURE",
  "TREND",
  "MOMENTUM",
  "CANDLE",
  "PATTERN",
  "VOLUME",
  "VOLATILITY",
  "NEWS",
  "DISCLOSURE",
  "DERIVATIVES",
  "FUNDAMENTAL_FACTOR",
  "LITERATURE",
  "YOUTUBE",
  "GLOBAL_RISK"
]);
var FAMILY_SET = new Set(ADAPTIVE_MULTI_EVIDENCE_FAMILIES);

// ../market-prediction-lab/src/contracts.js
var MARKETS = Object.freeze([
  "KR_STOCK",
  "US_STOCK",
  "CRYPTO_SPOT",
  "CRYPTO_FUTURES"
]);
var TIMEFRAMES = Object.freeze(["15m", "1h", "4h", "1d"]);

// ../market-prediction-lab/src/adaptive-multi-evidence-price-structure-v2.js
var DEFAULTS = Object.freeze({
  atrPeriod: 14,
  volumeLookback: 20,
  pivotLeftBars: 2,
  pivotRightBars: 2,
  equalityTolerance: 15e-4,
  retestToleranceAtr: 0.25,
  compressionLookback: 5
});

// ../market-prediction-lab/src/adaptive-multi-evidence-market-features-v2.js
var DEFAULTS2 = Object.freeze({
  emaFastPeriod: 20,
  emaSlowPeriod: 50,
  slopeLookback: 5,
  adxPeriod: 14,
  atrPeriod: 14,
  donchianPeriod: 20,
  rocPeriod: 12,
  rsiPeriod: 14,
  macdFastPeriod: 12,
  macdSlowPeriod: 26,
  macdSignalPeriod: 9,
  momentumPersistenceLookback: 8,
  relativeStrengthLookback: 20,
  volumeLookback: 20,
  realizedVolatilityLookback: 20,
  rangeLookback: 10,
  abnormalZThreshold: 2,
  structurePersistenceSwings: 6
});

// ../market-prediction-lab/src/adaptive-multi-evidence-regime-router-v2.js
var ADAPTIVE_MULTI_EVIDENCE_REGIMES_V2 = Object.freeze([
  "STRONG_TREND_UP",
  "TREND_UP",
  "RANGE",
  "TREND_DOWN",
  "STRONG_TREND_DOWN",
  "VOLATILITY_COMPRESSION",
  "HIGH_VOLATILITY",
  "PANIC_DISLOCATION",
  "UNKNOWN"
]);
var DEFAULTS3 = Object.freeze({
  trendAdxMinimum: 20,
  strongTrendAdxMinimum: 35,
  rangeAdxMaximum: 18,
  compressionRangeRatioMaximum: 0.8,
  highVolatilityAtrPctMinimum: 0.05,
  highVolatilityRangeRatioMinimum: 1.8,
  panicGapPctMinimum: 0.06,
  panicRangeZMinimum: 3,
  panicVolumeZMinimum: 3
});
var TREND_ROUTES = Object.freeze(["BREAKOUT", "MOMENTUM", "TREND_FOLLOWING"]);
var RANGE_ROUTES = Object.freeze(["MEAN_REVERSION", "RANGE", "VWAP_DEVIATION"]);

// ../market-prediction-lab/src/research-trial-registry.js
import { createHash as createHash7 } from "node:crypto";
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

// ../market-prediction-lab/src/data-quality.js
import { createHash as createHash8 } from "node:crypto";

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
import { createHash as createHash9 } from "node:crypto";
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

// ../market-prediction-lab/src/research-tournament-engine-v1.js
import { performance as performance2 } from "node:perf_hooks";

// ../market-prediction-lab/src/autonomous-strategy-formula-generator-v1.js
import { createHash as createHash12 } from "node:crypto";
import { performance } from "node:perf_hooks";

// ../packages/strategy-hypothesis/src/contract.js
import { createHash as createHash11 } from "node:crypto";

// ../packages/external-research/src/canonical-json.js
import { createHash as createHash10 } from "node:crypto";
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

// ../market-prediction-lab/src/adaptive-multi-evidence-formula-tournament-v2.js
var SIDES = Object.freeze({
  KR_STOCK: /* @__PURE__ */ new Set(["BUY"]),
  US_STOCK: /* @__PURE__ */ new Set(["BUY"]),
  CRYPTO_SPOT: /* @__PURE__ */ new Set(["BUY"]),
  CRYPTO_FUTURES: /* @__PURE__ */ new Set(["LONG", "SHORT"])
});

// ../market-prediction-lab/src/adaptive-multi-evidence-meta-decision-v2.js
var HARD_GATE_NAMES = Object.freeze([
  "DATA_QUALITY",
  "IDENTITY",
  "FRESHNESS",
  "REGIME",
  "EVENT_RISK",
  "LIQUIDITY",
  "COST",
  "GLOBAL_RISK",
  "STRATEGY_HEALTH"
]);

// ../market-prediction-lab/src/adaptive-multi-evidence-cost-liquidity-v2.js
var COST_COMPONENTS2 = Object.freeze([
  "commissionBps",
  "taxBps",
  "spreadBps",
  "slippageBps",
  "fundingBps",
  "latencyBps",
  "liquidityImpactBps",
  "partialFillImpactBps"
]);

// ../market-prediction-lab/src/adaptive-multi-evidence-position-policy-v2.js
var ADAPTIVE_V2_SCALE_IN_TRIGGERS = Object.freeze([
  "BREAKOUT_CONFIRMATION",
  "SUCCESSFUL_RETEST",
  "PULLBACK_CONTINUATION",
  "HIGHER_TIMEFRAME_CONFIRMATION"
]);

// ../market-prediction-lab/src/adaptive-multi-evidence-natural-paper-v2.js
var V2_CANDIDATE = /^generated-formula-candidate:sha256:[0-9a-f]{64}$/u;
function isAdaptiveMultiEvidenceV2FrozenCandidateId(value) {
  return typeof value === "string" && V2_CANDIDATE.test(value);
}

// ../market-prediction-lab/src/paper-public-provider-authority-v1.js
var DAY_MS2 = 24 * 60 * 60 * 1e3;
var FOUR_HOURS_MS = 4 * 60 * 60 * 1e3;
var PAPER_FORWARD_PROVIDER_AUTHORITY = Object.freeze({
  KR_STOCK: Object.freeze({ provider: "yahoo-public-chart", symbol: "005930", timeframe: "1d", intervalMs: DAY_MS2, closeOffsetMs: 6.5 * 60 * 60 * 1e3, maxAgeMs: 4 * DAY_MS2 }),
  US_STOCK: Object.freeze({ provider: "yahoo-public-chart", symbol: "SPY", timeframe: "1d", intervalMs: DAY_MS2, closeOffsetMs: 6.5 * 60 * 60 * 1e3, maxAgeMs: 4 * DAY_MS2 }),
  CRYPTO_SPOT: Object.freeze({ provider: "upbit-public-candles", symbol: "BTC", timeframe: "4h", intervalMs: FOUR_HOURS_MS, maxAgeMs: 8 * 60 * 60 * 1e3 }),
  CRYPTO_FUTURES: Object.freeze({ provider: "bitget-public-v2", symbol: "BTCUSDT", timeframe: "4h", intervalMs: FOUR_HOURS_MS, maxAgeMs: 8 * 60 * 60 * 1e3 })
});

// ../market-prediction-lab/src/natural-paper-trigger-bound-settlement-cost-producer-v1.js
import { createHash as createHash13 } from "node:crypto";
var NATURAL_PAPER_TRIGGER_BOUND_SETTLEMENT_COST_PRODUCER_VERSION = "natural-paper-trigger-bound-settlement-cost-producer-v1";
var AUTHORITATIVE_NATURAL_PAPER_TRIGGER_SETTLEMENT_EVIDENCE_VERSION = "authoritative-natural-paper-trigger-settlement-evidence-v1";
var CANONICALLY_BOUND_OBSERVATIONS = /* @__PURE__ */ new WeakSet();
var COST_COMPONENTS3 = Object.freeze([
  "commission",
  "tax",
  "spread",
  "slippage",
  "funding",
  "latency",
  "liquidityImpact",
  "partialFillImpact"
]);
function stableSerialize(value, seen = /* @__PURE__ */ new WeakSet()) {
  if (value && typeof value === "object") {
    if (seen.has(value)) throw new TypeError("cyclic evidence is forbidden");
    seen.add(value);
  }
  if (Array.isArray(value)) {
    const serialized = `[${value.map((item) => stableSerialize(item, seen)).join(",")}]`;
    seen.delete(value);
    return serialized;
  }
  if (value && typeof value === "object") {
    const serialized = `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableSerialize(value[key], seen)}`).join(",")}}`;
    seen.delete(value);
    return serialized;
  }
  return JSON.stringify(value) ?? "undefined";
}
function hash(value) {
  try {
    return createHash13("sha256").update(stableSerialize(value)).digest("hex");
  } catch {
    return null;
  }
}
function nonEmpty2(value) {
  return typeof value === "string" && value.trim().length > 0;
}
function digest2(value) {
  return nonEmpty2(value) && /^[0-9a-f]{64}$/iu.test(value);
}
function positive2(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}
function safeTime(value) {
  return Number.isSafeInteger(value) && value > 0;
}
function deepFreeze2(value, seen = /* @__PURE__ */ new WeakSet()) {
  if (!value || typeof value !== "object" || Object.isFrozen(value) || seen.has(value)) return value;
  seen.add(value);
  for (const child of Object.values(value)) deepFreeze2(child, seen);
  return Object.freeze(value);
}
function unique(values) {
  return [...new Set(values)];
}
function safetyEnvelope() {
  return Object.freeze({
    simulatedOnly: true,
    liveOrderAllowed: false,
    privateTradingApiAllowed: false,
    orderSubmitted: false,
    exchangeRequestSent: false,
    productionMutationAllowed: false,
    executionAuthority: "NONE"
  });
}
function blocked(blockers2) {
  return deepFreeze2({
    schemaVersion: NATURAL_PAPER_TRIGGER_BOUND_SETTLEMENT_COST_PRODUCER_VERSION,
    status: "BLOCKED_DATA",
    fullCostReady: false,
    blockers: unique(blockers2),
    unknownIsZero: false,
    unavailableCostConvertedToZero: false,
    naturalSampleCredit: 0,
    ...safetyEnvelope()
  });
}
function positionIdentity(position) {
  return {
    positionId: position?.positionId,
    paperSampleId: position?.paperSampleId,
    signalId: position?.signalId,
    market: position?.market,
    symbol: position?.symbol,
    signalTimeframe: position?.sample?.identity?.timeframe,
    horizon: position?.sample?.identity?.horizon,
    direction: position?.direction,
    candidateId: position?.candidateId,
    strategyFamily: position?.strategyFamily,
    strategyId: position?.strategyId,
    strategyVersion: position?.strategyVersion,
    parameterHash: position?.parameterHash,
    parameterDigest: position?.parameterDigest,
    researchCodeSha: position?.researchCodeSha,
    costPolicyVersion: position?.costPolicyVersion,
    accountMode: position?.accountMode
  };
}
function frozenCandidateIdentityBlockers(position) {
  const blockers2 = [];
  if (!/^paper-candidate-v1:[0-9a-f]{64}$/u.test(position?.candidateId ?? "") && !/^phase3-candidate:sha256:[0-9a-f]{64}$/u.test(position?.candidateId ?? "") && !isAdaptiveMultiEvidenceV2FrozenCandidateId(position?.candidateId)) {
    blockers2.push("PAPER_POSITION_CANDIDATE_ID_REQUIRED");
  }
  if (!nonEmpty2(position?.strategyFamily)) blockers2.push("PAPER_POSITION_STRATEGY_FAMILY_REQUIRED");
  if (!nonEmpty2(position?.parameterDigest)) blockers2.push("PAPER_POSITION_PARAMETER_DIGEST_REQUIRED");
  else if (position.parameterDigest !== position.parameterHash) {
    blockers2.push("PAPER_POSITION_PARAMETER_IDENTITY_MISMATCH");
  }
  if (position?.accountMode !== "PAPER") blockers2.push("PAPER_POSITION_ACCOUNT_MODE_REQUIRED");
  return blockers2;
}
function exitExecutionIdentity(position, trigger, sourceIdentity, provenanceId, exitExecution) {
  const payload = {
    exitTriggerId: trigger?.exitTriggerId,
    triggerObservationId: trigger?.triggerObservationId,
    triggeredAtMs: trigger?.triggeredAtMs,
    positionId: position?.positionId,
    paperSampleId: position?.paperSampleId,
    entryId: position?.paperSampleId,
    provider: exitExecution?.dataEvidence?.provider,
    market: position?.market,
    symbol: position?.symbol,
    timeframe: position?.sample?.identity?.timeframe,
    horizon: position?.sample?.identity?.horizon,
    direction: position?.direction,
    candidateId: position?.candidateId,
    strategyFamily: position?.strategyFamily,
    strategyId: position?.strategyId,
    strategyVersion: position?.strategyVersion,
    parameterHash: position?.parameterHash,
    parameterDigest: position?.parameterDigest,
    researchCodeSha: position?.researchCodeSha,
    accountMode: position?.accountMode,
    costPolicyVersion: position?.costPolicyVersion,
    sourceIdentity,
    provenanceId,
    exitExecutionDigest: hash(exitExecution)
  };
  return { ...payload, exitExecutionId: hash(payload) };
}
function triggerIdentityValid(position, trigger) {
  if (!trigger || typeof trigger !== "object" || !digest2(trigger.exitTriggerId)) return false;
  const { exitTriggerId, ...payload } = trigger;
  const expectedStrategyIdentity = {
    candidateId: position?.candidateId,
    strategyFamily: position?.strategyFamily,
    strategyId: position?.strategyId,
    strategyVersion: position?.strategyVersion,
    parameterHash: position?.parameterHash,
    parameterDigest: position?.parameterDigest,
    researchCodeSha: position?.researchCodeSha?.toLowerCase(),
    accountMode: position?.accountMode
  };
  return exitTriggerId === hash(payload) && trigger.positionId === position?.positionId && trigger.paperSampleId === position?.paperSampleId && trigger.candidateId === position?.candidateId && trigger.strategyId === position?.strategyId && trigger.researchCodeSha?.toLowerCase() === position?.researchCodeSha?.toLowerCase() && same(trigger.strategyIdentity, expectedStrategyIdentity) && trigger.costPolicyVersion === position?.costPolicyVersion && trigger.positionLifecycleDigest === position?.lifecycle?.immutableContractDigest;
}
function same(left, right) {
  const leftDigest = hash(left);
  const rightDigest = hash(right);
  return digest2(leftDigest) && digest2(rightDigest) && leftDigest === rightDigest;
}
function evidenceReplayBlockers(evidence) {
  const blockers2 = [];
  for (const [field, code] of [
    ["synthetic", "SYNTHETIC"],
    ["replay", "REPLAY"],
    ["backfill", "BACKFILL"],
    ["duplicate", "DUPLICATE"],
    ["historical", "HISTORICAL"],
    ["testOnly", "TEST_ONLY"]
  ]) {
    if (evidence?.[field] !== false) blockers2.push(`PAPER_POSITION_TRIGGER_BOUND_SETTLEMENT_${code}_EVIDENCE_FORBIDDEN`);
  }
  return blockers2;
}
function componentIdentityBlockers({ component, name, expectedPosition, expectedExecution, evaluatedAtMs, maximumAgeMs }) {
  const blockers2 = [];
  const code = name.toUpperCase();
  if (!nonEmpty2(component?.sourceIdentity) || !digest2(component?.provenanceId)) {
    blockers2.push(`PAPER_POSITION_SETTLEMENT_${code}_SOURCE_IDENTITY_MISSING`);
  }
  if (!same(component?.positionIdentity, expectedPosition)) {
    blockers2.push(`PAPER_POSITION_SETTLEMENT_${code}_POSITION_IDENTITY_MISMATCH`);
  }
  if (!same(component?.exitExecutionIdentity, expectedExecution)) {
    blockers2.push(`PAPER_POSITION_SETTLEMENT_${code}_EXIT_EXECUTION_IDENTITY_MISMATCH`);
  }
  const freshness = component?.freshness;
  if (!safeTime(component?.observedAtMs) || freshness?.observedAtMs !== component.observedAtMs || !positive2(freshness?.maximumAgeMs) || freshness.maximumAgeMs > maximumAgeMs || component.observedAtMs > evaluatedAtMs || evaluatedAtMs - component.observedAtMs > freshness.maximumAgeMs) {
    blockers2.push(`PAPER_POSITION_SETTLEMENT_${code}_FRESHNESS_IDENTITY_MISMATCH`);
  }
  return blockers2;
}
function bindingBlockers({ position, observation, trigger, evaluatedAtMs }) {
  const blockers2 = [];
  blockers2.push(...frozenCandidateIdentityBlockers(position));
  const binding = observation?.triggerBoundSettlementEvidence;
  const input = observation?.settlementInput;
  const cost = observation?.settlementCostEvidence;
  if (!triggerIdentityValid(position, trigger)) {
    blockers2.push("PAPER_POSITION_EXIT_TRIGGER_IDENTITY_MISMATCH");
  }
  if (!observation || typeof observation !== "object" || !CANONICALLY_BOUND_OBSERVATIONS.has(observation)) {
    blockers2.push("PAPER_POSITION_TRIGGER_BOUND_SETTLEMENT_CANONICAL_PRODUCER_REQUIRED");
  }
  if (binding?.schemaVersion !== NATURAL_PAPER_TRIGGER_BOUND_SETTLEMENT_COST_PRODUCER_VERSION || binding?.status !== "PRESENT" || binding?.fullCostReady !== true || binding?.unknownIsZero !== false || binding?.unavailableCostConvertedToZero !== false || binding?.executionAuthority !== "NONE" || binding?.liveOrderAllowed !== false || binding?.privateTradingApiAllowed !== false || binding?.orderSubmitted !== false || binding?.exchangeRequestSent !== false) {
    blockers2.push("PAPER_POSITION_TRIGGER_BOUND_SETTLEMENT_BINDING_MISSING");
  }
  if (!nonEmpty2(binding?.sourceIdentity) || !digest2(binding?.provenanceId)) {
    blockers2.push("PAPER_POSITION_TRIGGER_BOUND_SETTLEMENT_SOURCE_IDENTITY_MISSING");
  }
  const expectedPosition = positionIdentity(position);
  const expectedExecution = exitExecutionIdentity(
    position,
    trigger,
    binding?.sourceIdentity,
    binding?.provenanceId,
    input?.exitExecution
  );
  if (!digest2(expectedExecution.exitExecutionDigest) || !digest2(expectedExecution.exitExecutionId) || !nonEmpty2(expectedExecution.provider) || !nonEmpty2(expectedExecution.timeframe)) {
    blockers2.push("PAPER_POSITION_TRIGGER_BOUND_SETTLEMENT_EXIT_EXECUTION_IDENTITY_MISMATCH");
  }
  if (!same(binding?.positionIdentity, expectedPosition)) {
    blockers2.push("PAPER_POSITION_TRIGGER_BOUND_SETTLEMENT_POSITION_IDENTITY_MISMATCH");
  }
  if (!same(binding?.exitExecutionIdentity, expectedExecution)) {
    blockers2.push("PAPER_POSITION_TRIGGER_BOUND_SETTLEMENT_EXIT_EXECUTION_IDENTITY_MISMATCH");
  }
  const freshness = binding?.freshness;
  if (!safeTime(freshness?.observedAtMs) || !positive2(freshness?.maximumAgeMs) || freshness.maximumAgeMs > observation?.maxAgeMs || freshness.observedAtMs > evaluatedAtMs || evaluatedAtMs - freshness.observedAtMs > freshness.maximumAgeMs) {
    blockers2.push("PAPER_POSITION_TRIGGER_BOUND_SETTLEMENT_EVIDENCE_STALE");
  }
  if (binding?.exitTriggerId !== trigger?.exitTriggerId || input?.exitTriggerId !== trigger?.exitTriggerId || cost?.exitTriggerId !== trigger?.exitTriggerId) {
    blockers2.push("PAPER_POSITION_TRIGGER_BOUND_SETTLEMENT_EXIT_TRIGGER_MISMATCH");
  }
  if (binding?.exitExecutionId !== expectedExecution.exitExecutionId || input?.exitExecutionId !== expectedExecution.exitExecutionId || cost?.exitExecutionId !== expectedExecution.exitExecutionId) {
    blockers2.push("PAPER_POSITION_TRIGGER_BOUND_SETTLEMENT_EXIT_EXECUTION_ID_MISMATCH");
  }
  const settlementInputDigest = hash(input);
  const settlementCostEvidenceDigest = hash(cost);
  if (!digest2(settlementInputDigest) || !digest2(settlementCostEvidenceDigest) || binding?.settlementInputDigest !== settlementInputDigest || binding?.settlementCostEvidenceDigest !== settlementCostEvidenceDigest) {
    blockers2.push("PAPER_POSITION_TRIGGER_BOUND_SETTLEMENT_PAYLOAD_DIGEST_MISMATCH");
  }
  const bindingPayload = {
    schemaVersion: binding?.schemaVersion,
    exitTriggerId: binding?.exitTriggerId,
    exitExecutionId: binding?.exitExecutionId,
    sourceIdentity: binding?.sourceIdentity,
    provenanceId: binding?.provenanceId,
    positionIdentity: binding?.positionIdentity,
    exitExecutionIdentity: binding?.exitExecutionIdentity,
    freshness: binding?.freshness,
    settlementInputDigest: binding?.settlementInputDigest,
    settlementCostEvidenceDigest: binding?.settlementCostEvidenceDigest
  };
  const bindingDigest = hash(bindingPayload);
  if (!digest2(bindingDigest) || binding?.evidenceDigest !== bindingDigest) {
    blockers2.push("PAPER_POSITION_TRIGGER_BOUND_SETTLEMENT_BINDING_DIGEST_MISMATCH");
  }
  if (!same(cost?.positionIdentity, expectedPosition) || !same(cost?.exitExecutionIdentity, expectedExecution) || cost?.sourceIdentity !== binding?.sourceIdentity || cost?.provenanceId !== binding?.provenanceId) {
    blockers2.push("PAPER_POSITION_SETTLEMENT_COST_ENVELOPE_IDENTITY_MISMATCH");
  }
  const maximumAgeMs = cost?.maximumAgeMs;
  if (!positive2(maximumAgeMs) || maximumAgeMs > observation?.maxAgeMs) {
    blockers2.push("PAPER_POSITION_SETTLEMENT_COST_FRESHNESS_IDENTITY_MISMATCH");
  }
  for (const name of COST_COMPONENTS3) {
    blockers2.push(...componentIdentityBlockers({
      component: cost?.components?.[name],
      name,
      expectedPosition,
      expectedExecution,
      evaluatedAtMs,
      maximumAgeMs
    }));
  }
  const funding = cost?.components?.funding;
  if (cost?.projectedFundingRealized !== false || funding?.projectedIsRealized !== false || funding?.evidenceClass === "PROJECTED_COMPONENT" || position?.market === "CRYPTO_FUTURES" && funding?.realized !== true) {
    blockers2.push("PAPER_POSITION_PROJECTED_FUNDING_REALIZATION_FORBIDDEN");
  }
  if (position?.market !== "CRYPTO_FUTURES" && funding?.realized !== false) {
    blockers2.push("PAPER_POSITION_NON_FUTURES_FUNDING_REALIZATION_MISMATCH");
  }
  return unique(blockers2);
}
function validateNaturalPaperTriggerBoundSettlementEvidence({
  position,
  observation,
  trigger = position?.lifecycle?.pendingExit,
  evaluatedAtMs
} = {}) {
  const blockers2 = bindingBlockers({ position, observation, trigger, evaluatedAtMs });
  return deepFreeze2({
    schemaVersion: NATURAL_PAPER_TRIGGER_BOUND_SETTLEMENT_COST_PRODUCER_VERSION,
    status: blockers2.length === 0 ? "PRESENT" : "BLOCKED_DATA",
    fullCostReady: blockers2.length === 0,
    exitExecutionId: blockers2.length === 0 ? observation?.triggerBoundSettlementEvidence?.exitExecutionId : null,
    blockers: blockers2,
    unknownIsZero: false,
    unavailableCostConvertedToZero: false,
    naturalSampleCredit: 0,
    ...safetyEnvelope()
  });
}
function bindNaturalPaperTriggerBoundSettlementEvidence({
  position,
  observation,
  authoritativeEvidence,
  evaluatedAtMs
} = {}) {
  const trigger = position?.lifecycle?.pendingExit;
  const blockers2 = [];
  blockers2.push(...frozenCandidateIdentityBlockers(position));
  if (!triggerIdentityValid(position, trigger)) blockers2.push("PAPER_POSITION_EXIT_TRIGGER_IDENTITY_MISMATCH");
  if (!safeTime(evaluatedAtMs)) blockers2.push("PAPER_POSITION_EVALUATED_AT_REQUIRED");
  if (authoritativeEvidence?.schemaVersion !== AUTHORITATIVE_NATURAL_PAPER_TRIGGER_SETTLEMENT_EVIDENCE_VERSION || authoritativeEvidence?.status !== "PRESENT" || authoritativeEvidence?.fullCostReady !== true || authoritativeEvidence?.unknownIsZero !== false || authoritativeEvidence?.unavailableCostConvertedToZero !== false || authoritativeEvidence?.executionAuthority !== "NONE" || authoritativeEvidence?.liveOrderAllowed !== false || authoritativeEvidence?.privateTradingApiAllowed !== false || authoritativeEvidence?.orderSubmitted !== false || authoritativeEvidence?.exchangeRequestSent !== false) {
    blockers2.push("PAPER_POSITION_AUTHORITATIVE_SETTLEMENT_EVIDENCE_MISSING");
  }
  blockers2.push(...evidenceReplayBlockers(authoritativeEvidence));
  const sourceIdentity = authoritativeEvidence?.sourceIdentity;
  const provenanceId = authoritativeEvidence?.provenanceId;
  if (!nonEmpty2(sourceIdentity) || !digest2(provenanceId)) {
    blockers2.push("PAPER_POSITION_TRIGGER_BOUND_SETTLEMENT_SOURCE_IDENTITY_MISSING");
  }
  const input = authoritativeEvidence?.settlementInput;
  const cost = authoritativeEvidence?.settlementCostEvidence;
  const expectedPosition = positionIdentity(position);
  const expectedExecution = exitExecutionIdentity(
    position,
    trigger,
    sourceIdentity,
    provenanceId,
    input?.exitExecution
  );
  if (!digest2(expectedExecution.exitExecutionDigest) || !digest2(expectedExecution.exitExecutionId) || !nonEmpty2(expectedExecution.provider) || !nonEmpty2(expectedExecution.timeframe)) {
    blockers2.push("PAPER_POSITION_TRIGGER_BOUND_SETTLEMENT_EXIT_EXECUTION_IDENTITY_MISMATCH");
  }
  if (!same(authoritativeEvidence?.positionIdentity, expectedPosition)) {
    blockers2.push("PAPER_POSITION_TRIGGER_BOUND_SETTLEMENT_POSITION_IDENTITY_MISMATCH");
  }
  if (!same(authoritativeEvidence?.exitExecutionIdentity, expectedExecution)) {
    blockers2.push("PAPER_POSITION_TRIGGER_BOUND_SETTLEMENT_EXIT_EXECUTION_IDENTITY_MISMATCH");
  }
  const freshness = authoritativeEvidence?.freshness;
  if (!safeTime(freshness?.observedAtMs) || !positive2(freshness?.maximumAgeMs) || freshness.maximumAgeMs > observation?.maxAgeMs || freshness.observedAtMs > evaluatedAtMs || evaluatedAtMs - freshness.observedAtMs > freshness.maximumAgeMs) {
    blockers2.push("PAPER_POSITION_TRIGGER_BOUND_SETTLEMENT_EVIDENCE_STALE");
  }
  if (input?.exitTriggerId !== trigger?.exitTriggerId || cost?.exitTriggerId !== trigger?.exitTriggerId) {
    blockers2.push("PAPER_POSITION_TRIGGER_BOUND_SETTLEMENT_EXIT_TRIGGER_MISMATCH");
  }
  if (authoritativeEvidence?.exitExecutionId !== expectedExecution.exitExecutionId || input?.exitExecutionId !== expectedExecution.exitExecutionId || cost?.exitExecutionId !== expectedExecution.exitExecutionId) {
    blockers2.push("PAPER_POSITION_TRIGGER_BOUND_SETTLEMENT_EXIT_EXECUTION_ID_MISMATCH");
  }
  if (input?.exitBar?.timestampMs !== trigger?.triggeredAtMs || input?.exitBar?.open !== trigger?.bar?.open || input?.exitBar?.high !== trigger?.bar?.high || input?.exitBar?.low !== trigger?.bar?.low || input?.exitBar?.close !== trigger?.bar?.close) {
    blockers2.push("PAPER_POSITION_TRIGGER_BOUND_SETTLEMENT_BAR_MISMATCH");
  }
  if (input?.exitExecution?.costPolicy?.version !== position?.costPolicyVersion) {
    blockers2.push("PAPER_POSITION_TRIGGER_BOUND_SETTLEMENT_COST_POLICY_MISMATCH");
  }
  const settlementInputDigest = hash(input);
  const settlementCostEvidenceDigest = hash(cost);
  if (!digest2(settlementInputDigest) || !digest2(settlementCostEvidenceDigest)) {
    blockers2.push("PAPER_POSITION_TRIGGER_BOUND_SETTLEMENT_PAYLOAD_DIGEST_MISMATCH");
  }
  if (blockers2.length > 0) return blocked(blockers2);
  const settlementInput = structuredClone(input);
  const settlementCostEvidence = structuredClone(cost);
  const bindingPayload = {
    schemaVersion: NATURAL_PAPER_TRIGGER_BOUND_SETTLEMENT_COST_PRODUCER_VERSION,
    exitTriggerId: trigger.exitTriggerId,
    exitExecutionId: expectedExecution.exitExecutionId,
    sourceIdentity,
    provenanceId,
    positionIdentity: expectedPosition,
    exitExecutionIdentity: expectedExecution,
    freshness: structuredClone(freshness),
    settlementInputDigest,
    settlementCostEvidenceDigest
  };
  const triggerBoundSettlementEvidence = {
    ...bindingPayload,
    status: "PRESENT",
    fullCostReady: true,
    evidenceDigest: hash(bindingPayload),
    unknownIsZero: false,
    unavailableCostConvertedToZero: false,
    naturalSampleCredit: 0,
    ...safetyEnvelope()
  };
  const boundObservation = deepFreeze2({
    ...structuredClone(observation),
    settlementInput,
    settlementCostEvidence,
    triggerBoundSettlementEvidence
  });
  CANONICALLY_BOUND_OBSERVATIONS.add(boundObservation);
  const validation = validateNaturalPaperTriggerBoundSettlementEvidence({
    position,
    observation: boundObservation,
    trigger,
    evaluatedAtMs
  });
  if (validation.status !== "PRESENT") return blocked(validation.blockers);
  return deepFreeze2({
    schemaVersion: NATURAL_PAPER_TRIGGER_BOUND_SETTLEMENT_COST_PRODUCER_VERSION,
    status: "PRESENT",
    fullCostReady: true,
    observation: boundObservation,
    exitTriggerId: trigger.exitTriggerId,
    exitExecutionId: expectedExecution.exitExecutionId,
    evidenceDigest: triggerBoundSettlementEvidence.evidenceDigest,
    blockers: [],
    unknownIsZero: false,
    unavailableCostConvertedToZero: false,
    naturalSampleCredit: 0,
    ...safetyEnvelope()
  });
}
var NATURAL_PAPER_TRIGGER_BOUND_SETTLEMENT_COST_PRODUCER_SAFETY = safetyEnvelope();

// ../market-prediction-lab/src/natural-paper-position-settlement-lifecycle-v1.js
var NATURAL_SETTLEMENT_COST_COMPONENTS = Object.freeze([
  "commission",
  "tax",
  "spread",
  "slippage",
  "funding",
  "latency",
  "liquidityImpact",
  "partialFillImpact"
]);

// ../market-prediction-lab/src/recurring-paper-loop-v1.js
var MARKETS2 = Object.freeze(["KR_STOCK", "US_STOCK", "CRYPTO_SPOT", "CRYPTO_FUTURES"]);
var MARKET_SET2 = new Set(MARKETS2);
function stableSerialize2(value) {
  if (Array.isArray(value)) return `[${value.map(stableSerialize2).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableSerialize2(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}
function hash2(value) {
  return createHash15("sha256").update(stableSerialize2(value)).digest("hex");
}
function nonEmpty3(value) {
  return typeof value === "string" && value.trim().length > 0;
}
function immutableSha2(value) {
  return typeof value === "string" && /^[0-9a-f]{40}$/iu.test(value);
}
function validateIdentity(identity) {
  if (!nonEmpty3(identity?.strategyId)) throw new Error("PAPER_LOOP_STRATEGY_ID_REQUIRED");
  if (!nonEmpty3(identity?.strategyVersion)) throw new Error("PAPER_LOOP_STRATEGY_VERSION_REQUIRED");
  if (!nonEmpty3(identity?.parameterHash)) throw new Error("PAPER_LOOP_PARAMETER_HASH_REQUIRED");
  if (!immutableSha2(identity?.researchCodeSha)) throw new Error("PAPER_LOOP_RESEARCH_SHA_REQUIRED");
  if (!nonEmpty3(identity?.costPolicyVersion)) throw new Error("PAPER_LOOP_COST_POLICY_REQUIRED");
  if (!nonEmpty3(identity?.executionPolicyVersion)) throw new Error("PAPER_LOOP_EXECUTION_POLICY_REQUIRED");
}
function identityFingerprint(identity) {
  validateIdentity(identity);
  return hash2({ ...identity, researchCodeSha: identity.researchCodeSha.toLowerCase() });
}
function assertSafety(value, code) {
  if (value?.simulatedOnly !== true || value?.liveOrderAllowed !== false || value?.privateTradingApiAllowed !== false || value?.orderSubmitted !== false || value?.exchangeRequestSent !== false) throw new Error(code);
}
function validateLegacyLedgerSnapshot(ledger) {
  if (!ledger || !["READY", "PARTIAL"].includes(ledger.status)) throw new Error("PAPER_LOOP_LEDGER_NOT_USABLE");
  if (ledger.initialCapitalKrw !== 1e6 || ledger.baseCurrency !== "KRW") throw new Error("PAPER_LOOP_CAPITAL_CONTRACT_MISMATCH");
  if (ledger.status !== "READY" && ledger.totalEquityKrw != null) throw new Error("PAPER_LOOP_PARTIAL_EQUITY_FABRICATED");
  assertSafety(ledger, "PAPER_LOOP_LEDGER_SAFETY_VIOLATION");
}
function validateLedgerSnapshot(ledger) {
  if (isAuthoritativeNaturalPaperLedger(ledger)) {
    validateAuthoritativeNaturalPaperLedger(ledger);
    assertSafety(ledger, "PAPER_LOOP_LEDGER_SAFETY_VIOLATION");
    return;
  }
  validateLegacyLedgerSnapshot(ledger);
}
function validateState(state) {
  if (state?.schemaVersion !== "recurring-paper-loop-v1") throw new Error("PAPER_LOOP_STATE_SCHEMA_UNSUPPORTED");
  validateIdentity(state.identity);
  if (state.identityFingerprint !== identityFingerprint(state.identity)) throw new Error("PAPER_LOOP_IDENTITY_FINGERPRINT_MISMATCH");
  if (!Array.isArray(state.cycles) || !Array.isArray(state.samples) || !Array.isArray(state.positions) || !Array.isArray(state.settlements)) {
    throw new Error("PAPER_LOOP_STATE_COLLECTION_INVALID");
  }
  validateLedgerSnapshot(state.ledger);
  assertSafety(state, "PAPER_LOOP_STATE_SAFETY_VIOLATION");
}
function restoreRecurringPaperLoopState(serialized, expectedIdentity) {
  const state = typeof serialized === "string" ? JSON.parse(serialized) : structuredClone(serialized);
  validateState(state);
  if (state.identityFingerprint !== identityFingerprint(expectedIdentity)) throw new Error("PAPER_LOOP_PREDECESSOR_IDENTITY_MISMATCH");
  return Object.freeze(structuredClone(state));
}

// src/services/manual-paper-canonical-contract.service.ts
import { createHash as createHash16 } from "node:crypto";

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
var finite2 = (value) => typeof value === "number" && Number.isFinite(value);
function validateState2(state) {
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
  if (accountNumbers.some((value) => !finite2(value)) || !(state.account.initialBalance > 0)) {
    throw new PaperTradingError("INVALID_PAPER_STATE", "\uBAA8\uC758\uACC4\uC88C \uACC4\uC0B0\uAC12\uC774 \uC62C\uBC14\uB974\uC9C0 \uC54A\uC2B5\uB2C8\uB2E4.");
  }
  if (!Array.isArray(state.orders) || !Array.isArray(state.positions) || !Array.isArray(state.fills) || !Array.isArray(state.journal)) {
    throw new PaperTradingError("INVALID_PAPER_STATE", "\uBAA8\uC758\uAC70\uB798 \uBAA9\uB85D \uD615\uC2DD\uC774 \uC62C\uBC14\uB974\uC9C0 \uC54A\uC2B5\uB2C8\uB2E4.");
  }
}

// src/services/manual-paper-canonical-contract.service.ts
var MANUAL_PAPER_CANONICAL_FIELDS = Object.freeze([
  "candidateId",
  "strategyId",
  "parameterHash",
  "market",
  "symbol",
  "timeframe",
  "side",
  "leverage"
]);
function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stable(value[key])}`).join(",")}}`;
  return JSON.stringify(value) ?? "null";
}
function manualPaperEvidenceSha256(value) {
  return createHash16("sha256").update(stable(value)).digest("hex");
}

// src/services/paper-canonical-validation-freshness-policy.service.ts
import { join } from "node:path";
var PAPER_CANONICAL_VALIDATION_FRESHNESS_POLICY_VERSION = "paper-canonical-validation-receipt-freshness-policy-v1";
var PAPER_CANONICAL_VALIDATION_FRESHNESS_POLICY_RELATIVE_PATH = "validation-receipt-policy.json";
function controlledError(code) {
  return Object.assign(new Error(code), { code });
}
function positiveSafeInteger(value) {
  return Number.isSafeInteger(value) && Number(value) > 0;
}
function record(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
function buildPaperCanonicalValidationFreshnessPolicy(maximumAgeMs) {
  if (!positiveSafeInteger(maximumAgeMs)) {
    throw controlledError("PAPER_CANONICAL_VALIDATION_RECEIPT_MAXIMUM_AGE_INVALID");
  }
  return Object.freeze({
    schemaVersion: PAPER_CANONICAL_VALIDATION_FRESHNESS_POLICY_VERSION,
    maximumAgeMs,
    evidenceSource: "FORWARD_RECOMMENDATION_OBSERVER",
    immutable: true,
    executionAuthority: "NONE",
    financialMutationAllowed: false,
    replayBackfillSyntheticManualCredit: 0
  });
}
function parsePaperCanonicalValidationFreshnessPolicy(raw) {
  if (!record(raw) || raw.schemaVersion !== PAPER_CANONICAL_VALIDATION_FRESHNESS_POLICY_VERSION || !positiveSafeInteger(raw.maximumAgeMs) || raw.evidenceSource !== "FORWARD_RECOMMENDATION_OBSERVER" || raw.immutable !== true || raw.executionAuthority !== "NONE" || raw.financialMutationAllowed !== false || raw.replayBackfillSyntheticManualCredit !== 0) {
    throw controlledError("PAPER_CANONICAL_VALIDATION_RECEIPT_POLICY_INVALID");
  }
  return buildPaperCanonicalValidationFreshnessPolicy(raw.maximumAgeMs);
}
async function resolvePaperCanonicalValidationReceiptMaximumAgeMs(input) {
  const stateRoot2 = String(input.stateRoot ?? "").trim();
  if (!stateRoot2) throw controlledError("PAPER_CANONICAL_VALIDATION_RECEIPT_POLICY_UNREADABLE");
  const policyPath = join(stateRoot2, PAPER_CANONICAL_VALIDATION_FRESHNESS_POLICY_RELATIVE_PATH);
  const explicit = String(input.env.PAPER_CANONICAL_VALIDATION_RECEIPT_MAXIMUM_AGE_MS ?? "").trim();
  if (explicit) {
    const maximumAgeMs = Number(explicit);
    if (!positiveSafeInteger(maximumAgeMs)) {
      throw controlledError("PAPER_CANONICAL_VALIDATION_RECEIPT_MAXIMUM_AGE_INVALID");
    }
    return Object.freeze({ maximumAgeMs, source: "ENV", policyPath });
  }
  let text;
  try {
    text = await input.readText(policyPath);
  } catch (error) {
    if (error?.code === "ENOENT") {
      throw controlledError("PAPER_CANONICAL_VALIDATION_RECEIPT_MAXIMUM_AGE_UNCONFIGURED");
    }
    throw controlledError("PAPER_CANONICAL_VALIDATION_RECEIPT_POLICY_UNREADABLE");
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    throw controlledError("PAPER_CANONICAL_VALIDATION_RECEIPT_POLICY_INVALID_JSON");
  }
  const policy = parsePaperCanonicalValidationFreshnessPolicy(raw);
  return Object.freeze({
    maximumAgeMs: policy.maximumAgeMs,
    source: "POLICY_FILE",
    policyPath
  });
}

// src/services/paper-trading-state-snapshot.service.ts
import { createHash as createHash17 } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";
var PAPER_TRADING_STATE_SNAPSHOT_VERSION = "paper-trading-state-snapshot-v2";
function finite3(value) {
  return typeof value === "number" && Number.isFinite(value);
}
function nonEmpty4(value) {
  return typeof value === "string" && value.trim().length > 0;
}
function immutableSha3(value) {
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
function deepFreeze3(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const nested of Object.values(value)) deepFreeze3(nested);
  }
  return value;
}
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const object = value;
    return `{${Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}
function stateDigest(state) {
  return createHash17("sha256").update(canonicalJson(state)).digest("hex");
}
function assertSnapshotState(state, nowMs, maximumAgeMs) {
  validateState2(state);
  if (!nonEmpty4(state.account.id)) throw new Error("PAPER_STATE_ACCOUNT_ID_REQUIRED");
  if (!finite3(state.account.equity) || state.account.equity <= 0) {
    throw new Error("PAPER_STATE_EQUITY_REQUIRED");
  }
  if (!state.riskState || [
    state.riskState.dailyRealizedPnl,
    state.riskState.weeklyRealizedPnl,
    state.riskState.consecutiveLosses
  ].some((value) => !finite3(value))) {
    throw new Error("PAPER_STATE_RISK_STATE_REQUIRED");
  }
  if (!Array.isArray(state.processedEventIds)) throw new Error("PAPER_STATE_EVENT_IDS_REQUIRED");
  for (const position of state.positions) {
    if (!finite3(position.notionalValue) || position.notionalValue < 0) {
      throw new Error("PAPER_STATE_POSITION_EXPOSURE_REQUIRED");
    }
  }
  const stateUpdatedAtMs = Date.parse(state.updatedAt);
  if (!finite3(stateUpdatedAtMs) || stateUpdatedAtMs <= 0 || stateUpdatedAtMs > nowMs) {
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
  if (!finite3(observedAtMs) || observedAtMs <= 0) throw new Error("PAPER_STATE_OBSERVED_AT_INVALID");
  if (!finite3(maximumAgeMs) || maximumAgeMs <= 0) throw new Error("PAPER_STATE_MAXIMUM_AGE_INVALID");
  if (!nonEmpty4(sourceOwner)) throw new Error("PAPER_STATE_SOURCE_OWNER_REQUIRED");
  if (!immutableSha3(sourceSha)) throw new Error("PAPER_STATE_SOURCE_SHA_REQUIRED");
  if (!canonicalMarket(market)) throw new Error("PAPER_STATE_MARKET_REQUIRED");
  if (!canonicalCurrency(currency)) throw new Error("PAPER_STATE_CURRENCY_REQUIRED");
  if (!sha256Digest(publisherAccountIdSha256)) {
    throw new Error("PAPER_STATE_PUBLISHER_ACCOUNT_BINDING_REQUIRED");
  }
  if (!Array.isArray(provenance) || provenance.length === 0 || provenance.some((value) => !nonEmpty4(value))) {
    throw new Error("PAPER_STATE_PROVENANCE_REQUIRED");
  }
  const clonedState = cloneJson(state);
  const stateUpdatedAtMs = assertSnapshotState(clonedState, observedAtMs, maximumAgeMs);
  const openPositionCount = clonedState.positions.filter((position) => position.status !== "closed").length;
  return deepFreeze3({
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
  const snapshot = cloneJson(value);
  if (snapshot.schemaVersion !== PAPER_TRADING_STATE_SNAPSHOT_VERSION || snapshot.paperStateSchemaVersion !== 1 || snapshot.immutable !== true || snapshot.executionAuthority !== "NONE" || snapshot.privateApiAllowed !== false || snapshot.liveTrading !== false || snapshot.financialMutationAllowed !== false) {
    throw new Error("PAPER_STATE_SNAPSHOT_CONTRACT_INVALID");
  }
  const rebuilt = createImmutablePaperTradingStateSnapshot({
    state: snapshot.state,
    sourceOwner: snapshot.sourceOwner,
    sourceSha: snapshot.sourceSha,
    market: snapshot.market,
    currency: snapshot.currency,
    provenance: snapshot.provenance,
    publisherAccountIdSha256: snapshot.publisherAccountIdSha256,
    observedAtMs: snapshot.observedAtMs,
    maximumAgeMs: snapshot.maximumAgeMs
  });
  if (!finite3(nowMs) || nowMs < rebuilt.observedAtMs || nowMs - rebuilt.stateUpdatedAtMs > rebuilt.maximumAgeMs) {
    throw new Error("PAPER_STATE_SNAPSHOT_STALE_OR_FUTURE");
  }
  if (snapshot.stateUpdatedAtMs !== rebuilt.stateUpdatedAtMs || snapshot.accountId !== rebuilt.accountId || snapshot.equity !== rebuilt.equity || snapshot.openPositionCount !== rebuilt.openPositionCount || snapshot.stateDigestSha256 !== rebuilt.stateDigestSha256) {
    throw new Error("PAPER_STATE_SNAPSHOT_DIGEST_MISMATCH");
  }
  return rebuilt;
}

// src/services/manual-paper-canonical-runtime-readiness.service.ts
var MANUAL_PAPER_CANONICAL_RUNTIME_READINESS_VERSION = "manual-paper-canonical-runtime-readiness-v1";
var DEFAULT_STATE_ROOT = "/opt/stock-app-data/paper-forward-v1";
var DEFAULT_PAPER_FORWARD_ROOT = "/opt/stock-app-data/paper-forward-v1/runtime-state";
var DEFAULT_FORWARD_OBSERVER_ARTIFACT_RELATIVE_PATH = "forward-observer";
var DEFAULT_VALIDATION_RECEIPT_RELATIVE_PATH = "validation-receipts";
var BINDING_RELATIVE_PATH = "publisher-binding.json";
var SNAPSHOT_RELATIVE_PATH = "publisher/paper-state-v2.json";
var RECURRING_STATE_RELATIVE_PATH = "state/recurring-paper-loop.json";
var ARTIFACT_FILES = Object.freeze(["state.json", "summary.json", "manifest.json"]);
var ENTRY_COMPONENTS = Object.freeze([
  "commission",
  "tax",
  "spread",
  "slippage",
  "funding",
  "latency",
  "liquidityImpact",
  "partialFillImpact"
]);
var ENTRY_COMPONENT_QUALITIES = Object.freeze(["OBSERVED", "DOCUMENTED", "ESTIMATED", "NOT_APPLICABLE"]);
var TRUTHY = /* @__PURE__ */ new Set(["1", "true", "yes", "on", "enabled"]);
function exactSha(value) {
  return typeof value === "string" && /^[0-9a-f]{40}$/u.test(value);
}
function sha2562(value) {
  return typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
}
function truthy(value) {
  return TRUTHY.has(String(value ?? "").trim().toLowerCase());
}
function nonEmpty5(value) {
  return typeof value === "string" && value.trim().length > 0;
}
function pushUnique(blockers2, blocker) {
  if (!blockers2.includes(blocker)) blockers2.push(blocker);
}
function record2(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
function positiveInteger(value) {
  return Number.isSafeInteger(value) && Number(value) > 0;
}
function fullCostPositionReady(position, expectedMainSha2) {
  const candidate = position?.entryCandidate;
  const provenance = position?.entryCostProvenance;
  const maximumAgeMs = candidate?.execution?.dataEvidence?.maxAgeMs;
  const entryTimestampMs = position?.entryTimestampMs;
  if (position?.researchCodeSha !== expectedMainSha2 || !candidate || candidate?.candidateId !== position?.candidateId || !record2(provenance) || provenance.policyId !== position?.costPolicyVersion || !nonEmpty5(provenance.providerProvenance) || !positiveInteger(maximumAgeMs) || !positiveInteger(entryTimestampMs)) {
    return false;
  }
  return ENTRY_COMPONENTS.every((name) => {
    const component = provenance?.components?.[name];
    return record2(component) && typeof component.valuePercent === "number" && Number.isFinite(component.valuePercent) && component.valuePercent >= 0 && nonEmpty5(component.source) && ENTRY_COMPONENT_QUALITIES.includes(component.quality) && positiveInteger(component.observedAtMs) && component.observedAtMs <= entryTimestampMs && entryTimestampMs - component.observedAtMs <= maximumAgeMs;
  });
}
function ownerPacketPayload(packet) {
  return {
    schemaVersion: packet.schemaVersion,
    positionId: packet.positionId,
    paperSampleId: packet.paperSampleId,
    candidateId: packet.candidateId,
    researchCodeSha: packet.researchCodeSha,
    exitTriggerId: packet.exitTriggerId,
    exitExecutionId: packet.exitExecutionId,
    evaluatedAtMs: packet.evaluatedAtMs,
    bindingEvidenceDigest: packet.bindingEvidenceDigest,
    position: packet.position,
    sourceObservation: packet.sourceObservation,
    authoritativeEvidence: packet.authoritativeEvidence,
    trigger: packet.trigger
  };
}
function durableSettlementReadiness(recurringState, expectedMainSha2, rebindSettlementEvidence) {
  const settlements = Array.isArray(recurringState?.settlements) ? recurringState.settlements : [];
  let packetReady = false;
  let rebindReady = false;
  let packetCount = 0;
  let rebindCount = 0;
  for (const settlement of settlements) {
    const packet = settlement?.canonicalOwnerEvidence;
    const identity = settlement?.settlementIdentity;
    if (!record2(settlement) || settlement?.researchCodeSha !== expectedMainSha2 || !record2(packet) || packet.schemaVersion !== "canonical-natural-settlement-owner-evidence-v1" || packet.researchCodeSha !== expectedMainSha2 || !record2(packet.position) || packet.position.researchCodeSha !== expectedMainSha2 || packet.positionId !== settlement.positionId || packet.candidateId !== settlement.candidateId || packet.exitTriggerId !== settlement.exitTriggerId || packet.exitExecutionId !== settlement.exitExecutionId || packet.executionAuthority !== "NONE" || packet.liveOrderAllowed !== false || packet.privateTradingApiAllowed !== false || packet.orderSubmitted !== false || packet.exchangeRequestSent !== false || packet.unknownIsZero !== false || packet.unavailableCostConvertedToZero !== false || packet.naturalSampleCredit !== 0 || !sha2562(packet.evidenceDigest) || manualPaperEvidenceSha256(ownerPacketPayload(packet)) !== packet.evidenceDigest || !record2(identity) || !sha2562(settlement.settlementId) || settlement.settlementId !== manualPaperEvidenceSha256(identity) || identity.candidateId !== settlement.candidateId || identity.positionId !== settlement.positionId || identity.entryId !== packet.paperSampleId || identity.exitTriggerId !== settlement.exitTriggerId || identity.exitExecutionId !== settlement.exitExecutionId || !sha2562(settlement.canonicalOwnerEvidenceBindingDigest) || settlement.canonicalOwnerEvidenceBindingDigest !== manualPaperEvidenceSha256({
      settlementId: settlement.settlementId,
      ownerEvidenceDigest: packet.evidenceDigest,
      exitTriggerId: settlement.exitTriggerId,
      exitExecutionId: settlement.exitExecutionId
    }) || manualPaperEvidenceSha256(packet.trigger) !== manualPaperEvidenceSha256(packet.position?.lifecycle?.pendingExit)) {
      continue;
    }
    packetReady = true;
    packetCount += 1;
    try {
      const rebound = rebindSettlementEvidence({
        position: packet.position,
        observation: packet.sourceObservation,
        authoritativeEvidence: packet.authoritativeEvidence,
        evaluatedAtMs: packet.evaluatedAtMs
      });
      if (rebound?.status === "PRESENT" && rebound?.fullCostReady === true && rebound?.evidenceDigest === packet.bindingEvidenceDigest && rebound?.exitTriggerId === settlement.exitTriggerId && rebound?.exitExecutionId === settlement.exitExecutionId) {
        rebindReady = true;
        rebindCount += 1;
      }
    } catch {
    }
  }
  return Object.freeze({ packetReady, rebindReady, packetCount, rebindCount });
}
function parseJson(text, blocker, blockers2) {
  try {
    return JSON.parse(text);
  } catch {
    pushUnique(blockers2, blocker);
    return null;
  }
}
function canonicalOwnerPath(env, key, relativePath, blocker, blockers2) {
  const raw = String(env[key] ?? "").trim();
  if (raw) {
    if (!isAbsolute2(raw)) {
      pushUnique(blockers2, blocker);
      return null;
    }
    return resolve(raw);
  }
  return join2(stateRoot(env), relativePath);
}
function stateRoot(env) {
  const configured = String(env.PAPER_FORWARD_STATE_ROOT ?? "").trim();
  return resolve(configured || DEFAULT_STATE_ROOT);
}
function paperForwardRoot(env) {
  const configured = String(env.PAPER_FORWARD_ROOT ?? "").trim();
  return resolve(configured || DEFAULT_PAPER_FORWARD_ROOT);
}
function safetyBlockers(env) {
  const blockers2 = [];
  if (truthy(env.LIVE_TRADING)) blockers2.push("PAPER_CANONICAL_LIVE_TRADING_MUST_REMAIN_OFF");
  if (truthy(env.AUTO_TRADING)) blockers2.push("PAPER_CANONICAL_AUTO_TRADING_MUST_REMAIN_OFF");
  if (truthy(env.REAL_ORDER_ENABLED)) blockers2.push("PAPER_CANONICAL_REAL_ORDER_MUST_REMAIN_OFF");
  if (truthy(env.PRIVATE_TRADING_API_ALLOWED)) blockers2.push("PAPER_CANONICAL_PRIVATE_API_MUST_REMAIN_OFF");
  const authority = String(env.executionAuthority ?? env.EXECUTION_AUTHORITY ?? "NONE").trim().toUpperCase();
  if (authority !== "NONE") blockers2.push("PAPER_CANONICAL_EXECUTION_AUTHORITY_MUST_BE_NONE");
  return blockers2;
}
var defaultDependencies = Object.freeze({
  readText: (path) => readFile2(path, "utf8"),
  accessPath: (path, mode) => access(path, mode),
  validateSnapshot: (raw, nowMs) => validateImmutablePaperTradingStateSnapshot(raw, nowMs),
  validateRecurringState: (raw) => {
    const candidate = raw;
    return restoreRecurringPaperLoopState(candidate, candidate?.identity);
  },
  rebindSettlementEvidence: bindNaturalPaperTriggerBoundSettlementEvidence
});
async function probeManualPaperCanonicalRuntimeReadiness(input) {
  const env = input.env ?? process.env;
  const nowMs = input.nowMs ?? Date.now();
  const dependencies = Object.freeze({
    ...defaultDependencies,
    ...input.dependencies ?? {}
  });
  const blockers2 = [];
  const checks = [];
  const check = (name, passed, blocker) => {
    checks.push(Object.freeze({ name, passed }));
    if (!passed && blocker) pushUnique(blockers2, blocker);
  };
  const expectedMainSha2 = String(input.expectedMainSha ?? "").trim().toLowerCase();
  const deploySha = String(env.DEPLOY_SHA ?? "").trim().toLowerCase();
  check("EXPECTED_MAIN_SHA_VALID", exactSha(expectedMainSha2), "PAPER_CANONICAL_EXPECTED_MAIN_SHA_INVALID");
  check(
    "DEPLOY_SHA_EXACT_MAIN",
    exactSha(deploySha) && deploySha === expectedMainSha2,
    "PAPER_CANONICAL_DEPLOY_SHA_MISMATCH"
  );
  const bridgeEnabled = truthy(env.PAPER_CANONICAL_OWNER_BRIDGE_ENABLED);
  check(
    "BRIDGE_REMAINS_DISABLED_BEFORE_ACTIVATION",
    bridgeEnabled === false,
    "PAPER_CANONICAL_BRIDGE_ALREADY_ENABLED"
  );
  for (const blocker of safetyBlockers(env)) pushUnique(blockers2, blocker);
  const safetyBoundaryReady = safetyBlockers(env).length === 0;
  checks.push(Object.freeze({ name: "TRADING_SAFETY_BOUNDARY", passed: safetyBoundaryReady }));
  const root = stateRoot(env);
  const bindingPath = join2(root, BINDING_RELATIVE_PATH);
  const runtimeSnapshotPath = join2(root, SNAPSHOT_RELATIVE_PATH);
  let binding = null;
  let bindingMissing = false;
  try {
    binding = parseJson(
      await dependencies.readText(bindingPath),
      "PAPER_CANONICAL_PAPER_STATE_BINDING_INVALID_JSON",
      blockers2
    );
  } catch (error) {
    if (error?.code === "ENOENT") {
      bindingMissing = true;
    } else {
      pushUnique(blockers2, "PAPER_CANONICAL_PAPER_STATE_BINDING_UNREADABLE");
    }
  }
  const runtimeBindingReady = Boolean(
    binding && binding.schemaVersion === "paper-state-publisher-runtime-binding-v1" && binding.paperRuntimeSourceSha === expectedMainSha2 && binding.snapshotPath === runtimeSnapshotPath && isAbsolute2(binding.snapshotPath) && sha2562(binding.publisherAccountIdSha256) && binding.immutable === true && binding.executionAuthority === "NONE" && binding.privateApiAllowed === false && binding.liveTrading === false && binding.financialMutationAllowed === false
  );
  const fallbackSnapshotPath = String(env.PAPER_FORWARD_PAPER_STATE_SNAPSHOT_PATH ?? "").trim();
  const fallbackPublisherDigest = String(
    env.PAPER_FORWARD_PAPER_STATE_PUBLISHER_ACCOUNT_ID_SHA256 ?? ""
  ).trim();
  const fallbackReady = bindingMissing && isAbsolute2(fallbackSnapshotPath) && fallbackSnapshotPath.toLowerCase().endsWith(".json") && sha2562(fallbackPublisherDigest);
  const paperStateConfigurationMode = runtimeBindingReady ? "RUNTIME_BINDING" : fallbackReady ? "ENV_FALLBACK" : "NONE";
  const bindingReady = paperStateConfigurationMode !== "NONE";
  const snapshotPath = runtimeBindingReady ? runtimeSnapshotPath : fallbackSnapshotPath;
  const expectedPublisherDigest = runtimeBindingReady ? binding?.publisherAccountIdSha256 : fallbackPublisherDigest;
  check(
    "PAPER_STATE_CONFIGURATION",
    bindingReady,
    "PAPER_CANONICAL_PAPER_STATE_BINDING_NOT_READY"
  );
  let snapshotReady = false;
  if (bindingReady) {
    try {
      const raw = parseJson(
        await dependencies.readText(snapshotPath),
        "PAPER_CANONICAL_PAPER_STATE_SNAPSHOT_INVALID_JSON",
        blockers2
      );
      if (raw) {
        const snapshot = dependencies.validateSnapshot(raw, nowMs);
        snapshotReady = snapshot.sourceSha === expectedMainSha2 && snapshot.publisherAccountIdSha256 === expectedPublisherDigest && snapshot.executionAuthority === "NONE" && snapshot.privateApiAllowed === false && snapshot.liveTrading === false && snapshot.financialMutationAllowed === false;
      }
    } catch {
      pushUnique(blockers2, "PAPER_CANONICAL_PAPER_STATE_SNAPSHOT_UNREADABLE_OR_INVALID");
    }
  }
  check(
    "PAPER_STATE_SNAPSHOT",
    snapshotReady,
    "PAPER_CANONICAL_PAPER_STATE_SNAPSHOT_NOT_READY"
  );
  const recurringStatePath = join2(paperForwardRoot(env), RECURRING_STATE_RELATIVE_PATH);
  let recurringReady = false;
  let recurringState = null;
  try {
    const raw = parseJson(
      await dependencies.readText(recurringStatePath),
      "PAPER_CANONICAL_NATURAL_STATE_INVALID_JSON",
      blockers2
    );
    if (raw) {
      recurringState = dependencies.validateRecurringState(raw);
      recurringReady = recurringState?.identity?.researchCodeSha === expectedMainSha2;
    }
  } catch {
    pushUnique(blockers2, "PAPER_CANONICAL_NATURAL_STATE_UNREADABLE_OR_INVALID");
  }
  check(
    "NATURAL_PAPER_DURABLE_STATE",
    recurringReady,
    "PAPER_CANONICAL_NATURAL_STATE_NOT_READY"
  );
  const durablePositions = recurringReady ? [
    ...Array.isArray(recurringState?.positions) ? recurringState.positions : [],
    ...Array.isArray(recurringState?.settlements) ? recurringState.settlements.map((settlement) => settlement?.canonicalOwnerEvidence?.position).filter((position) => record2(position)) : []
  ] : [];
  const fullCostReadyPositions = durablePositions.filter((position) => fullCostPositionReady(position, expectedMainSha2)).length;
  const fullCostComponentsReady = fullCostReadyPositions > 0;
  check(
    "FULL_COST_EIGHT_COMPONENT_DURABLE_READBACK",
    fullCostComponentsReady,
    "PAPER_CANONICAL_FULL_COST_EIGHT_COMPONENTS_NOT_READY"
  );
  const settlementReadiness = recurringReady ? durableSettlementReadiness(
    recurringState,
    expectedMainSha2,
    dependencies.rebindSettlementEvidence
  ) : Object.freeze({
    packetReady: false,
    rebindReady: false,
    packetCount: 0,
    rebindCount: 0
  });
  check(
    "SETTLEMENT_DURABLE_OWNER_PACKET",
    settlementReadiness.packetReady,
    "PAPER_CANONICAL_SETTLEMENT_DURABLE_PACKET_NOT_READY"
  );
  check(
    "CLOSE_POSITION_CANONICAL_REBIND",
    settlementReadiness.rebindReady,
    "PAPER_CANONICAL_CLOSE_POSITION_REBIND_NOT_READY"
  );
  const artifactRoot = canonicalOwnerPath(
    env,
    "PAPER_CANONICAL_FORWARD_OBSERVER_ARTIFACT_ROOT",
    DEFAULT_FORWARD_OBSERVER_ARTIFACT_RELATIVE_PATH,
    "PAPER_CANONICAL_FORWARD_OBSERVER_ARTIFACT_ROOT_UNCONFIGURED",
    blockers2
  );
  let artifactsReady = artifactRoot !== null;
  if (artifactRoot) {
    for (const filename of ARTIFACT_FILES) {
      const label = filename === "state.json" ? "STATE" : filename === "summary.json" ? "SUMMARY" : "MANIFEST";
      try {
        const text = await dependencies.readText(join2(artifactRoot, filename));
        if (parseJson(
          text,
          `PAPER_CANONICAL_FORWARD_OBSERVER_${label}_INVALID_JSON`,
          blockers2
        ) == null) {
          artifactsReady = false;
        }
      } catch (error) {
        artifactsReady = false;
        const missing = error?.code === "ENOENT";
        pushUnique(
          blockers2,
          `PAPER_CANONICAL_FORWARD_OBSERVER_${label}_${missing ? "MISSING" : "UNREADABLE"}`
        );
      }
    }
  }
  check(
    "FORWARD_OBSERVER_ARTIFACTS",
    artifactsReady,
    "PAPER_CANONICAL_FORWARD_OBSERVER_ARTIFACTS_NOT_READY"
  );
  const receiptRoot = canonicalOwnerPath(
    env,
    "PAPER_CANONICAL_VALIDATION_RECEIPT_ROOT",
    DEFAULT_VALIDATION_RECEIPT_RELATIVE_PATH,
    "PAPER_CANONICAL_VALIDATION_RECEIPT_ROOT_UNCONFIGURED",
    blockers2
  );
  let receiptPathReady = receiptRoot !== null;
  if (receiptRoot) {
    try {
      await dependencies.accessPath(receiptRoot, fsConstants.R_OK | fsConstants.W_OK);
    } catch {
      try {
        await dependencies.accessPath(dirname2(receiptRoot), fsConstants.R_OK | fsConstants.W_OK);
      } catch {
        receiptPathReady = false;
        pushUnique(blockers2, "PAPER_CANONICAL_VALIDATION_RECEIPT_ROOT_NOT_ACCESSIBLE");
      }
    }
  }
  let maximumAgeReady = false;
  try {
    const resolution = await resolvePaperCanonicalValidationReceiptMaximumAgeMs({
      env,
      stateRoot: root,
      readText: dependencies.readText
    });
    maximumAgeReady = Number.isSafeInteger(resolution.maximumAgeMs) && resolution.maximumAgeMs > 0;
  } catch (error) {
    const code = String(error?.code ?? "");
    if (/^PAPER_CANONICAL_VALIDATION_RECEIPT_(?:MAXIMUM_AGE|POLICY)_[A-Z0-9_]+$/u.test(code)) {
      pushUnique(blockers2, code);
    } else {
      pushUnique(blockers2, "PAPER_CANONICAL_VALIDATION_RECEIPT_POLICY_UNREADABLE");
    }
  }
  check(
    "VALIDATION_RECEIPT_ROOT",
    receiptPathReady,
    "PAPER_CANONICAL_VALIDATION_RECEIPT_PATH_NOT_READY"
  );
  check("VALIDATION_RECEIPT_FRESHNESS_POLICY", maximumAgeReady);
  const deployShaBound = exactSha(deploySha) && deploySha === expectedMainSha2;
  const readyForActivationReview2 = blockers2.length === 0;
  return Object.freeze({
    schemaVersion: MANUAL_PAPER_CANONICAL_RUNTIME_READINESS_VERSION,
    status: readyForActivationReview2 ? "READY_FOR_ACTIVATION_REVIEW" : "BLOCKED",
    readyForActivationReview: readyForActivationReview2,
    activationApplied: false,
    bridgeEnabled,
    deployShaBound,
    paperStateBindingReady: bindingReady,
    paperStateConfigurationMode,
    paperStateSnapshotReady: snapshotReady,
    naturalPaperStateReady: recurringReady,
    fullCostComponentsReady,
    settlementDurablePacketReady: settlementReadiness.packetReady,
    closePositionCanonicalRebindReady: settlementReadiness.rebindReady,
    forwardObserverArtifactsReady: artifactsReady,
    validationReceiptPathReady: receiptPathReady && maximumAgeReady,
    safetyBoundaryReady,
    evidenceCounts: Object.freeze({
      naturalPositions: recurringReady && Array.isArray(recurringState?.positions) ? recurringState.positions.length : 0,
      naturalSettlements: recurringReady && Array.isArray(recurringState?.settlements) ? recurringState.settlements.length : 0,
      fullCostReadyPositions,
      durableSettlementPackets: settlementReadiness.packetCount,
      canonicalRebinds: settlementReadiness.rebindCount
    }),
    checks: Object.freeze(checks),
    blockers: Object.freeze(blockers2),
    safety: Object.freeze({
      liveTrading: false,
      autoTrading: false,
      realOrderEnabled: false,
      privateTradingApiAllowed: false,
      executionAuthority: "NONE",
      financialMutationPerformed: false,
      environmentMutationPerformed: false
    })
  });
}

// scripts/check-paper-canonical-runtime-readiness-remote.ts
var ENV_KEYS = Object.freeze([
  "DEPLOY_SHA",
  "PAPER_CANONICAL_OWNER_BRIDGE_ENABLED",
  "PAPER_CANONICAL_FORWARD_OBSERVER_ARTIFACT_ROOT",
  "PAPER_CANONICAL_VALIDATION_RECEIPT_ROOT",
  "PAPER_CANONICAL_VALIDATION_RECEIPT_MAXIMUM_AGE_MS",
  "PAPER_FORWARD_STATE_ROOT",
  "PAPER_FORWARD_ROOT",
  "PAPER_FORWARD_PAPER_STATE_SNAPSHOT_PATH",
  "PAPER_FORWARD_PAPER_STATE_PUBLISHER_ACCOUNT_ID_SHA256",
  "APP_ENV",
  "LIVE_TRADING",
  "AUTO_TRADING",
  "REAL_ORDER_ENABLED",
  "PRIVATE_TRADING_API_ALLOWED",
  "executionAuthority",
  "EXECUTION_AUTHORITY"
]);
function argument(name) {
  const prefix = `--${name}=`;
  return process.argv.slice(2).find((value) => value.startsWith(prefix))?.slice(prefix.length).trim() ?? "";
}
function blocked2(blocker) {
  return Object.freeze({
    schemaVersion: "manual-paper-canonical-runtime-readiness-remote-v1",
    status: "BLOCKED",
    readyForActivationReview: false,
    activationApplied: false,
    runtimeProcessReady: false,
    bridgeEnabled: false,
    blockers: Object.freeze([blocker]),
    evidenceCounts: Object.freeze({
      naturalPositions: 0,
      naturalSettlements: 0,
      fullCostReadyPositions: 0,
      durableSettlementPackets: 0,
      canonicalRebinds: 0
    }),
    safety: Object.freeze({
      liveTrading: false,
      autoTrading: false,
      realOrderEnabled: false,
      privateTradingApiAllowed: false,
      executionAuthority: "NONE",
      financialMutationPerformed: false,
      environmentMutationPerformed: false
    })
  });
}
var expectedMainSha = argument("expected-main-sha").toLowerCase();
var pm2Name = argument("pm2-name") || "stock-app";
var processes;
try {
  processes = JSON.parse(execFileSync("pm2", ["jlist"], {
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"]
  }));
} catch {
  process.stdout.write(`${JSON.stringify(blocked2("PAPER_CANONICAL_PM2_READ_FAILED"), null, 2)}
`);
  process.exit(0);
}
var matches = processes.filter((item) => item?.name === pm2Name && item?.pm2_env);
if (matches.length !== 1) {
  process.stdout.write(
    `${JSON.stringify(blocked2(
      matches.length === 0 ? "PAPER_CANONICAL_PM2_PROCESS_NOT_FOUND" : "PAPER_CANONICAL_PM2_PROCESS_AMBIGUOUS"
    ), null, 2)}
`
  );
  process.exit(0);
}
var selected = matches[0];
var runtimeEnv = {};
for (const key of ENV_KEYS) {
  const value = selected.pm2_env?.[key];
  if (value !== void 0 && value !== null && typeof value !== "object") {
    runtimeEnv[key] = String(value);
  }
}
var result = await probeManualPaperCanonicalRuntimeReadiness({
  expectedMainSha,
  env: runtimeEnv
});
var online = selected.pm2_env?.status === "online";
var blockers = online ? [...result.blockers] : [...result.blockers, "PAPER_CANONICAL_PM2_PROCESS_NOT_ONLINE"];
var readyForActivationReview = result.readyForActivationReview && online;
process.stdout.write(`${JSON.stringify({
  ...result,
  schemaVersion: "manual-paper-canonical-runtime-readiness-remote-v1",
  status: readyForActivationReview ? "READY_FOR_ACTIVATION_REVIEW" : "BLOCKED",
  readyForActivationReview,
  runtimeProcessReady: online,
  blockers,
  activationApplied: false
}, null, 2)}
`);
//# sourceMappingURL=check-paper-canonical-runtime-readiness-remote.mjs.map
