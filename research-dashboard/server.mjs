import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readVideoResearchReadback } from './video-research-readback.mjs';

const MODULE_DIR = fileURLToPath(new URL('.', import.meta.url));
const DEFAULT_STATE_ROOT = '/var/lib/investment-research-production';
const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 18090;
const MAX_JSON_BYTES = 12 * 1024 * 1024;
const PROFILES = ['forward', 'fast-historical', 'long-history'];
const V3_INDEPENDENCE_SUMMARY_RELATIVE_PATH = Object.freeze([
  'forward',
  'liquidity',
  'v3-authoritative-independence-summary.json',
]);
const V3_INDEPENDENCE_SUMMARY_SCHEMA = 'public-forward-liquidity-v3-authoritative-independence-summary-v1';
const CANDIDATE_PERFORMANCE_SCHEMA = 'frozen-candidate-performance-reader-v1';
const CANDIDATE_PERFORMANCE_RELATIVE_PATH = Object.freeze([
  'forward',
  'paper',
  'status',
  'candidate-performance.json',
]);
const TEMPORAL_CRYPTO_SUMMARY_RELATIVE_PATH = Object.freeze([
  'latest',
  'temporal-crypto-futures.json',
]);
const TEMPORAL_CRYPTO_SUMMARY_SCHEMA = 'crypto-futures-temporal-public-collection-v1';
const TEMPORAL_COLLECTION_STATUSES = new Set(['complete', 'partial_failure']);
const TEMPORAL_SYMBOL_STATUSES = new Set(['success', 'failed']);
const FACTORY_RUNTIME_CONTRACT = 'research-factory-runtime-status/v1';
const FACTORY_RUNTIME_STATUSES = new Set([
  'BLOCKED_POLICY_MISSING',
  'BLOCKED_POLICY_INVALID',
  'BLOCKED_NO_READY_PROFILES',
  'BLOCKED_DEVELOPMENT_DIAGNOSTICS_MISSING',
  'BLOCKED_DEVELOPMENT_DIAGNOSTICS_INVALID',
  'BLOCKED_RUNTIME_BINDINGS',
  'READY_NON_ACTIVATING',
]);
const SHA_PATTERN = /^[0-9a-f]{40}$/u;
const DIGEST_PATTERN = /^[0-9a-f]{64}$/u;
const CANDIDATE_ID_PATTERN = /^(?:phase3-candidate:sha256:|paper-candidate-v1:)[0-9a-f]{64}$/u;
const SAFE_ID_PATTERN = /^[A-Za-z0-9._:-]{1,160}$/u;
const CANDIDATE_COUNT_KEYS = Object.freeze([
  'effectiveIndependentMarketN', 'candidateMatchedN', 'LONG_SIGNAL_N', 'SHORT_SIGNAL_N', 'NO_TRADE_N',
  'Entry_N', 'Position_N', 'PositionObservation_N', 'Settlement_N',
  'TRAIN_N', 'VALIDATION_N', 'OOS_N', 'WIN_N', 'LOSS_N', 'BREAKEVEN_N',
]);
const CANDIDATE_METRIC_KEYS = Object.freeze([
  'WIN_RATE', 'AVG_WIN', 'AVG_LOSS', 'PAYOFF_RATIO', 'GROSS_EXPECTANCY',
  'PF', 'MDD', 'MFE', 'MAE', 'TIME_TO_EXIT', 'Gross_PnL', 'Net_PnL',
]);
const CANDIDATE_IDENTITY_KEYS = Object.freeze([
  'candidateId', 'strategyId', 'strategyVersion', 'parameterHash', 'researchCodeSha',
  'market', 'provider', 'symbol', 'timeframe', 'sidePolicy', 'accountMode',
  'costPolicyVersion', 'executionPolicyVersion',
]);
const FULL_COST_KEYS = Object.freeze([
  'commission', 'tax', 'spread', 'slippage', 'funding', 'latency', 'liquidityImpact', 'partialFillImpact',
]);
const FULL_COST_STATES = new Set(['MEASURED', 'MODELED', 'UNKNOWN', 'BLOCKED_DATA']);
const FORBIDDEN_EVIDENCE_KEY = /(?:secret|token|password|credential|private.?key|api.?key)/iu;
const FORBIDDEN_PROVENANCE = /(?:^|[^a-z])(fixture|fake|example|tests?)(?:[^a-z]|$)/iu;
const ABSOLUTE_PATH = /^(?:[a-z]:[\\/]|\/)/iu;
const SPLIT_COUNT_KEYS = Object.freeze([
  'TRAIN',
  'TRAIN_BUY',
  'TRAIN_SELL',
  'VALIDATION',
  'VALIDATION_BUY',
  'VALIDATION_SELL',
  'OOS',
  'OOS_BUY',
  'OOS_SELL',
]);

const CONTENT_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
});

function finiteNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function optionalIntegerCount(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isInteger(number) && number >= 0 ? number : null;
}

function optionalBoolean(value) {
  return typeof value === 'boolean' ? value : null;
}

function candidateCount(value) {
  if (value === null || value === undefined) return null;
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;
}

function candidateMetric(value) {
  if (value === null || value === undefined) return null;
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function unknownFullCostEvidence() {
  return Object.freeze({
    fullCostReady: false,
    components: Object.freeze(Object.fromEntries(FULL_COST_KEYS.map((key) => [key, Object.freeze({
      state: 'UNKNOWN', valuePercent: null, provenance: null,
    })]))),
  });
}

function unsafeBrowserEvidence(value, key = '') {
  if (value == null) return false;
  if (FORBIDDEN_EVIDENCE_KEY.test(key)) return true;
  if (typeof value === 'string') {
    return (/path/iu.test(key) && ABSOLUTE_PATH.test(value))
      || (/(?:provenance|sourceOwner)/iu.test(key) && FORBIDDEN_PROVENANCE.test(value));
  }
  if (Array.isArray(value)) return value.some((item) => unsafeBrowserEvidence(item, key));
  if (typeof value === 'object') {
    return Object.entries(value).some(([childKey, child]) => unsafeBrowserEvidence(child, childKey));
  }
  return false;
}

function summarizeFullCostEvidence(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || value.fullCostReady !== false || !value.components || typeof value.components !== 'object') return null;
  const components = {};
  for (const key of FULL_COST_KEYS) {
    const component = value.components[key];
    if (!component || typeof component !== 'object' || Array.isArray(component)
      || !FULL_COST_STATES.has(component.state)) return null;
    const valueReady = component.state === 'MEASURED' || component.state === 'MODELED';
    const valuePercent = candidateMetric(component.valuePercent);
    const provenance = component.provenance == null ? null : String(component.provenance);
    if ((valueReady && (valuePercent == null || valuePercent < 0))
      || (!valueReady && valuePercent !== null)
      || (provenance != null && (!SAFE_ID_PATTERN.test(provenance) || FORBIDDEN_PROVENANCE.test(provenance)))) return null;
    components[key] = Object.freeze({ state: component.state, valuePercent, provenance });
  }
  return Object.freeze({ fullCostReady: false, components: Object.freeze(components) });
}

async function readJsonOptional(path) {
  try {
    const metadata = await stat(path);
    if (!metadata.isFile()) return null;
    if (metadata.size > MAX_JSON_BYTES) throw new Error(`state file exceeds ${MAX_JSON_BYTES} bytes`);
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw new Error(`unable to read research state ${path}: ${String(error?.message ?? error).slice(0, 240)}`);
  }
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonicalize(value[key])]));
}

function sha256Canonical(value) {
  return createHash('sha256').update(JSON.stringify(canonicalize(value))).digest('hex');
}

function emptyV3Independence(status, present) {
  return Object.freeze({
    present,
    status,
    schemaVersion: null,
    producerSha: null,
    upstreamIngestRunId: null,
    upstreamIngestArtifactId: null,
    upstreamIngestArtifactDigest: null,
    sourceInventoryDigest: null,
    targetSlotIndex: null,
    genuineScheduledSlotN: null,
    rawAcceptedN: null,
    effectiveIndependentN: null,
    independentBuyN: null,
    independentSellN: null,
    independenceAuditDigest: null,
    independentSplitSourceDigest: null,
    v3IndependentSplitIndexDigest: null,
    frozenSplitCounts: Object.freeze(Object.fromEntries(SPLIT_COUNT_KEYS.map((key) => [key, null]))),
    oosOutcomeCredit: null,
    calibrationArtifactProduced: null,
    liquidityImpactStatus: null,
    fullCostReady: null,
    evidenceComplete: null,
    executionAuthority: null,
    reportDigest: null,
  });
}

function summarizeV3Independence(value, readFailed = false) {
  if (readFailed) return emptyV3Independence('INVALID', true);
  if (!value) return emptyV3Independence('MISSING', false);
  if (typeof value !== 'object' || Array.isArray(value)) return emptyV3Independence('INVALID', true);
  const body = { ...value };
  delete body.reportDigest;
  const splitCounts = value.frozenSplitCounts;
  const counts = Object.fromEntries(SPLIT_COUNT_KEYS.map((key) => [key, optionalIntegerCount(splitCounts?.[key])]));
  const requiredCountsPresent = Object.values(counts).every((item) => item !== null);
  const targetSlotIndex = optionalIntegerCount(value.targetSlotIndex);
  const genuineScheduledSlotN = optionalIntegerCount(value.genuineScheduledSlotN);
  const rawAcceptedN = optionalIntegerCount(value.rawAcceptedN);
  const effectiveIndependentN = optionalIntegerCount(value.effectiveIndependentN);
  const independentBuyN = optionalIntegerCount(value.independentBuyN);
  const independentSellN = optionalIntegerCount(value.independentSellN);
  const oosOutcomeCredit = optionalIntegerCount(value.oosOutcomeCredit);
  const evidenceComplete = optionalIntegerCount(value.evidenceComplete);
  const shapeValid = value.schemaVersion === V3_INDEPENDENCE_SUMMARY_SCHEMA
    && SHA_PATTERN.test(String(value.producerSha ?? ''))
    && /^[0-9]{6,20}$/u.test(String(value.upstreamIngestRunId ?? ''))
    && /^[0-9]{6,20}$/u.test(String(value.upstreamIngestArtifactId ?? ''))
    && DIGEST_PATTERN.test(String(value.upstreamIngestArtifactDigest ?? ''))
    && DIGEST_PATTERN.test(String(value.sourceInventoryDigest ?? ''))
    && DIGEST_PATTERN.test(String(value.independenceAuditDigest ?? ''))
    && DIGEST_PATTERN.test(String(value.independentSplitSourceDigest ?? ''))
    && DIGEST_PATTERN.test(String(value.v3IndependentSplitIndexDigest ?? ''))
    && DIGEST_PATTERN.test(String(value.reportDigest ?? ''))
    && targetSlotIndex !== null
    && genuineScheduledSlotN !== null
    && rawAcceptedN !== null
    && effectiveIndependentN !== null
    && independentBuyN !== null
    && independentSellN !== null
    && requiredCountsPresent
    && oosOutcomeCredit === 0
    && value.calibrationArtifactProduced === false
    && value.liquidityImpactStatus === 'BLOCKED_DATA'
    && value.fullCostReady === false
    && evidenceComplete === 0
    && value.executionAuthority === 'NONE'
    && value.frozenV3SplitIndexPresent === true
    && value.v2SplitReceiptPresent === false
    && rawAcceptedN >= effectiveIndependentN
    && genuineScheduledSlotN >= effectiveIndependentN
    && effectiveIndependentN === independentBuyN + independentSellN
    && counts.TRAIN === counts.TRAIN_BUY + counts.TRAIN_SELL
    && counts.VALIDATION === counts.VALIDATION_BUY + counts.VALIDATION_SELL
    && counts.OOS === counts.OOS_BUY + counts.OOS_SELL
    && effectiveIndependentN === counts.TRAIN + counts.VALIDATION + counts.OOS
    && independentBuyN === counts.TRAIN_BUY + counts.VALIDATION_BUY + counts.OOS_BUY
    && independentSellN === counts.TRAIN_SELL + counts.VALIDATION_SELL + counts.OOS_SELL
    && sha256Canonical(body) === value.reportDigest;
  if (!shapeValid) return emptyV3Independence('INVALID', true);
  return Object.freeze({
    present: true,
    status: 'PRESENT',
    schemaVersion: value.schemaVersion,
    producerSha: value.producerSha,
    upstreamIngestRunId: value.upstreamIngestRunId,
    upstreamIngestArtifactId: value.upstreamIngestArtifactId,
    upstreamIngestArtifactDigest: value.upstreamIngestArtifactDigest,
    sourceInventoryDigest: value.sourceInventoryDigest,
    targetSlotIndex,
    genuineScheduledSlotN,
    rawAcceptedN,
    effectiveIndependentN,
    independentBuyN,
    independentSellN,
    independenceAuditDigest: value.independenceAuditDigest,
    independentSplitSourceDigest: value.independentSplitSourceDigest,
    v3IndependentSplitIndexDigest: value.v3IndependentSplitIndexDigest,
    frozenSplitCounts: Object.freeze(counts),
    oosOutcomeCredit,
    calibrationArtifactProduced: false,
    liquidityImpactStatus: 'BLOCKED_DATA',
    fullCostReady: false,
    evidenceComplete: 0,
    executionAuthority: 'NONE',
    reportDigest: value.reportDigest,
  });
}

async function readV3IndependenceSummary(root) {
  const path = join(root, ...V3_INDEPENDENCE_SUMMARY_RELATIVE_PATH);
  try {
    return summarizeV3Independence(await readJsonOptional(path));
  } catch {
    return summarizeV3Independence(null, true);
  }
}

function emptyCandidatePerformance(status, present, reason = null) {
  return Object.freeze({
    present,
    status,
    schemaVersion: null,
    FIRST_ZERO: reason,
    reason,
    candidateId: null,
    strategyId: null,
    freezeTimestamp: null,
    identity14Verified: false,
    fullCostEvidence: unknownFullCostEvidence(),
    ...Object.fromEntries(CANDIDATE_COUNT_KEYS.map((key) => [key, null])),
    ...Object.fromEntries(CANDIDATE_METRIC_KEYS.map((key) => [key, null])),
    FULL_COST_READY: false,
    NET_ALPHA_PROVEN: false,
    PROFITABILITY_PROVEN: false,
    TRAIN_DIAGNOSTIC_ONLY: true,
    VALIDATION_COMPLETE: false,
    OOS_COMPLETE: false,
    executionAuthority: 'NONE',
  });
}

function safeCandidatePromotionIdentity(value) {
  const identity = value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  if (!identity) return null;
  const required = [
    'candidateId',
    'strategyId',
    'strategyVersion',
    'parameterHash',
    'researchCodeSha',
    'market',
    'timeframe',
    'sidePolicy',
    'accountMode',
    'costPolicyVersion',
    'executionPolicyVersion',
  ];
  if (!required.every((key) => typeof identity[key] === 'string' && identity[key].length > 0)) return null;
  if (!CANDIDATE_ID_PATTERN.test(identity.candidateId)
    || !SAFE_ID_PATTERN.test(identity.strategyId)
    || !SAFE_ID_PATTERN.test(identity.strategyVersion)
    || !DIGEST_PATTERN.test(identity.parameterHash)
    || !SHA_PATTERN.test(identity.researchCodeSha)
    || !SAFE_ID_PATTERN.test(identity.market)
    || !SAFE_ID_PATTERN.test(identity.timeframe)
    || !SAFE_ID_PATTERN.test(identity.sidePolicy)
    || identity.accountMode !== 'PAPER'
    || !SAFE_ID_PATTERN.test(identity.costPolicyVersion)
    || !SAFE_ID_PATTERN.test(identity.executionPolicyVersion)) {
    return null;
  }
  return Object.freeze({
    candidateId: identity.candidateId,
    strategyId: identity.strategyId,
    strategyVersion: identity.strategyVersion,
    parameterHash: String(identity.parameterHash).toLowerCase(),
    researchCodeSha: String(identity.researchCodeSha).toLowerCase(),
    market: identity.market,
    timeframe: identity.timeframe,
    sidePolicy: identity.sidePolicy,
    accountMode: 'PAPER',
    costPolicyVersion: identity.costPolicyVersion,
    executionPolicyVersion: identity.executionPolicyVersion,
  });
}

function summarizeCandidatePerformance(value, readFailed = false) {
  if (readFailed) return emptyCandidatePerformance('INVALID', true, 'CANDIDATE_PERFORMANCE_READ_FAILED');
  if (!value) return emptyCandidatePerformance('MISSING', false, 'CANDIDATE_PERFORMANCE_EVIDENCE_MISSING');
  if (typeof value !== 'object' || Array.isArray(value) || value.schemaVersion !== CANDIDATE_PERFORMANCE_SCHEMA) {
    return emptyCandidatePerformance('INVALID', true, 'CANDIDATE_PERFORMANCE_EVIDENCE_INVALID');
  }
  if (unsafeBrowserEvidence(value)) {
    return emptyCandidatePerformance('INVALID', true, 'CANDIDATE_PERFORMANCE_EVIDENCE_INVALID');
  }
  const status = value.status;
  const reason = typeof value.reason === 'string' && SAFE_ID_PATTERN.test(value.reason) ? value.reason : null;
  const counts = Object.fromEntries(CANDIDATE_COUNT_KEYS.map((key) => [key, candidateCount(value[key])]));
  const metrics = Object.fromEntries(CANDIDATE_METRIC_KEYS.map((key) => [key, candidateMetric(value[key])]));
  const safetyValid = value.FULL_COST_READY === false
    && value.NET_ALPHA_PROVEN === false
    && value.PROFITABILITY_PROVEN === false
    && value.TRAIN_DIAGNOSTIC_ONLY === true
    && value.VALIDATION_COMPLETE === false
    && value.OOS_COMPLETE === false
    && value.sampleCredit === 0
    && value.executionRealismCredit === 0
    && value.profitabilityCredit === 0
    && value.backfillCredit === 0
    && value.replayCredit === 0
    && value.syntheticCredit === 0
    && value.manualEconomicCredit === 0
    && value.executionAuthority === 'NONE'
    && value.LIVE_TRADING === false
    && value.AUTO_TRADING === false
    && value.REAL_ORDER_ENABLED === false
    && value.PRIVATE_TRADING_API_ALLOWED === false
    && value.realOrderCount === 0
    && value.cancelCount === 0
    && value.amendCount === 0
    && value.transferCount === 0
    && value.withdrawalCount === 0
    && value.Net_PnL == null;
  const fullCostEvidence = summarizeFullCostEvidence(value.fullCostEvidence);
  if (!safetyValid || !reason
    || !fullCostEvidence
    || Object.values(counts).some((item) => item === undefined)
    || Object.values(metrics).some((item) => item === undefined)) {
    return emptyCandidatePerformance('INVALID', true, 'CANDIDATE_PERFORMANCE_EVIDENCE_INVALID');
  }
  if (status === 'BLOCKED') {
    const unavailable = [value.candidateId, value.strategyId, value.freezeTimestamp,
      ...Object.values(counts), ...Object.values(metrics)].every((item) => item == null);
    return unavailable
      ? emptyCandidatePerformance('BLOCKED', true, reason)
      : emptyCandidatePerformance('INVALID', true, 'CANDIDATE_PERFORMANCE_BLOCKED_PARTIAL_EVIDENCE');
  }
  const freezeMs = Date.parse(String(value.freezeTimestamp ?? ''));
  const identity = value.identity;
  const provenanceValid = value.provenance?.evidenceClass === 'PRODUCTION_AUTHORITATIVE'
    && typeof value.provenance?.sourceOwner === 'string'
    && value.provenance.sourceOwner.length > 0
    && value.provenance.fixture === false
    && value.provenance.synthetic === false
    && value.provenance.replay === false
    && value.provenance.backfill === false
    && value.provenance.manual === false;
  const identityValidFields = identity && typeof identity === 'object' && !Array.isArray(identity)
    && CANDIDATE_IDENTITY_KEYS.every((key) => typeof identity[key] === 'string' && identity[key].length > 0)
    && identity.candidateId === value.candidateId
    && identity.strategyId === value.strategyId
    && identity.accountMode === 'PAPER'
    && SHA_PATTERN.test(identity.researchCodeSha)
    && DIGEST_PATTERN.test(identity.parameterHash)
    && identity.parameterHash === identity.parameterDigest;
  const identityValid = status === 'PRESENT'
    && CANDIDATE_ID_PATTERN.test(String(value.candidateId ?? ''))
    && SAFE_ID_PATTERN.test(String(value.strategyId ?? ''))
    && Number.isSafeInteger(freezeMs)
    && new Date(freezeMs).toISOString() === value.freezeTimestamp
    && value.identity14Verified === true
    && identityValidFields
    && provenanceValid;
  const promotionIdentity = safeCandidatePromotionIdentity(identity);
  const matchedCounts = [counts.LONG_SIGNAL_N, counts.SHORT_SIGNAL_N, counts.NO_TRADE_N];
  const splitCounts = [counts.TRAIN_N, counts.VALIDATION_N, counts.OOS_N];
  const matchValid = counts.candidateMatchedN == null
    ? [...matchedCounts, ...splitCounts].every((item) => item == null)
    : matchedCounts.every((item) => item != null)
      && splitCounts.every((item) => item != null)
      && matchedCounts.reduce((sum, item) => sum + item, 0) === counts.candidateMatchedN
      && splitCounts.reduce((sum, item) => sum + item, 0) === counts.candidateMatchedN;
  const settlementCounts = [counts.WIN_N, counts.LOSS_N, counts.BREAKEVEN_N];
  const settlementValid = counts.Settlement_N == null
    ? settlementCounts.every((item) => item == null) && metrics.Gross_PnL == null
    : settlementCounts.every((item) => item != null)
      && settlementCounts.reduce((sum, item) => sum + item, 0) === counts.Settlement_N
      && metrics.Gross_PnL != null;
  const lifecycleValid = (counts.Entry_N == null || counts.Position_N == null || counts.Position_N <= counts.Entry_N)
    && (counts.Position_N == null || counts.Settlement_N == null || counts.Settlement_N <= counts.Position_N);
  if (!identityValid || !matchValid || !settlementValid || !lifecycleValid) {
    return emptyCandidatePerformance('INVALID', true, 'CANDIDATE_PERFORMANCE_EVIDENCE_INVALID');
  }
  return Object.freeze({
    present: true,
    status: 'PRESENT',
    schemaVersion: CANDIDATE_PERFORMANCE_SCHEMA,
    FIRST_ZERO: reason,
    reason,
    candidateId: value.candidateId,
    strategyId: value.strategyId,
    freezeTimestamp: value.freezeTimestamp,
    identity14Verified: true,
    promotionIdentity,
    fullCostEvidence,
    ...counts,
    ...metrics,
    FULL_COST_READY: false,
    NET_ALPHA_PROVEN: false,
    PROFITABILITY_PROVEN: false,
    TRAIN_DIAGNOSTIC_ONLY: true,
    VALIDATION_COMPLETE: false,
    OOS_COMPLETE: false,
    executionAuthority: 'NONE',
  });
}

async function readCandidatePerformance(root) {
  const path = join(root, ...CANDIDATE_PERFORMANCE_RELATIVE_PATH);
  try {
    return summarizeCandidatePerformance(await readJsonOptional(path));
  } catch {
    return summarizeCandidatePerformance(null, true);
  }
}

function summarizeTask(row = {}) {
  return Object.freeze({
    id: String(row.id ?? 'unknown'),
    status: String(row.status ?? 'unknown'),
    durationMs: finiteNumber(row.durationMs),
    startedAt: finiteNumber(row.startedAt),
    endedAt: finiteNumber(row.endedAt),
    timedOut: row.timedOut === true,
  });
}

function summarizeCycle(profile, value) {
  if (!value || typeof value !== 'object') {
    return Object.freeze({
      profile,
      present: false,
      status: 'not_started',
      concurrency: null,
      taskCount: null,
      successCount: null,
      blockedDataCount: null,
      failedCount: null,
      tasks: [],
    });
  }
  const hasTaskEvidence = Array.isArray(value.results);
  const tasks = hasTaskEvidence ? value.results.map(summarizeTask) : [];
  return Object.freeze({
    profile,
    present: true,
    status: String(value.status ?? 'unknown'),
    cycleId: typeof value.cycleId === 'string' ? value.cycleId : null,
    researchSha: typeof value.researchSha === 'string' ? value.researchSha : null,
    generatedAt: finiteNumber(value.generatedAt),
    concurrency: optionalIntegerCount(value.concurrency),
    taskCount: optionalIntegerCount(value.taskCount) ?? (hasTaskEvidence ? tasks.length : null),
    successCount: optionalIntegerCount(value.successCount) ?? (hasTaskEvidence ? tasks.filter((task) => task.status === 'success').length : null),
    blockedDataCount: optionalIntegerCount(value.blockedDataCount) ?? (hasTaskEvidence ? tasks.filter((task) => task.status === 'blocked_data').length : null),
    failedCount: optionalIntegerCount(value.failedCount) ?? (hasTaskEvidence ? tasks.filter((task) => task.status === 'failed').length : null),
    tasks,
  });
}

function summarizePaperRuntime(value) {
  if (!value || typeof value !== 'object') {
    return Object.freeze({
      present: false,
      status: 'not_started',
      scheduleActive: null,
      allProvidersReady: null,
      publicForwardEvidenceAccumulating: null,
      paperTradeOutcomeAccumulating: null,
      privateRequestCount: null,
      financialMutationCount: null,
      orderCount: null,
      liveTrading: null,
      orderAuthority: null,
      safetyEvidenceComplete: true,
      lanes: [],
    });
  }
  const lanes = Array.isArray(value.lanes)
    ? value.lanes.map((lane) => ({
        market: String(lane?.market ?? lane?.lane ?? lane?.provider ?? 'unknown'),
        status: String(lane?.status ?? 'unknown'),
      }))
    : [];
  const privateRequestCount = optionalIntegerCount(value.privateRequestCount);
  const financialMutationCount = optionalIntegerCount(value.financialMutationCount);
  const orderCount = optionalIntegerCount(value.orderCount);
  const liveTrading = optionalBoolean(value.liveTrading);
  const orderAuthority = optionalBoolean(value.orderAuthority);
  const safetyEvidenceComplete = [
    privateRequestCount,
    financialMutationCount,
    orderCount,
    liveTrading,
    orderAuthority,
  ].every((item) => item !== null);
  return Object.freeze({
    present: true,
    status: String(value.status ?? 'unknown'),
    cycleId: typeof value.cycleId === 'string' ? value.cycleId : null,
    scheduleActive: optionalBoolean(value.scheduleActive),
    allProvidersReady: optionalBoolean(value.allProvidersReady),
    publicForwardEvidenceAccumulating: optionalBoolean(value.publicForwardEvidenceAccumulating),
    paperTradeOutcomeAccumulating: optionalBoolean(value.paperTradeOutcomeAccumulating),
    privateRequestCount,
    financialMutationCount,
    orderCount,
    liveTrading,
    orderAuthority,
    safetyEvidenceComplete,
    lanes,
  });
}

function summarizePaperLedger(value) {
  if (!value || typeof value !== 'object') {
    return Object.freeze({
      present: false,
      cycleCount: null,
      sampleCount: null,
      positionCount: null,
      settlementCount: null,
    });
  }
  return Object.freeze({
    present: true,
    cycleCount: Array.isArray(value.cycles) ? value.cycles.length : null,
    sampleCount: Array.isArray(value.samples) ? value.samples.length : null,
    positionCount: Array.isArray(value.positions) ? value.positions.length : null,
    settlementCount: Array.isArray(value.settlements) ? value.settlements.length : null,
  });
}

function summarizeShadowGroups(value) {
  if (!value || typeof value !== 'object') return [];
  const source = value.groups && typeof value.groups === 'object' && !Array.isArray(value.groups)
    ? value.groups
    : value;
  const groups = [];
  for (const [name, row] of Object.entries(source)) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    const candidate = row.candidate && typeof row.candidate === 'object' && !Array.isArray(row.candidate)
      ? row.candidate
      : row;
    const total = finiteNumber(row.total ?? row.totalCount ?? row.records ?? row.sampleSize);
    const settled = finiteNumber(row.settled ?? row.settledCount);
    const pending = finiteNumber(row.pending ?? row.pendingCount);
    const collapsed = candidate.predictionHealth?.collapsed ?? row.predictionHealth?.collapsed ?? row.collapsed;
    const macroF1 = finiteNumber(candidate.macroF1 ?? candidate.metrics?.macroF1);
    const balancedAccuracy = finiteNumber(candidate.balancedAccuracy ?? candidate.metrics?.balancedAccuracy);
    const bullRecall = finiteNumber(candidate.perClass?.bullish?.recall);
    const bearRecall = finiteNumber(candidate.perClass?.bearish?.recall);
    const neutralRecall = finiteNumber(candidate.perClass?.neutral?.recall);
    if ([total, settled, pending, macroF1, balancedAccuracy, bullRecall, bearRecall, neutralRecall].every((item) => item === null) && collapsed === undefined) continue;
    groups.push({
      name,
      total,
      settled,
      pending,
      collapsed: typeof collapsed === 'boolean' ? collapsed : null,
      macroF1,
      balancedAccuracy,
      bullRecall,
      bearRecall,
      neutralRecall,
    });
  }
  return groups;
}

function countShadowRecords(value) {
  const seen = new Set();
  let foundRecords = false;
  let total = 0;
  let settled = 0;
  let pending = 0;
  const visit = (node) => {
    if (!node || typeof node !== 'object' || seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const child of node) visit(child);
      return;
    }
    if (Array.isArray(node.records)) {
      foundRecords = true;
      total += node.records.length;
      for (const record of node.records) {
        if (record?.status === 'settled') settled += 1;
        if (record?.status === 'pending') pending += 1;
      }
    }
    for (const [key, child] of Object.entries(node)) {
      if (key === 'records') continue;
      visit(child);
    }
  };
  visit(value);
  return Object.freeze({
    present: Boolean(value),
    totalRecords: foundRecords ? total : null,
    settledRecords: foundRecords ? settled : null,
    pendingRecords: foundRecords ? pending : null,
  });
}

function canonicalShadowHandoffs(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  const groups = value.groups && typeof value.groups === 'object' && !Array.isArray(value.groups)
    ? value.groups
    : {};
  return Object.entries(groups).sort(([left], [right]) => left.localeCompare(right)).flatMap(([group, row]) => {
    const handoff = row?.canonicalEvidence?.handoff?.strategyHealthHandoff;
    if (!handoff || typeof handoff !== 'object' || Array.isArray(handoff)) return [];
    return [{ group, handoff }];
  });
}

/**
 * 런타임 liveness 판정(Python dashboard 와 동일 규칙).
 * - 기록 없음 → UNKNOWN (lastSuccessAt null, 0 으로 위장하지 않는다)
 * - 미래 시각(시계 오차 5분 초과) → INVALID
 * - stale 기준: 2사이클 + 15분
 */
export const RUNTIME_CYCLE_CADENCE_MS = 60 * 60 * 1000;
export const RUNTIME_STALE_AFTER_MS = 2 * RUNTIME_CYCLE_CADENCE_MS + 15 * 60 * 1000;
export const RUNTIME_CLOCK_SKEW_MS = 5 * 60 * 1000;

export function summarizeRuntimeLiveness(lastSuccessAt, nowMs = Date.now()) {
  if (!Number.isSafeInteger(nowMs) || nowMs <= 0) throw new Error('runtime liveness nowMs must be a positive integer');
  if (lastSuccessAt === null || lastSuccessAt === undefined) {
    return Object.freeze({
      status: 'UNKNOWN', lastSuccessAt: null, expectedNextAt: null,
      ageMs: null, missedCycles: null, stale: false, cadenceMs: RUNTIME_CYCLE_CADENCE_MS,
    });
  }
  const value = finiteNumber(lastSuccessAt);
  if (value === null || !(value > 0)) {
    return Object.freeze({
      status: 'INVALID', lastSuccessAt: null, expectedNextAt: null,
      ageMs: null, missedCycles: null, stale: true, cadenceMs: RUNTIME_CYCLE_CADENCE_MS,
    });
  }
  const last = Math.trunc(value);
  const expectedNextAt = last + RUNTIME_CYCLE_CADENCE_MS;
  if (last > nowMs + RUNTIME_CLOCK_SKEW_MS) {
    return Object.freeze({
      status: 'INVALID', lastSuccessAt: last, expectedNextAt,
      ageMs: 0, missedCycles: null, stale: true, cadenceMs: RUNTIME_CYCLE_CADENCE_MS,
    });
  }
  const ageMs = Math.max(0, nowMs - last);
  const missedCycles = nowMs <= expectedNextAt
    ? 0
    : Math.floor((nowMs - expectedNextAt) / RUNTIME_CYCLE_CADENCE_MS) + 1;
  const stale = ageMs > RUNTIME_STALE_AFTER_MS;
  return Object.freeze({
    status: stale ? 'STALE' : 'LIVE',
    lastSuccessAt: last,
    expectedNextAt,
    ageMs,
    missedCycles,
    stale,
    cadenceMs: RUNTIME_CYCLE_CADENCE_MS,
  });
}

/** 마지막 "성공" 사이클 시각(실패 0건 + present). 없으면 null. */
function lastSuccessfulCycleAt(cycles) {
  const stamps = cycles
    .filter((cycle) => cycle.present === true && cycle.failedCount === 0)
    .map((cycle) => finiteNumber(cycle.generatedAt) ?? 0)
    .filter((stamp) => stamp > 0);
  return stamps.length > 0 ? Math.max(...stamps) : null;
}

function newestTimestamp(cycles) {
  return cycles.reduce((max, cycle) => Math.max(max, finiteNumber(cycle.generatedAt) ?? 0), 0) || null;
}

function sumKnownCycleCounts(cycles, key) {
  const presentCycles = cycles.filter((cycle) => cycle.present);
  if (presentCycles.some((cycle) => cycle[key] === null)) return null;
  return presentCycles.reduce((sum, cycle) => sum + (cycle[key] ?? 0), 0);
}

function emptyTemporalCryptoSummary(status = 'MISSING', present = false) {
  return Object.freeze({
    present,
    status,
    generatedAt: null,
    researchSha: null,
    failedCount: null,
    observationCount: null,
    ledgerDigest: null,
    results: Object.freeze([]),
  });
}

function summarizeTemporalCryptoSummary(value) {
  if (value == null) return emptyTemporalCryptoSummary();
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || value.schemaVersion !== TEMPORAL_CRYPTO_SUMMARY_SCHEMA
    || !TEMPORAL_COLLECTION_STATUSES.has(value.status)
    || !Number.isSafeInteger(value.generatedAt) || value.generatedAt <= 0
    || !SHA_PATTERN.test(String(value.researchSha ?? ''))
    || !Number.isInteger(value.failedCount) || value.failedCount < 0
    || !Number.isInteger(value.observationCount) || value.observationCount < 0
    || !DIGEST_PATTERN.test(String(value.ledgerDigest ?? ''))
    || !Array.isArray(value.results)
    || value.results.length > 50
    || value.safety?.publicDataOnly !== true
    || value.safety?.privateApi !== false
    || value.safety?.liveTrading !== false
    || value.safety?.realOrders !== false
    || value.safety?.historicalCurrentValueBackfill !== false
    || value.safety?.executionAuthority !== 'NONE') {
    return emptyTemporalCryptoSummary('INVALID', true);
  }
  const results = [];
  for (const raw of value.results) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)
      || typeof raw.symbol !== 'string' || !/^[A-Z0-9]{3,30}$/u.test(raw.symbol)
      || !TEMPORAL_SYMBOL_STATUSES.has(raw.status)
      || !Number.isInteger(raw.observedCount) || raw.observedCount < 0
      || !Number.isInteger(raw.appendedCount) || raw.appendedCount < 0
      || raw.appendedCount > raw.observedCount) {
      return emptyTemporalCryptoSummary('INVALID', true);
    }
    results.push(Object.freeze({
      symbol: raw.symbol,
      status: raw.status,
      observedCount: raw.observedCount,
      appendedCount: raw.appendedCount,
    }));
  }
  const observedFailures = results.filter((row) => row.status === 'failed').length;
  if (observedFailures !== value.failedCount) return emptyTemporalCryptoSummary('INVALID', true);
  return Object.freeze({
    present: true,
    status: value.status,
    generatedAt: value.generatedAt,
    researchSha: String(value.researchSha).toLowerCase(),
    failedCount: value.failedCount,
    observationCount: value.observationCount,
    ledgerDigest: String(value.ledgerDigest).toLowerCase(),
    results: Object.freeze(results),
  });
}

function emptyFactoryRuntimeSummary(status = 'MISSING', present = false) {
  return Object.freeze({
    present,
    status,
    generatedAt: null,
    researchSha: null,
    firstZero: null,
    policyPresent: null,
    policyValid: null,
    policyDigest: null,
    readyMarketCount: null,
    blockedMarketCount: null,
    readyProfileCount: null,
    blockedProfileCount: null,
    runtimeStatus: null,
    nextFirstZero: null,
    controlPlaneDigest: null,
  });
}

function summarizeFactoryRuntimeStatus(value) {
  if (value == null) return emptyFactoryRuntimeSummary();
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || value.contract !== FACTORY_RUNTIME_CONTRACT
    || !FACTORY_RUNTIME_STATUSES.has(value.status)
    || typeof value.generatedAt !== 'string'
    || !Number.isFinite(Date.parse(value.generatedAt))
    || !SHA_PATTERN.test(String(value.researchSha ?? ''))
    || typeof value.firstZero !== 'string' || !SAFE_ID_PATTERN.test(value.firstZero)
    || !value.policy || typeof value.policy !== 'object' || Array.isArray(value.policy)
    || typeof value.policy.present !== 'boolean' || typeof value.policy.valid !== 'boolean'
    || !value.dataFactory || typeof value.dataFactory !== 'object' || Array.isArray(value.dataFactory)
    || !value.canonicalAdaptive || typeof value.canonicalAdaptive !== 'object' || Array.isArray(value.canonicalAdaptive)
    || !value.safety || typeof value.safety !== 'object' || Array.isArray(value.safety)
    || value.safety.runtimeExecutionAttempted !== false
    || value.safety.runtimeActivationAllowed !== false
    || value.safety.scheduleMutationAllowed !== false
    || value.safety.deploymentAllowed !== false
    || value.safety.databaseMutationAllowed !== false
    || value.safety.secretMutationAllowed !== false
    || value.safety.liveTrading !== false
    || value.safety.autoTrading !== false
    || value.safety.privateTradingApi !== false
    || value.safety.realOrder !== false
    || value.safety.profitabilityClaim !== false
    || value.safety.executionAuthority !== 'NONE') {
    return emptyFactoryRuntimeSummary('INVALID', true);
  }

  const nullableCount = (raw) => raw == null ? null : Number.isInteger(raw) && raw >= 0 ? raw : undefined;
  const readyMarketCount = nullableCount(value.dataFactory.readyMarketCount);
  const blockedMarketCount = nullableCount(value.dataFactory.blockedMarketCount);
  const readyProfileCount = nullableCount(value.canonicalAdaptive.readyProfileCount);
  const blockedProfileCount = nullableCount(value.canonicalAdaptive.blockedProfileCount);
  if ([readyMarketCount, blockedMarketCount, readyProfileCount, blockedProfileCount].some((item) => item === undefined)) {
    return emptyFactoryRuntimeSummary('INVALID', true);
  }

  const policyDigest = value.policy.policyDigest == null ? null : String(value.policy.policyDigest).toLowerCase();
  const controlPlaneDigest = value.controlPlaneDigest == null ? null : String(value.controlPlaneDigest).toLowerCase();
  if ((policyDigest != null && !DIGEST_PATTERN.test(policyDigest))
    || (controlPlaneDigest != null && !DIGEST_PATTERN.test(controlPlaneDigest))) {
    return emptyFactoryRuntimeSummary('INVALID', true);
  }
  if (!value.policy.present && (value.policy.valid || policyDigest != null)) {
    return emptyFactoryRuntimeSummary('INVALID', true);
  }

  const runtimeStatus = value.canonicalAdaptive.runtimeStatus == null ? null : String(value.canonicalAdaptive.runtimeStatus);
  const nextFirstZero = value.canonicalAdaptive.nextFirstZero == null ? null : String(value.canonicalAdaptive.nextFirstZero);
  if ((runtimeStatus != null && !SAFE_ID_PATTERN.test(runtimeStatus))
    || (nextFirstZero != null && !SAFE_ID_PATTERN.test(nextFirstZero))) {
    return emptyFactoryRuntimeSummary('INVALID', true);
  }

  return Object.freeze({
    present: true,
    status: value.status,
    generatedAt: Date.parse(value.generatedAt),
    researchSha: String(value.researchSha).toLowerCase(),
    firstZero: value.firstZero,
    policyPresent: value.policy.present,
    policyValid: value.policy.valid,
    policyDigest,
    readyMarketCount,
    blockedMarketCount,
    readyProfileCount,
    blockedProfileCount,
    runtimeStatus,
    nextFirstZero,
    controlPlaneDigest,
  });
}

async function readFactoryRuntimeSummary(root) {
  try {
    return summarizeFactoryRuntimeStatus(await readJsonOptional(join(root, 'latest', 'research-factory.json')));
  } catch {
    return emptyFactoryRuntimeSummary('INVALID', true);
  }
}


// ---------------------------------------------------------------------------
// 시장별 연구 결과 (market-prediction-lab canonical artifacts, read-only)
// ---------------------------------------------------------------------------
const RESEARCH_LAB_ROOT = process.env.RESEARCH_LAB_ROOT || resolve(MODULE_DIR, '..', 'market-prediction-lab');
const RESEARCH_ARTIFACTS = Object.freeze({
  status: ['docs', 'research-loop', 'research-center-status.json'],
  history: ['docs', 'research-loop', 'history.jsonl'],
  'crypto-futures-15m': ['docs', 'candidate-models-v2', 'crypto-futures-15m-funding-v2.json'],
  'crypto-futures-1h': ['docs', 'candidate-models-v2', 'crypto-futures-1h-funding-v2.json'],
  'spot-upbit-4h': ['docs', 'upbit-spot-suite-result.json'],
  'kr-stock-1d': ['docs', 'stock-market-suite-result.kr-stock-1d.json'],
  'us-stock-1d': ['docs', 'stock-market-suite-result.us-stock-1d.json'],
  derivatives: ['docs', 'derivatives-suite-result.json'],
  manifest: ['docs', 'research-loop', 'research-center-artifacts.sha256.json'],
});
// 최신/신선도 판정 규칙(명시적): 산출물의 최신 시각(verifiedAt > suiteEndTime > generatedAt) 기준 7일 초과 시 STALE.
const RESEARCH_STALE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
const RESEARCH_MARKET_META = Object.freeze({
  'crypto-futures-15m': { label: '코인 선물 15m', market: 'crypto-futures', timeframe: '15m' },
  'crypto-futures-1h': { label: '코인 선물 1H', market: 'crypto-futures', timeframe: '1H' },
  'spot-upbit-4h': { label: '업비트 현물 4H', market: 'spot', timeframe: '4H' },
  'kr-stock-1d': { label: '국내주식 1D', market: 'kr-stock', timeframe: '1D' },
  'us-stock-1d': { label: '미국주식 1D', market: 'us-stock', timeframe: '1D' },
});

async function readTextOptional(path) {
  try { return await readFile(path, 'utf8'); } catch { return null; }
}

function metricNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function metricsBlock(value) {
  if (!value || typeof value !== 'object') return null;
  const block = {
    samples: metricNumber(value.sampleCount),
    accuracy: metricNumber(value.accuracy),
    macroF1: metricNumber(value.macroF1),
    logLoss: metricNumber(value.logLoss),
    ece: metricNumber(value.expectedCalibrationError),
    balancedAccuracy: metricNumber(value.balancedAccuracy),
    brier: metricNumber(value.brier),
  };
  return Object.values(block).some((item) => item !== null) ? block : null;
}

function deltaBlock(baseline, candidate) {
  if (!baseline || !candidate) return null;
  const delta = (key) => (baseline[key] == null || candidate[key] == null ? null : Number((candidate[key] - baseline[key]).toFixed(6)));
  return {
    logLossDelta: delta('logLoss'),
    eceDelta: delta('ece'),
    accuracyDelta: delta('accuracy'),
    macroF1Delta: delta('macroF1'),
    logLossImproved: baseline.logLoss != null && candidate.logLoss != null ? candidate.logLoss < baseline.logLoss : null,
    eceImproved: baseline.ece != null && candidate.ece != null ? candidate.ece < baseline.ece : null,
    accuracyImproved: baseline.accuracy != null && candidate.accuracy != null ? candidate.accuracy > baseline.accuracy : null,
    macroF1Improved: baseline.macroF1 != null && candidate.macroF1 != null ? candidate.macroF1 > baseline.macroF1 : null,
  };
}

function splitCountsFromDerivatives(derivatives, group, sourceDatasets) {
  const allDatasets = Array.isArray(derivatives?.datasets) ? derivatives.datasets : [];
  const wanted = new Set(Array.isArray(sourceDatasets) ? sourceDatasets : []);
  const datasets = allDatasets.filter((dataset) => wanted.has(dataset?.id));
  const totals = { train: 0, validation: 0, oos: 0, purged: 0 };
  let seen = false;
  for (const dataset of datasets) {
    const split = dataset?.split;
    if (!split) continue;
    seen = true;
    totals.train += metricNumber(split.train) ?? 0;
    totals.validation += metricNumber(split.validation) ?? 0;
    totals.oos += metricNumber(split.test) ?? 0;
    totals.purged += (metricNumber(split.purgedBetweenTrainValidation) ?? 0) + (metricNumber(split.purgedBetweenValidationTest) ?? 0);
  }
  return seen ? totals : null;
}

function candidateMarketResult(id, artifact, digest, relativePath, splitCounts, suiteEndTime) {
  const meta = RESEARCH_MARKET_META[id];
  const v1 = metricsBlock(artifact.v1Test);
  const v2 = metricsBlock(artifact.v2Test);
  const comparison = deltaBlock(v1, v2);
  const promotion = artifact.promotion && typeof artifact.promotion === 'object' ? artifact.promotion : {};
  const shadowCandidate = typeof artifact.status === 'string' && artifact.status.startsWith('shadow_');
  const reasons = Array.isArray(promotion.reasons) ? promotion.reasons.filter((r) => typeof r === 'string').slice(0, 8) : [];
  const improvedOverall = comparison != null
    && comparison.logLossImproved === true && comparison.eceImproved === true
    && comparison.accuracyImproved === true && comparison.macroF1Improved === true;
  return {
    id,
    label: meta.label,
    market: meta.market,
    timeframe: meta.timeframe,
    status: typeof artifact.status === 'string' ? artifact.status : 'UNKNOWN',
    activeModel: false,
    // artifact.promotion.promoted=true 는 "shadow 후보로 등록"을 뜻한다. 활성 모델 승격이 아니므로
    // UI 에서는 절대 승격 완료로 표시하지 않는다.
    promoted: false,
    shadowPromoted: promotion.promoted === true,
    shadowCandidate,
    promotionBlocked: true,
    realtimeScannerApplied: false,
    paperTrading: false,
    verdict: shadowCandidate ? 'SHADOW_CANDIDATE_ISOLATED' : improvedOverall ? 'IMPROVED_NOT_PROMOTED' : 'RESEARCH_HOLD',
    overallImproved: improvedOverall,
    model: {
      id: typeof artifact.model?.id === 'string' ? artifact.model.id : null,
      type: typeof artifact.model?.modelType === 'string' ? artifact.model.modelType : null,
      trained: artifact.model?.trained === true,
    },
    datasets: Array.isArray(artifact.sourceDatasets) ? artifact.sourceDatasets.filter((d) => typeof d === 'string').slice(0, 6) : [],
    split: splitCounts,
    baseline: v1,
    candidate: v2,
    comparison,
    costs: { included: false, roundTripBps: null },
    leakage: {
      status: artifact.temporalSafety
        && artifact.temporalSafety.fundingUsesOnlyRecordsAtOrBeforeAnchor === true
        && artifact.temporalSafety.openInterestBackfillUsed === false
        && artifact.temporalSafety.currentValuesAppliedToPast === false ? 'PASS' : 'UNKNOWN',
      checks: artifact.temporalSafety && typeof artifact.temporalSafety === 'object'
        ? Object.fromEntries(Object.entries(artifact.temporalSafety).filter(([, value]) => typeof value === 'boolean'))
        : {},
    },
    reasons,
    nextStep: shadowCandidate
      ? 'shadow 후보 격리 유지: 실시간 검색기 미적용, 활성 모델 아님, 사용자 승인 전 승격 없음.'
      : 'research_hold: 기준선 대비 종합 개선이 확인되지 않아 기존 모델을 유지합니다.',
    dataPeriod: suiteEndTime ? { suiteEndTime } : null,
    provenance: 'ACTUAL_RESEARCH_ARTIFACT',
    evidence: { path: relativePath, sha256: digest },
  };
}

function suiteMarketResult(id, artifact, digest, relativePath, statusEntry) {
  const meta = RESEARCH_MARKET_META[id];
  // 일부 suite 결과는 top-level, 일부(models[group])에 지표를 둔다. 둘 다 읽되 없는 값을 만들지 않는다.
  const scoped = artifact?.models && typeof artifact.models === 'object' && artifact.models[id] && typeof artifact.models[id] === 'object'
    ? artifact.models[id]
    : null;
  const source = scoped ?? artifact ?? {};
  const baseline = metricsBlock(source.baselineTest);
  const candidate = metricsBlock(source.candidateTest);
  const rawComparison = source.comparison && typeof source.comparison === 'object' ? source.comparison : null;
  const comparison = rawComparison
    ? {
        // logLossImprovement/eceImprovement 는 "개선량(양수=개선)"이므로 delta(후보-기준)로 부호를 뒤집는다.
        logLossDelta: metricNumber(rawComparison.logLossDelta ?? (rawComparison.logLossImprovement != null ? -rawComparison.logLossImprovement : null)),
        eceDelta: metricNumber(rawComparison.eceDelta ?? (rawComparison.eceImprovement != null ? -rawComparison.eceImprovement : null)),
        accuracyDelta: metricNumber(rawComparison.accuracyDelta),
        macroF1Delta: metricNumber(rawComparison.macroF1Delta),
        logLossImproved: null,
        eceImproved: null,
        accuracyImproved: null,
        macroF1Improved: null,
      }
    : deltaBlock(baseline, candidate);
  if (comparison) {
    // rawComparison 에 없는 지표는 기준선/후보 값으로 직접 계산한다(값을 만들지 않고 산출만 한다).
    for (const [deltaKey, metricKey] of [['logLossDelta', 'logLoss'], ['eceDelta', 'ece'], ['accuracyDelta', 'accuracy'], ['macroF1Delta', 'macroF1']]) {
      if (comparison[deltaKey] == null && baseline?.[metricKey] != null && candidate?.[metricKey] != null) {
        comparison[deltaKey] = Number((candidate[metricKey] - baseline[metricKey]).toFixed(6));
      }
    }
    comparison.logLossImproved = baseline?.logLoss != null && candidate?.logLoss != null ? candidate.logLoss < baseline.logLoss : null;
    comparison.eceImproved = baseline?.ece != null && candidate?.ece != null ? candidate.ece < baseline.ece : null;
    comparison.accuracyImproved = baseline?.accuracy != null && candidate?.accuracy != null ? candidate.accuracy > baseline.accuracy : null;
    comparison.macroF1Improved = baseline?.macroF1 != null && candidate?.macroF1 != null ? candidate.macroF1 > baseline.macroF1 : null;
  }
  const classCounts = source.classCounts && typeof source.classCounts === 'object' ? source.classCounts : null;
  const sumClasses = (bucket) => (bucket && typeof bucket === 'object'
    ? Object.values(bucket).reduce((total, count) => total + (metricNumber(count) ?? 0), 0) : null);
  const split = classCounts
    ? { train: sumClasses(classCounts.train), validation: sumClasses(classCounts.validation), oos: sumClasses(classCounts.test), purged: null }
    : baseline ? { train: null, validation: null, oos: baseline.samples, purged: null } : null;
  const suiteDatasets = Array.isArray(artifact?.datasets) ? artifact.datasets : [];
  const wantedDatasets = new Set(Array.isArray(source.sourceDatasets) ? source.sourceDatasets : []);
  const matchedDatasets = suiteDatasets.filter((dataset) => wantedDatasets.size === 0 || wantedDatasets.has(dataset?.id));
  const firstTimestamp = matchedDatasets.map((dataset) => metricNumber(dataset.firstTimestamp)).filter((value) => value != null);
  const lastTimestamp = matchedDatasets.map((dataset) => metricNumber(dataset.lastTimestamp)).filter((value) => value != null);
  const dataPeriod = firstTimestamp.length && lastTimestamp.length
    ? { firstTimestamp: Math.min(...firstTimestamp), lastTimestamp: Math.max(...lastTimestamp), suiteEndTime: null }
    : null;
  const ml = statusEntry?.ml && typeof statusEntry.ml === 'object' ? statusEntry.ml : null;
  const trading = statusEntry?.trading && typeof statusEntry.trading === 'object' ? statusEntry.trading : null;
  const reasons = Array.isArray(ml?.reasons) ? ml.reasons.filter((r) => typeof r === 'string').slice(0, 8) : [];
  const improvedOverall = comparison != null
    && comparison.logLossImproved === true && comparison.eceImproved === true
    && comparison.accuracyImproved === true && comparison.macroF1Improved === true;
  return {
    id,
    label: meta.label,
    market: meta.market,
    timeframe: meta.timeframe,
    status: typeof artifact?.status === 'string' ? artifact.status : 'MISSING',
    activeModel: false,
    promoted: false,
    promotionBlocked: true,
    realtimeScannerApplied: false,
    paperTrading: false,
    verdict: ml?.pass === true && improvedOverall ? 'IMPROVED_NOT_PROMOTED' : 'RESEARCH_HOLD',
    overallImproved: improvedOverall,
    model: {
      id: typeof source.modelId === 'string' ? source.modelId : null,
      type: null,
      trained: null,
    },
    datasets: Array.isArray(source.sourceDatasets)
      ? source.sourceDatasets.filter((item) => typeof item === 'string').slice(0, 8)
      : Array.isArray(artifact?.symbols) ? artifact.symbols.filter((item) => typeof item === 'string').slice(0, 8) : [],
    split,
    baseline,
    candidate,
    comparison,
    costs: {
      included: trading?.summary?.roundTripBps != null,
      roundTripBps: metricNumber(trading?.summary?.roundTripBps),
      meanEvBps: metricNumber(trading?.summary?.meanEvBps),
      trades: metricNumber(trading?.summary?.trades),
    },
    leakage: { status: null, checks: {} },
    reasons: reasons.length
      ? reasons
      : Array.isArray(rawComparison?.reasons) ? rawComparison.reasons.filter((r) => typeof r === 'string').slice(0, 6)
        : Array.isArray(trading?.failReasons) ? trading.failReasons.filter((r) => typeof r === 'string').slice(0, 6) : [],
    nextStep: 'research_hold: 검증된 개선이 없으면 기존 기준선을 유지합니다.',
    dataPeriod,
    provenance: 'ACTUAL_RESEARCH_ARTIFACT',
    evidence: { path: relativePath, sha256: digest },
    trading: trading ? {
      verdict: typeof trading.verdict === 'string' ? trading.verdict : null,
      failReasons: Array.isArray(trading.failReasons) ? trading.failReasons.filter((r) => typeof r === 'string').slice(0, 6) : [],
    } : null,
  };
}

function summarizeExperimentRow(row) {
  const reasons = row?.reasons ?? row?.ml?.reasons ?? row?.promotionReasons;
  return {
    ts: typeof row?.ts === 'string' ? row.ts : null,
    target: typeof row?.target === 'string' ? row.target : null,
    state: typeof row?.state === 'string' ? row.state : typeof row?.gate === 'string' ? row.gate : null,
    mode: typeof row?.mode === 'string' ? row.mode : null,
    focus: typeof row?.focus === 'string' ? row.focus.slice(0, 80) : null,
    hypothesis: typeof row?.hypothesis === 'string' ? row.hypothesis.slice(0, 400) : null,
    experimentKey: typeof row?.experimentKey === 'string' ? row.experimentKey : null,
    reasons: Array.isArray(reasons) ? reasons.filter((r) => typeof r === 'string').slice(0, 6) : [],
    failureStage: typeof row?.failedStage === 'string' ? row.failedStage : null,
    model: typeof row?.model === 'string' ? row.model : null,
    promotionState: typeof row?.promotionState === 'string' ? row.promotionState : null,
  };
}

export async function readResearchMarkets({ labRoot = RESEARCH_LAB_ROOT } = {}) {
  const root = resolve(labRoot);
  const readJson = async (relative) => {
    const text = await readTextOptional(join(root, ...relative));
    if (text == null) return { value: null, digest: null, exists: false };
    try { return { value: JSON.parse(text), digest: createHash('sha256').update(text).digest('hex'), exists: true }; }
    catch { return { value: null, digest: createHash('sha256').update(text).digest('hex'), exists: true, invalid: true }; }
  };
  const [statusArtifact, historyText, futures15m, futures1h, derivatives, spot, kr, us, manifest] = await Promise.all([
    readJson(RESEARCH_ARTIFACTS.status),
    readTextOptional(join(root, ...RESEARCH_ARTIFACTS.history)),
    readJson(RESEARCH_ARTIFACTS['crypto-futures-15m']),
    readJson(RESEARCH_ARTIFACTS['crypto-futures-1h']),
    readJson(RESEARCH_ARTIFACTS.derivatives),
    readJson(RESEARCH_ARTIFACTS['spot-upbit-4h']),
    readJson(RESEARCH_ARTIFACTS['kr-stock-1d']),
    readJson(RESEARCH_ARTIFACTS['us-stock-1d']),
    readJson(RESEARCH_ARTIFACTS.manifest),
  ]);
  const status = statusArtifact.value && typeof statusArtifact.value === 'object' ? statusArtifact.value : {};
  const statusMarkets = status.markets && typeof status.markets === 'object' ? status.markets : {};
  const derivativesModels = derivatives.value?.models && typeof derivatives.value.models === 'object' ? derivatives.value.models : {};
  const suiteEndTime = metricNumber(derivatives.value?.suiteEndTime);
  const markets = [];
  if (futures15m.value && futures15m.digest) {
    markets.push(candidateMarketResult('crypto-futures-15m', futures15m.value, futures15m.digest,
      RESEARCH_ARTIFACTS['crypto-futures-15m'].join('/'), splitCountsFromDerivatives(derivatives.value, 'crypto-futures-15m', futures15m.value.sourceDatasets), suiteEndTime));
  }
  if (futures1h.value && futures1h.digest) {
    markets.push(candidateMarketResult('crypto-futures-1h', futures1h.value, futures1h.digest,
      RESEARCH_ARTIFACTS['crypto-futures-1h'].join('/'), splitCountsFromDerivatives(derivatives.value, 'crypto-futures-1h', futures1h.value.sourceDatasets), suiteEndTime));
  }
  for (const [id, artifact] of [['spot-upbit-4h', spot], ['kr-stock-1d', kr], ['us-stock-1d', us]]) {
    if (artifact.value && artifact.digest) {
      markets.push(suiteMarketResult(id, artifact.value, artifact.digest, RESEARCH_ARTIFACTS[id].join('/'), statusMarkets[id]));
    }
  }
  const expectedIds = Object.keys(RESEARCH_MARKET_META);
  const nowMs = Date.now();
  const expectedShas = manifest.value?.artifacts && typeof manifest.value.artifacts === 'object' ? manifest.value.artifacts : {};
  const shaState = (relativePath, actual) => {
    const expected = typeof expectedShas[relativePath] === 'string' ? expectedShas[relativePath] : null;
    if (!expected) return { status: 'UNRECORDED', expectedSha256: null, actualSha256: actual ?? null };
    return { status: expected === actual ? 'OK' : 'WRONG_SHA', expectedSha256: expected, actualSha256: actual ?? null };
  };
  const schemaSourceFor = (id) => {
    if (id.startsWith('crypto-futures')) return derivatives.value;
    if (id === 'spot-upbit-4h') return spot.value;
    if (id === 'kr-stock-1d') return kr.value;
    if (id === 'us-stock-1d') return us.value;
    return null;
  };
  const artifactMs = (value, keys) => {
    for (const key of keys) {
      const ms = metricNumber(value?.[key]);
      if (ms != null) return ms;
    }
    return null;
  };
  for (const market of markets) {
    market.integrity = shaState(market.evidence.path, market.evidence.sha256);
    let sourceMs = artifactMs(schemaSourceFor(market.id), ['verifiedAt', 'suiteEndTime', 'generatedAt']);
    if (sourceMs == null) {
      const fallbackTs = statusMarkets?.[market.id]?.latestExperiment?.ts ?? statusMarkets?.[market.id]?.shadow?.at ?? null;
      const parsed = typeof fallbackTs === 'string' ? Date.parse(fallbackTs) : NaN;
      if (Number.isFinite(parsed)) sourceMs = parsed;
    }
    market.freshness = {
      status: sourceMs == null ? 'UNKNOWN' : nowMs - sourceMs > RESEARCH_STALE_AFTER_MS ? 'STALE' : 'FRESH',
      ageDays: sourceMs == null ? null : Number(((nowMs - sourceMs) / 86_400_000).toFixed(2)),
      artifactAt: sourceMs == null ? null : new Date(sourceMs).toISOString(),
      rule: 'STALE if age > 7 days (verifiedAt > suiteEndTime > generatedAt)',
    };
    market.oosComplete = market.split?.oos != null && market.split.oos > 0;
    const verdictOk = market.integrity.status === 'OK';
    market.dataStatus = market.integrity.status === 'WRONG_SHA' ? 'WRONG_SHA'
      : market.status === 'INVALID' ? 'INVALID'
        : market.freshness.status === 'STALE' ? 'STALE'
          : verdictOk || market.integrity.status === 'UNRECORDED' ? 'OK' : 'INVALID';
  }
  // 존재하지 않는 시장은 숨기지 않고 MISSING 행으로 노출한다.
  const observed = new Set(markets.map((market) => market.id));
  for (const id of expectedIds) {
    if (observed.has(id)) continue;
    const meta = RESEARCH_MARKET_META[id];
    markets.push({
      id, label: meta.label, market: meta.market, timeframe: meta.timeframe,
      status: 'MISSING', verdict: 'MISSING', activeModel: false, promoted: false,
      shadowCandidate: null, shadowPromoted: null, promotionBlocked: true,
      realtimeScannerApplied: false, paperTrading: false, overallImproved: null,
      model: { id: null, type: null, trained: null }, datasets: [], split: null,
      baseline: null, candidate: null, comparison: null,
      costs: { included: null, roundTripBps: null }, leakage: { status: null, checks: {} },
      reasons: [], nextStep: '산출물이 없습니다(MISSING). 값을 0이나 PASS로 대체하지 않습니다.',
      dataPeriod: null, provenance: null, evidence: { path: null, sha256: null },
      integrity: { status: 'MISSING', expectedSha256: null, actualSha256: null },
      freshness: { status: 'UNKNOWN', ageDays: null, artifactAt: null, rule: 'STALE if age > 7 days' },
      oosComplete: false, dataStatus: 'MISSING',
    });
  }
  markets.sort((a, b) => expectedIds.indexOf(a.id) - expectedIds.indexOf(b.id));
  const ids = new Set(markets.filter((market) => market.dataStatus !== 'MISSING').map((market) => market.id));
  const experiments = [];
  if (historyText) {
    for (const line of historyText.trim().split('\n').slice(-40)) {
      if (!line.trim()) continue;
      try { experiments.push(summarizeExperimentRow(JSON.parse(line))); } catch { /* skip malformed line, never fabricate */ }
    }
  }
  experiments.reverse();
  // 동일 experimentKey는 최신 1건만 표시한다(사이클 중복 표시 방지).
  const seenKeys = new Set();
  const dedupedExperiments = [];
  let duplicateExperimentKeys = 0;
  let missingKeyExperiments = 0;
  for (const row of experiments) {
    if (!row.experimentKey) { missingKeyExperiments += 1; dedupedExperiments.push(row); continue; }
    if (seenKeys.has(row.experimentKey)) { duplicateExperimentKeys += 1; continue; }
    seenKeys.add(row.experimentKey);
    dedupedExperiments.push(row);
  }
  const presentByKey = {
    status: statusArtifact.exists, history: historyText != null, derivatives: derivatives.exists,
    'crypto-futures-15m': futures15m.exists, 'crypto-futures-1h': futures1h.exists,
    'spot-upbit-4h': spot.exists, 'kr-stock-1d': kr.exists, 'us-stock-1d': us.exists,
  };
  const digests = {
    status: statusArtifact.digest, derivatives: derivatives.digest,
    'crypto-futures-15m': futures15m.digest, 'crypto-futures-1h': futures1h.digest,
    'spot-upbit-4h': spot.digest, 'kr-stock-1d': kr.digest, 'us-stock-1d': us.digest,
    history: historyText == null ? null : createHash('sha256').update(historyText).digest('hex'),
  };
  const artifactEntries = Object.entries(RESEARCH_ARTIFACTS).map(([key, relative]) => ({
    key, path: relative.join('/'), present: presentByKey[key] === true,
  }));
  return {
    schema: 'research-markets-v1',
    generatedAt: Date.now(),
    present: markets.length > 0,
    markets,
    experiments: dedupedExperiments.slice(0, 20),
    experimentCount: dedupedExperiments.length,
    duplicateExperimentKeys,
    missingKeyExperiments,
    latestRule: '시장별 최신 결과 = max(verifiedAt, suiteEndTime, generatedAt). 동일 experimentKey는 최신 1건만 표시. 7일 초과 시 STALE.',
    shaRule: 'research-center-artifacts.sha256.json 기준 SHA256 비교. 불일치 시 WRONG_SHA, 기준 없음은 UNRECORDED.',
    integrity: {
      expectedMarkets: expectedIds,
      observedMarkets: [...ids],
      missingMarkets: expectedIds.filter((id) => !ids.has(id)),
      statusArtifactMarkets: Object.keys(statusMarkets),
      statusArtifactMissingCandidateMarkets: expectedIds.filter((id) => !(id in statusMarkets)),
      artifacts: artifactEntries.map((entry) => ({ key: entry.key, path: entry.path, present: presentByKey[entry.key], sha256: digests[entry.key] ?? null })),
      generatedAt: typeof status.generatedAt === 'string' ? status.generatedAt : null,
      knownGaps: status.knownGaps && typeof status.knownGaps === 'object' ? status.knownGaps : null,
    },
    safety: { executionAuthority: 'NONE', autoActivation: false, promotionByUi: false, readOnly: true },
  };
}

export async function buildResearchOverview({ stateRoot = DEFAULT_STATE_ROOT } = {}) {
  const root = resolve(stateRoot);
  const cycleValues = await Promise.all(PROFILES.map((profile) => readJsonOptional(join(root, 'latest', `${profile}.json`))));
  const cycles = cycleValues.map((value, index) => summarizeCycle(PROFILES[index], value));
  const researchMarkets = await readResearchMarkets();
  const [paperRuntimeRaw, paperLedgerRaw, shadowSummaryRaw, shadowStateRaw, liquidityIndependence, candidatePerformance, temporalCryptoRaw, factoryRuntime] = await Promise.all([
    readJsonOptional(join(root, 'forward', 'paper', 'status', 'runtime-status.json')),
    readJsonOptional(join(root, 'forward', 'paper', 'state', 'recurring-paper-loop.json')),
    readJsonOptional(join(root, 'forward', 'shadow-summary.json')),
    readJsonOptional(join(root, 'forward', 'shadow-state.json')),
    readV3IndependenceSummary(root),
    readCandidatePerformance(root),
    readJsonOptional(join(root, ...TEMPORAL_CRYPTO_SUMMARY_RELATIVE_PATH)),
    readFactoryRuntimeSummary(root),
  ]);

  const paperRuntime = summarizePaperRuntime(paperRuntimeRaw);
  const paperLedger = summarizePaperLedger(paperLedgerRaw);
  const shadowGroups = summarizeShadowGroups(shadowSummaryRaw);
  const shadowRecords = countShadowRecords(shadowStateRaw);
  const shadowCanonicalHandoffs = canonicalShadowHandoffs(shadowStateRaw);
  const temporalCrypto = summarizeTemporalCryptoSummary(temporalCryptoRaw);
  const failedTasks = sumKnownCycleCounts(cycles, 'failedCount');
  const blockedDataTasks = sumKnownCycleCounts(cycles, 'blockedDataCount');
  const authorityEvidenceComplete = !paperRuntime.present || paperRuntime.safetyEvidenceComplete;
  const forbiddenAuthorityObserved = paperRuntime.privateRequestCount !== null && paperRuntime.privateRequestCount > 0
    || paperRuntime.financialMutationCount !== null && paperRuntime.financialMutationCount > 0
    || paperRuntime.orderCount !== null && paperRuntime.orderCount > 0
    || paperRuntime.liveTrading === true
    || paperRuntime.orderAuthority === true;
  const researchStatus = forbiddenAuthorityObserved
    ? 'safety_block'
    : !authorityEvidenceComplete
      ? 'safety_evidence_incomplete'
      : liquidityIndependence.status === 'INVALID' || candidatePerformance.status === 'INVALID'
        || temporalCrypto.status === 'INVALID' || temporalCrypto.status === 'partial_failure'
        || factoryRuntime.status === 'INVALID' || factoryRuntime.status === 'BLOCKED_POLICY_INVALID'
        ? 'attention'
        : failedTasks === null || blockedDataTasks === null
          ? 'evidence_incomplete'
          : failedTasks > 0
            ? 'attention'
            : 'collecting';
  return Object.freeze({
    schemaVersion: 'research-dashboard-overview-v1',
    generatedAt: Date.now(),
    state: Object.freeze({
      present: cycles.some((cycle) => cycle.present) || paperRuntime.present || paperLedger.present || shadowRecords.present || liquidityIndependence.present || candidatePerformance.present || temporalCrypto.present || factoryRuntime.present,
      latestCycleAt: newestTimestamp(cycles),
      runtimeLiveness: summarizeRuntimeLiveness(lastSuccessfulCycleAt(cycles), Date.now()),
    }),
    safety: Object.freeze({
      readOnlyDashboard: true,
      liveTrading: false,
      privateApi: false,
      orderAuthority: false,
      authorityEvidenceComplete,
      forbiddenAuthorityObserved,
    }),
    research: Object.freeze({
      status: researchStatus,
      failedTasks,
      blockedDataTasks,
      cycles,
      liquidityIndependence,
    }),
    dataFactory: Object.freeze({
      temporalCryptoFutures: temporalCrypto,
    }),
    factory: factoryRuntime,
    researchMarkets,
    paper: Object.freeze({ runtime: paperRuntime, ledger: paperLedger, candidatePerformance }),
    shadow: Object.freeze({ groups: shadowGroups, records: shadowRecords, canonicalHandoffs: shadowCanonicalHandoffs }),
    profitability: Object.freeze({
      proven: false,
      status: 'evidence_collection',
      note: 'Dashboard never promotes profitability by itself; promotion remains evidence-gated in the research pipeline.',
    }),
  });
}

function json(res, status, payload) {
  const body = `${JSON.stringify(payload)}\n`;
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function applySecurityHeaders(res) {
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('x-frame-options', 'DENY');
  res.setHeader('referrer-policy', 'no-referrer');
  res.setHeader('permissions-policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  res.setHeader('content-security-policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
}

function resolveStaticPath(publicRoot, pathname) {
  const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const candidate = resolve(publicRoot, relative);
  const normalizedRoot = resolve(publicRoot) + sep;
  if (!(candidate + sep).startsWith(normalizedRoot) && candidate !== resolve(publicRoot)) return null;
  return candidate;
}

export function createResearchDashboardServer({ stateRoot = DEFAULT_STATE_ROOT, publicRoot = join(MODULE_DIR, 'public') } = {}) {
  return createServer(async (req, res) => {
    applySecurityHeaders(res);
    const method = req.method ?? 'GET';
    if (!['GET', 'HEAD'].includes(method)) {
      res.setHeader('allow', 'GET, HEAD');
      return json(res, 405, { ok: false, error: 'read_only_dashboard' });
    }

    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.pathname === '/api/health') {
        return json(res, 200, {
          ok: true,
          service: 'investment-research-dashboard',
          readOnly: true,
          liveTrading: false,
          privateApi: false,
          orderAuthority: false,
        });
      }
      if (url.pathname === '/api/research/overview') {
        const overview = await buildResearchOverview({ stateRoot });
        return json(res, 200, overview);
      }
      if (url.pathname === '/api/research/video/evidence') {
        return json(res, 200, await readVideoResearchReadback(stateRoot));
      }
      if (url.pathname.startsWith('/api/')) return json(res, 404, { ok: false, error: 'not_found' });

      const filePath = resolveStaticPath(publicRoot, decodeURIComponent(url.pathname));
      if (!filePath) return json(res, 404, { ok: false, error: 'not_found' });
      let metadata;
      try {
        metadata = await stat(filePath);
      } catch (error) {
        if (error?.code === 'ENOENT') return json(res, 404, { ok: false, error: 'not_found' });
        throw error;
      }
      if (!metadata.isFile()) return json(res, 404, { ok: false, error: 'not_found' });
      const body = await readFile(filePath);
      const extension = extname(filePath);
      res.writeHead(200, {
        'content-type': CONTENT_TYPES[extension] ?? 'application/octet-stream',
        'cache-control': extension === '.html' || filePath.endsWith('sw.js') ? 'no-cache' : 'public, max-age=3600',
        'content-length': body.length,
      });
      if (method === 'HEAD') return res.end();
      res.end(body);
    } catch (error) {
      json(res, 500, { ok: false, error: 'research_state_unavailable', detail: String(error?.message ?? error).slice(0, 240) });
    }
  });
}

export function startResearchDashboard({
  host = process.env.RESEARCH_DASHBOARD_HOST || DEFAULT_HOST,
  port = Number(process.env.RESEARCH_DASHBOARD_PORT || DEFAULT_PORT),
  stateRoot = process.env.RESEARCH_STATE_ROOT || DEFAULT_STATE_ROOT,
} = {}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('RESEARCH_DASHBOARD_PORT must be a valid TCP port');
  const server = createResearchDashboardServer({ stateRoot });
  server.listen(port, host, () => {
    console.log(JSON.stringify({
      service: 'investment-research-dashboard',
      host,
      port,
      stateRoot,
      readOnly: true,
      liveTrading: false,
      privateApi: false,
      orderAuthority: false,
    }));
  });
  return server;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) startResearchDashboard();
